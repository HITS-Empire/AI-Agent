import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  GatewayClient,
  StdioTransport,
  ToolRegistry,
  collectAgentsMd,
  discoverSkills,
  fsTools,
  listProcessesTool,
  loadMcpConfig,
  loadSkillTool,
  noopTracer,
  osInfoTool,
  shellTool,
} from "@assistant/core";
import { createSandboxRunner } from "@assistant/sandbox";
import {
  IcsSource,
  InTimeSource,
  INTIME_DEFAULT_BASE_URL,
  INTIME_DEFAULT_GROUP_ID,
  createAliceClient,
  createCalDavCalendar,
  type AliceClient,
  type ExternalScheduleSource,
  type PersonalCalendar,
} from "@assistant/integrations";
import { createBullReminderStore } from "@assistant/queue";
import {
  LongTermMemory,
  ProfileStore,
  ShortTermMemory,
  UsageStore,
  createPool,
  extractFacts,
  memoryTools,
  migrate,
} from "@assistant/memory";
import { createTracing, type Tracing } from "@assistant/observability";
import type { AppConfig, Logger } from "@assistant/shared";
import { AgentRuntime } from "./runtime";
import { aliceTools } from "./tools/alice";
import { calendarTools, scheduleTool } from "./tools/calendar";
import { reminderTools } from "./tools/reminders";
import { fetchUrlTool, webSearchTool } from "./tools/web";

export const EMBEDDING_DIMENSIONS = 1024; // bge-m3

export interface RuntimeBundle {
  runtime: AgentRuntime;
  gateway: GatewayClient;
  tools: ToolRegistry;
  usageStore: UsageStore;
  sessions: ShortTermMemory;
  shutdown(): Promise<void>;
}

/**
 * Собрать рантайм из окружения: шлюз, Postgres-память, инструменты, MCP, трассировка.
 * Используется worker и CLI --direct, чтобы поведение было одинаковым.
 */
export async function createRuntimeFromConfig(
  config: AppConfig,
  log: Logger,
  options: {
    serviceName: string;
    root?: string;
    extraTools?: (tools: ToolRegistry) => void;
  } = {
    serviceName: "assistant",
  },
): Promise<RuntimeBundle> {
  const root = options.root ?? process.cwd();
  if (!config.gateway.apiKey) {
    throw new Error(
      "Не задан LITELLM_API_KEY (виртуальный ключ шлюза, см. README)",
    );
  }

  const gateway = new GatewayClient({
    baseUrl: config.gateway.baseUrl,
    apiKey: config.gateway.apiKey,
  });

  const pool = createPool(config.databaseUrl);
  await migrate(pool, EMBEDDING_DIMENSIONS);
  // Задачи держат соединение сессии до ответа, оставляя пул фактов и расхода свободным
  const sessionPool = createPool(config.databaseUrl);
  const sessions = new ShortTermMemory(sessionPool);
  const profile = new ProfileStore(pool);
  const usageStore = new UsageStore(pool);
  const longTerm = new LongTermMemory(pool, {
    embedder: gateway,
    embedModel: config.gateway.models.embed,
    onEmbeddingError: (error) =>
      log.warn(
        { error: String(error) },
        "эмбеддинги недоступны, память работает без вектора",
      ),
  });

  const workspace = resolve(root, config.sandbox.workspaceDir);
  await mkdir(workspace, { recursive: true });
  const createRunner = (sessionId: string) =>
    createSandboxRunner({
      image: config.sandbox.image,
      workspaceDir: workspace,
      sessionId,
      mountProjectDependencies:
        workspace === resolve(import.meta.dirname, "../../..") &&
        config.sandbox.image === "assistant-sandbox:local",
      log: (level, data, msg) => log[level](data, msg),
    });
  const sandboxes = new Map<string, ReturnType<typeof createRunner>>();
  const getRunner = (ctx: { sessionId: string }) => {
    const existing = sandboxes.get(ctx.sessionId);
    if (existing) return existing;
    const runner = createRunner(ctx.sessionId);
    sandboxes.set(ctx.sessionId, runner);
    return runner;
  };

  const tools = new ToolRegistry();
  for (const tool of memoryTools(longTerm, profile)) tools.register(tool);
  for (const tool of fsTools()) tools.register(tool);
  tools.register(loadSkillTool([resolve(root, "skills")]));
  tools.register(osInfoTool("Bash / Zsh / PowerShell 7 (Docker)"));
  tools.register(shellTool({ getRunner }));
  tools.register(listProcessesTool({ getRunner }));
  for (const tool of aliceTools(aliceClientFromEnv())) tools.register(tool);
  tools.register(webSearchTool());
  tools.register(fetchUrlTool());
  const reminders = createBullReminderStore(config.redisUrl);
  for (const tool of reminderTools(reminders.store)) tools.register(tool);
  const calendars = calendarSources();
  for (const tool of calendarTools(calendars)) tools.register(tool);
  tools.register(scheduleTool(calendars.schedule));
  options.extraTools?.(tools);

  const otelEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const tracing: Tracing | undefined = otelEndpoint
    ? createTracing({
        serviceName: process.env.OTEL_SERVICE_NAME ?? options.serviceName,
        endpoint: otelEndpoint,
      })
    : undefined;

  const runtime = new AgentRuntime({
    llm: gateway,
    models: config.gateway.models,
    tools,
    sessions,
    facts: longTerm,
    profile,
    usageStore,
    context: {
      ...config.context,
      providerOverheadTokens: Number(
        process.env.ASSISTANT_PROVIDER_OVERHEAD_TOKENS ?? 1700,
      ),
    },
    tracer: tracing?.tracer ?? noopTracer,
    workspaceRoot: workspace,
    instructions: (directory) => collectAgentsMd(workspace, directory),
    skills: () => discoverSkills([resolve(root, "skills")]),
    extractFacts: (messages, known, sessionId, llm) =>
      extractFacts({
        llm,
        model: config.gateway.models.fast,
        messages,
        known,
        sessionId,
      }),
    log: (level, data, msg) => log[level](data, msg),
  });

  const mcp = await loadMcpConfig(
    resolve(root, process.env.MCP_CONFIG ?? "config/mcp.json"),
  );
  for (const skipped of mcp.skipped) log.info(skipped, "MCP-сервер пропущен");
  const mcpSandboxes: ReturnType<typeof createRunner>[] = [];
  const mcpTools = await runtime.connectMcp(mcp.servers, async (server) => {
    const runner = createRunner(`mcp-${server.name}`);
    mcpSandboxes.push(runner);
    return new StdioTransport(await runner.stdio(server));
  });
  log.info(
    { tools: tools.names().length, mcpTools: mcpTools.length },
    "инструменты готовы",
  );

  return {
    runtime,
    gateway,
    tools,
    usageStore,
    sessions,
    async shutdown() {
      await runtime.close();
      await Promise.all(
        [...sandboxes.values(), ...mcpSandboxes].map((runner) =>
          runner
            .close()
            .catch((error: unknown) =>
              log.warn(
                { error: String(error) },
                "не удалось удалить песочницу",
              ),
            ),
        ),
      );
      await reminders.close();
      await tracing?.shutdown();
      await Promise.all([sessionPool.end(), pool.end()]);
    },
  };
}

function aliceClientFromEnv(): AliceClient | undefined {
  const token = process.env.YANDEX_IOT_TOKEN?.trim();
  if (!token) return undefined;
  const baseUrl = process.env.YANDEX_IOT_BASE_URL?.trim();
  return createAliceClient(baseUrl ? { token, baseUrl } : { token });
}

function calendarSources(): {
  personal?: PersonalCalendar;
  external?: ExternalScheduleSource;
  schedule: ExternalScheduleSource;
} {
  const url = process.env.CALDAV_URL?.trim();
  const username = process.env.CALDAV_USERNAME?.trim();
  const password = process.env.CALDAV_PASSWORD ?? "";
  const personal =
    url && username && password
      ? createCalDavCalendar({ url, username, password })
      : undefined;
  const schedule = new InTimeSource(
    process.env.INTIME_GROUP_ID?.trim() || INTIME_DEFAULT_GROUP_ID,
    process.env.INTIME_BASE_URL?.trim() || INTIME_DEFAULT_BASE_URL,
  );
  const mode = process.env.EXTERNAL_CALENDAR_SOURCE?.trim() || "intime";
  const icsUrl = process.env.EXTERNAL_CALENDAR_ICS_URL?.trim();
  const external =
    mode === "ics" && icsUrl
      ? new IcsSource(icsUrl)
      : mode === "off"
        ? undefined
        : schedule;
  return { personal, external, schedule };
}
