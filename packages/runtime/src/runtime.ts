import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  ContextManager,
  McpClient,
  SUMMARY_PREFIX,
  UsageMeter,
  noopTracer,
  tracedClient,
  mcpToolName,
  registerMcpTools,
  runAgent,
  type AgentsMdFile,
  type ChatMessage,
  type CompactionResult,
  type LlmClient,
  type McpServerConfig,
  type ModelUsage,
  type ToolRegistry,
  type Tracer,
  type Transport,
} from "@assistant/core";
import type { AgentEvent, Channel } from "@assistant/shared";
import { buildSystemPrompt, type PromptParts } from "./prompt";

/** Хранилище истории сессии (ShortTermMemory на Postgres или память процесса в тестах). */
export interface SessionStore {
  lock?(sessionId: string): Promise<SessionLock>;
  ensureSession(sessionId: string, ownerId: string): Promise<void>;
  append(
    sessionId: string,
    channel: string,
    message: ChatMessage,
  ): Promise<void>;
  load(sessionId: string): Promise<ChatMessage[]>;
  compact(
    sessionId: string,
    summary: string,
    keptMessages: number,
  ): Promise<number>;
}

interface SessionLock {
  sessions: SessionStore;
  release(): Promise<void>;
}

export interface FactStore {
  recall(
    ownerId: string,
    query: string,
    limit?: number,
  ): Promise<Array<{ text: string }>>;
  remember(
    ownerId: string,
    text: string,
    tags?: string[],
    source?: string,
  ): Promise<unknown>;
}

export interface RuntimeDeps {
  llm: LlmClient;
  models: { main: string; fast: string };
  tools: ToolRegistry;
  sessions: SessionStore;
  facts?: FactStore;
  profile?: { all(ownerId: string): Promise<Record<string, string>> };
  usageStore?: {
    record(
      entry: { sessionId: string; taskId: string; channel: string },
      byModel: Array<[string, ModelUsage]>,
    ): Promise<void>;
  };
  /** Извлечение фактов после задачи (дешёвая модель). Без него — только явный remember. */
  extractFacts?: (
    messages: ChatMessage[],
    known: string[],
    sessionId: string,
    /** Клиент с учётом расхода: токены извлечения тоже попадают в журнал. */
    llm: LlmClient,
  ) => Promise<string[]>;
  /** Корень файловых инструментов. По умолчанию WORKSPACE_DIR или cwd. */
  workspaceRoot?: string;
  /** Цепочка AGENTS.md для заданного каталога */
  instructions?: (directory: string) => Promise<AgentsMdFile[]>;
  skills?: () => Promise<
    Array<{ name: string; description: string; path: string }>
  >;
  context: {
    window: number;
    compactAt: number;
    /** Скрытые инструкции провайдера в каждом запросе (chatgpt/ — ~1600 токенов). */
    providerOverheadTokens?: number;
  };
  tracer?: Tracer;
  log?: (
    level: "info" | "warn" | "error",
    data: Record<string, unknown>,
    msg: string,
  ) => void;
  now?: () => Date;
  maxSteps?: number;
}

export interface TaskInput {
  text: string;
  sessionId: string;
  ownerId: string;
  channel: Channel;
  taskId?: string;
}

export interface TaskHooks {
  onEvent?: (event: AgentEvent) => void;
  requestApproval?: (text: string) => Promise<boolean>;
  signal?: AbortSignal;
}

export interface TaskResult {
  taskId: string;
  text: string;
  usage: ReturnType<UsageMeter["total"]>;
  byModel: Array<[string, ModelUsage]>;
  compactions: CompactionResult[];
  stoppedBy: string;
  /** Фоновое извлечение фактов (ждать не обязательно; в тестах удобно). */
  background: Promise<void>;
}

/**
 * Рантайм агента: один на процесс worker (или CLI --direct).
 * Задача = загрузить сессию → собрать system prompt → цикл агента с compaction → сохранить → учесть расход.
 * Задачи одной сессии выполняются строго по очереди.
 */
export class AgentRuntime {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly mcpClients: McpClient[] = [];
  private readonly warned = new Set<string>();

  constructor(private readonly deps: RuntimeDeps) {}

  /** Подключить MCP-серверы и зарегистрировать их инструменты. Недоступный сервер не мешает остальным. */
  async connectMcp(
    servers: McpServerConfig[],
    createStdio?: (
      server: Extract<McpServerConfig, { transport: "stdio" }>,
    ) => Promise<Transport>,
  ): Promise<string[]> {
    const names: string[] = [];
    for (const server of servers) {
      let client: McpClient | undefined;
      try {
        const transport =
          server.transport === "stdio"
            ? await createStdio?.(server)
            : undefined;
        if (server.transport === "stdio" && !transport) {
          throw new Error("MCP stdio требует Docker-песочницу");
        }
        const connected: McpClient = new McpClient(server, {
          transport,
          onLog: (line) =>
            this.log("info", { mcp: server.name }, line.slice(0, 500)),
          onToolsChanged: () => void this.refreshMcpTools(connected),
        });
        client = connected;
        await connected.connect();
        names.push(...(await registerMcpTools(connected, this.deps.tools)));
        this.mcpClients.push(connected);
      } catch (error) {
        this.log(
          "warn",
          { mcp: server.name, error: String(error) },
          "MCP-сервер недоступен",
        );
        await client?.close().catch(() => undefined);
      }
    }
    return names;
  }

  private async refreshMcpTools(client: McpClient): Promise<void> {
    const prefix = mcpToolName(client.name, "");
    for (const name of this.deps.tools.names())
      if (name.startsWith(prefix)) this.deps.tools.unregister(name);
    try {
      const names = await registerMcpTools(client, this.deps.tools);
      this.log(
        "info",
        { mcp: client.name, tools: names.length },
        "MCP: инструменты обновлены",
      );
    } catch (error) {
      this.log(
        "warn",
        { mcp: client.name, error: String(error) },
        "MCP: не удалось обновить инструменты",
      );
    }
  }

  /** Дождаться сохранения фактов и расхода перед закрытием зависимостей */
  async close(): Promise<void> {
    await Promise.allSettled(this.backgroundTasks);
    await Promise.all(
      this.mcpClients.map((c) => c.close().catch(() => undefined)),
    );
  }

  run(input: TaskInput, hooks: TaskHooks = {}): Promise<TaskResult> {
    const previous = this.locks.get(input.sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.execute(input, hooks));
    this.locks.set(input.sessionId, next);
    void next
      .finally(() => {
        if (this.locks.get(input.sessionId) === next)
          this.locks.delete(input.sessionId);
      })
      .catch(() => undefined);
    return next;
  }

  private async execute(
    input: TaskInput,
    hooks: TaskHooks,
  ): Promise<TaskResult> {
    const { deps } = this;
    const taskId = input.taskId ?? randomUUID();
    const tracer = deps.tracer ?? noopTracer;
    const emit = (event: AgentEvent) => hooks.onEvent?.(event);
    const meter = new UsageMeter();
    const compactions: CompactionResult[] = [];
    const workspaceRoot =
      deps.workspaceRoot ?? resolve(process.env.WORKSPACE_DIR ?? process.cwd());

    const root = tracer.startSpan("assistant.task", "CHAIN", {
      "session.id": input.sessionId,
      "assistant.task_id": taskId,
      "assistant.channel": input.channel,
      "input.value": input.text.slice(0, 4000),
    });
    let lockedSession: SessionLock | undefined;

    try {
      const context = new ContextManager({
        llm: deps.llm,
        model: deps.models.fast,
        contextWindow: deps.context.window,
        compactAt: deps.context.compactAt,
        overheadTokens:
          Math.ceil(JSON.stringify(deps.tools.specs()).length / 3) +
          (deps.context.providerOverheadTokens ?? 0),
        pinnedHead: 1,
        tracer,
        parentSpan: root,
        usage: meter,
        sessionId: input.sessionId,
      });
      const user: ChatMessage = { role: "user", content: input.text };
      context.assertFits([user]);

      lockedSession = await deps.sessions.lock?.(input.sessionId);
      const sessions = lockedSession?.sessions ?? deps.sessions;
      await sessions.ensureSession(input.sessionId, input.ownerId);
      const [history, facts, profile, agentsMd, skills] = await Promise.all([
        sessions.load(input.sessionId),
        this.safe(
          "recall",
          () => deps.facts?.recall(input.ownerId, input.text, 6),
          [],
        ),
        this.safe("profile", () => deps.profile?.all(input.ownerId), {}),
        this.safe("AGENTS.md", () => deps.instructions?.(workspaceRoot), []),
        this.safe("skills", () => deps.skills?.(), []),
      ]);
      const knownFacts = (facts ?? []).map((f) => f.text);

      const instructions = new Map(
        (agentsMd ?? []).map((file) => [file.path, file]),
      );
      const pendingInstructions = new Map<string, AgentsMdFile>();
      const prompt: PromptParts = {
        now: deps.now?.() ?? new Date(),
        profile: profile ?? {},
        facts: knownFacts,
        agentsMd: agentsMd ?? [],
        skills: skills ?? [],
        channel: input.channel,
      };
      const system: ChatMessage = {
        role: "system",
        content: buildSystemPrompt(prompt),
      };
      context.assertFits([system, user]);
      const messages: ChatMessage[] = [system, ...history, user];
      await sessions.append(input.sessionId, input.channel, user);

      emit({ type: "status", taskId, text: "думаю…" });
      const result = await runAgent({
        llm: deps.llm,
        model: deps.models.main,
        tools: deps.tools,
        messages,
        maxSteps: deps.maxSteps ?? 30,
        tracer,
        parentSpan: root,
        usage: meter,
        ctx: {
          sessionId: input.sessionId,
          taskId,
          ownerId: input.ownerId,
          workspaceRoot,
          requireInstructions: async (directory) => {
            const files = await deps.instructions?.(directory);
            const unseen = files?.filter(
              (file) => instructions.get(file.path)?.content !== file.content,
            );
            if (!unseen?.length) return;
            for (const file of unseen) pendingInstructions.set(file.path, file);
            throw new Error(
              `Загружены правила ${unseen.map((file) => file.path).join(", ")}. Проверь их перед повторным вызовом.`,
            );
          },
          ...(hooks.signal ? { signal: hooks.signal } : {}),
          requestApproval: hooks.requestApproval ?? (async () => false),
        },
        onMessage: (message) =>
          sessions.append(input.sessionId, input.channel, message),
        beforeStep: async (current, info) => {
          if (pendingInstructions.size > 0) {
            for (const [path, file] of pendingInstructions) {
              instructions.set(path, file);
            }
            pendingInstructions.clear();
            prompt.agentsMd = [...instructions.values()];
            current[0] = { role: "system", content: buildSystemPrompt(prompt) };
            info.lastPromptTokens = undefined;
            info.messagesAtLastRequest = undefined;
          }
          const compaction = await context.maybeCompact(current, info);
          if (compaction) {
            // После сокращения точное число токенов прошлого запроса устарело
            info.lastPromptTokens = undefined;
            info.messagesAtLastRequest = undefined;
          }
          context.assertFits(current, info);
          if (!compaction) return;
          compactions.push(compaction);
          if (compaction.kind === "summarized" && compaction.summary) {
            await sessions.compact(
              input.sessionId,
              compaction.summary,
              compaction.keptMessages,
            );
          }
          emit({
            type: "status",
            taskId,
            text: `контекст сжат: ${compaction.tokensBefore} → ${compaction.tokensAfter} токенов`,
          });
        },
        onEvent: (event) => {
          if (event.type === "tool_call")
            emit({
              type: "tool_call",
              taskId,
              name: event.name,
              argsPreview: event.args.slice(0, 200),
            });
          if (event.type === "tool_result")
            emit({
              type: "tool_result",
              taskId,
              name: event.name,
              ok: event.ok,
            });
        },
      });

      const total = meter.total();
      emit({ type: "message", taskId, text: result.finalText });
      emit({
        type: "done",
        taskId,
        usage: {
          promptTokens: total.promptTokens,
          completionTokens: total.completionTokens,
          totalTokens: total.totalTokens,
        },
      });
      root.setAttributes({
        "output.value": result.finalText.slice(0, 4000),
        "llm.token_count.total": total.totalTokens,
        "assistant.cost_usd": total.costUsd,
      });

      await this.safe(
        "usage",
        () =>
          deps.usageStore?.record(
            { sessionId: input.sessionId, taskId, channel: input.channel },
            meter.models(),
          ),
        undefined,
      );
      this.log(
        "info",
        {
          sessionId: input.sessionId,
          taskId,
          traceId: root.traceId,
          channel: input.channel,
          steps: result.steps,
          tokens: total.totalTokens,
          costUsd: total.costUsd,
          compactions: compactions.length,
        },
        "задача выполнена",
      );

      const background = this.learn(
        input,
        taskId,
        [user, { role: "assistant", content: result.finalText }],
        knownFacts,
      ).finally(() => this.backgroundTasks.delete(background));
      this.backgroundTasks.add(background);

      return {
        taskId,
        text: result.finalText,
        usage: total,
        byModel: meter.models(),
        compactions,
        stoppedBy: result.stoppedBy,
        background,
      };
    } catch (error) {
      root.recordError(error);
      emit({
        type: "error",
        taskId,
        text: error instanceof Error ? error.message : String(error),
      });
      this.log(
        "error",
        {
          sessionId: input.sessionId,
          taskId,
          traceId: root.traceId,
          error: String(error),
        },
        "задача упала",
      );
      throw error;
    } finally {
      root.end();
      await lockedSession?.release();
    }
  }

  private async learn(
    input: TaskInput,
    taskId: string,
    messages: ChatMessage[],
    known: string[],
  ): Promise<void> {
    const { extractFacts, facts } = this.deps;
    if (!extractFacts || !facts) return;
    const meter = new UsageMeter();
    const tracer = this.deps.tracer ?? noopTracer;
    const span = tracer.startSpan("memory.extract", "CHAIN", {
      "session.id": input.sessionId,
      "assistant.task_id": taskId,
    });
    const llm = tracedClient(meteredClient(this.deps.llm, meter), tracer, span);
    try {
      const found = await extractFacts(messages, known, input.sessionId, llm);
      for (const fact of found)
        await facts.remember(input.ownerId, fact, [], "extract");
      if (found.length)
        this.log(
          "info",
          { sessionId: input.sessionId, facts: found.length },
          "факты сохранены",
        );
    } catch (error) {
      this.log(
        "warn",
        { error: String(error) },
        "извлечение фактов не удалось",
      );
    } finally {
      span.end();
      if (meter.models().length)
        await this.safe(
          "usage",
          () =>
            this.deps.usageStore?.record(
              { sessionId: input.sessionId, taskId, channel: input.channel },
              meter.models(),
            ),
          undefined,
        );
    }
  }

  private async safe<T>(
    what: string,
    fn: () => Promise<T> | undefined,
    fallback: T,
  ): Promise<T> {
    try {
      return (await fn()) ?? fallback;
    } catch (error) {
      // одно и то же предупреждение (например, «не реализовано») — один раз за процесс
      const key = `${what}:${String(error)}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        this.log(
          "warn",
          { part: what, error: String(error) },
          `${what}: пропущено`,
        );
      }
      return fallback;
    }
  }

  private log(
    level: "info" | "warn" | "error",
    data: Record<string, unknown>,
    msg: string,
  ): void {
    this.deps.log?.(level, data, msg);
  }
}

/** История в памяти процесса — для тестов и запуска без Postgres. */
export class InMemorySessionStore implements SessionStore {
  private readonly data = new Map<
    string,
    { messages: ChatMessage[]; summary?: string }
  >();

  async ensureSession(sessionId: string): Promise<void> {
    if (!this.data.has(sessionId)) this.data.set(sessionId, { messages: [] });
  }

  async append(
    sessionId: string,
    _channel: string,
    message: ChatMessage,
  ): Promise<void> {
    await this.ensureSession(sessionId);
    this.data.get(sessionId)!.messages.push(message);
  }

  async load(sessionId: string): Promise<ChatMessage[]> {
    const session = this.data.get(sessionId);
    if (!session) return [];
    const history = [...session.messages];
    return session.summary
      ? [
          {
            role: "assistant",
            content: `${SUMMARY_PREFIX}\n${session.summary}`,
          },
          ...history,
        ]
      : history;
  }

  async compact(
    sessionId: string,
    summary: string,
    keptMessages: number,
  ): Promise<number> {
    const session = this.data.get(sessionId);
    if (!session) return 0;
    const removed = Math.max(0, session.messages.length - keptMessages);
    session.messages = session.messages.slice(removed);
    session.summary = summary;
    return removed;
  }
}

/** Обёртка, которая записывает расход каждого вызова в UsageMeter. */
export function meteredClient(llm: LlmClient, meter: UsageMeter): LlmClient {
  return {
    async chat(request, signal) {
      const response = await llm.chat(request, signal);
      meter.record(request.model, response);
      return response;
    },
  };
}
