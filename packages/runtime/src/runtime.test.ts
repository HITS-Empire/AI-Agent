import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import {
  collectAgentsMd,
  estimateTokens,
  FakeLlmClient,
  fsTools,
  shellTool,
  SUMMARY_PREFIX,
  ToolRegistry,
  type ChatMessage,
  type ModelUsage,
} from "@assistant/core";
import type { AgentEvent } from "@assistant/shared";
import { createPool, migrate, ShortTermMemory } from "@assistant/memory";
import {
  AgentRuntime,
  InMemorySessionStore,
  type RuntimeDeps,
} from "./runtime";
import { buildSystemPrompt } from "./prompt";

class FakeFacts {
  readonly saved: Array<{ text: string; source?: string }> = [];
  async recall(_owner: string, query: string) {
    return this.saved.filter(
      (f) => query.toLowerCase().includes("кофе") && f.text.includes("кофе"),
    );
  }
  async remember(
    _owner: string,
    text: string,
    _tags?: string[],
    source?: string,
  ) {
    this.saved.push({ text, ...(source ? { source } : {}) });
    return {};
  }
}

function setup(llm: FakeLlmClient, extra: Partial<RuntimeDeps> = {}) {
  const sessions = new InMemorySessionStore();
  const facts = new FakeFacts();
  const usage: Array<Array<[string, ModelUsage]>> = [];
  const tools = new ToolRegistry();
  tools.register<{ text: string }>({
    name: "remember",
    description: "запомнить",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    execute: async (args) => {
      await facts.remember("owner", args.text, [], "tool");
      return "Запомнил";
    },
  });
  const runtime = new AgentRuntime({
    llm,
    models: { main: "assistant-mock", fast: "assistant-mock" },
    tools,
    sessions,
    facts,
    profile: { all: async () => ({ имя: "Саша" }) },
    usageStore: { record: async (_e, byModel) => void usage.push(byModel) },
    context: { window: 100_000, compactAt: 0.7 },
    instructions: async () => {
      throw new Error("не реализовано: чтение AGENTS.md");
    },
    now: () => new Date("2026-11-24T05:00:00Z"),
    ...extra,
  });
  return { runtime, sessions, facts, usage };
}

const task = (text: string, channel: "cli" | "telegram" = "cli") => ({
  text,
  sessionId: "owner:main",
  ownerId: "owner",
  channel,
});

const databaseUrl = process.env.TEST_DATABASE_URL;
test(
  "Postgres: CLI ждёт незавершённый вызов инструмента из Telegram в другом рантайме",
  { skip: !databaseUrl && "нет TEST_DATABASE_URL", timeout: 15_000 },
  async () => {
    const workerPool = createPool(databaseUrl!);
    const cliPool = createPool(databaseUrl!);
    const ownerId = `test-${randomUUID()}`;
    const sessionId = `${ownerId}:main`;
    let enterTool!: () => void;
    let releaseTool!: () => void;
    const enteredTool = new Promise<void>((resolve) => {
      enterTool = resolve;
    });
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    const workerSessions = new ShortTermMemory(workerPool);
    const cliSessions = new ShortTermMemory(cliPool);
    const tools = new ToolRegistry();
    tools.register({
      name: "hold",
      description: "Дождаться продолжения теста",
      parameters: { type: "object" },
      async execute() {
        enterTool();
        await toolGate;
        return "Получен результат";
      },
    });
    const workerLlm = new FakeLlmClient([
      { toolCalls: [{ name: "hold", args: {} }] },
      { text: "Ответ Telegram" },
    ]);
    const cliLlm = new FakeLlmClient([{ text: "Ответ CLI" }]);
    const worker = setup(workerLlm, {
      sessions: workerSessions,
      tools,
    }).runtime;
    const cli = setup(cliLlm, { sessions: cliSessions }).runtime;
    const turns: Promise<unknown>[] = [];
    try {
      await migrate(workerPool, 1024);
      const telegramTurn = worker.run({
        ...task("Вопрос Telegram", "telegram"),
        ownerId,
        sessionId,
      });
      turns.push(telegramTurn);
      await Promise.race([enteredTool, telegramTurn]);
      turns.push(cli.run({ ...task("Вопрос CLI"), ownerId, sessionId }));
      // Дожидаемся ожидания advisory lock на стороне Postgres, а не случайной задержки CLI
      let waiting = false;
      for (let i = 0; i < 80 && !waiting && cliLlm.requests.length === 0; i++) {
        const { rows } = await cliPool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_locks
             WHERE locktype = 'advisory' AND NOT granted
               AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)
               AND database = (
                 SELECT oid FROM pg_database WHERE datname = current_database()
               )
           ) AS waiting`,
          [`assistant:session:${sessionId}`],
        );
        waiting = rows[0]!.waiting;
        if (!waiting) await pause(25);
      }
      assert.equal(waiting, true);
      assert.equal(cliLlm.requests.length, 0);
      releaseTool();
      await Promise.all(turns);

      const history = await cliSessions.load(sessionId);
      assert.deepEqual(
        history.map((message) => message.content),
        [
          "Вопрос Telegram",
          null,
          "Получен результат",
          "Ответ Telegram",
          "Вопрос CLI",
          "Ответ CLI",
        ],
      );
      assert.deepEqual(
        cliLlm.requests[0]?.messages.slice(1, -1),
        history.slice(0, 4),
      );
    } finally {
      releaseTool();
      await Promise.allSettled(turns);
      await workerPool
        .query("DELETE FROM sessions WHERE id = $1", [sessionId])
        .catch(() => undefined);
      await Promise.all([workerPool.end(), cliPool.end()]);
    }
  },
);

test("рантайм не запускает MCP stdio без Docker-транспорта", async () => {
  const errors: string[] = [];
  const { runtime } = setup(new FakeLlmClient([]), {
    log: (_level, data) => errors.push(String(data.error)),
  });
  const tools = await runtime.connectMcp([
    { name: "local", transport: "stdio", command: process.execPath },
  ]);
  assert.deepEqual(tools, []);
  assert.deepEqual(errors, ["Error: MCP stdio требует Docker-песочницу"]);
});

test("задача: инструмент, ответ, события, сохранение истории и расхода", async () => {
  const llm = new FakeLlmClient([
    {
      toolCalls: [
        { name: "remember", args: { text: "Владелец пьёт кофе без сахара" } },
      ],
    },
    {
      text: "Запомнил: кофе без сахара.",
      usage: { prompt_tokens: 120, completion_tokens: 8 },
    },
  ]);
  const { runtime, sessions, facts, usage } = setup(llm);
  const events: AgentEvent[] = [];

  const result = await runtime.run(task("Запомни: я пью кофе без сахара"), {
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.text, "Запомнил: кофе без сахара.");
  assert.deepEqual(
    events.map((e) => e.type),
    ["status", "tool_call", "tool_result", "message", "done"],
  );
  assert.equal(facts.saved[0]?.text, "Владелец пьёт кофе без сахара");
  const history = await sessions.load("owner:main");
  assert.deepEqual(
    history.map((m) => m.role),
    ["user", "assistant", "tool", "assistant"],
  );
  assert.equal(usage.length, 1);
  assert.equal(result.usage.promptTokens, 130);

  // system prompt: дата в Asia/Tomsk, профиль; сбой AGENTS.md не уронил задачу
  const system = llm.requests[0]!.messages[0]!.content!;
  assert.match(system, /Ты помогаешь владельцу с его задачами/);
  assert.match(system, /12:00/);
  assert.match(system, /имя: Саша/);
});

test("сессия общая для каналов: CLI продолжает разговор из Telegram, факты вспоминаются", async () => {
  const llm = new FakeLlmClient([
    { text: "Привет!" },
    (request) => {
      const roles = request.messages.map((m) => m.role);
      assert.deepEqual(roles, ["system", "user", "assistant", "user"]);
      assert.match(request.messages[0]!.content!, /кофе без сахара/);
      return { text: "Без сахара, как обычно." };
    },
  ]);
  const { runtime, facts } = setup(llm);
  facts.saved.push({ text: "Владелец пьёт кофе без сахара" });

  await runtime.run(task("Привет", "telegram"));
  const second = await runtime.run(task("Какой кофе мне сделать?", "cli"));
  assert.equal(second.text, "Без сахара, как обычно.");
});

test("рантайм показывает вложенные AGENTS.md до первого изменения файла", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "assistant-runtime-agents-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "package", "src");
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(join(root, "AGENTS.md"), "Общие правила"),
    writeFile(join(root, "package", "AGENTS.md"), "Правила пакета"),
    writeFile(join(directory, "AGENTS.md"), "В этом каталоге пишите «готово»"),
  ]);
  const target = join(directory, "note.txt");
  const tools = new ToolRegistry();
  for (const tool of fsTools()) tools.register(tool);
  const shellCalls: Array<string | undefined> = [];
  tools.register(
    shellTool({
      getRunner: () => ({
        kind: "sandbox",
        shellName: "bash (docker)",
        async run(_command, options) {
          shellCalls.push(options?.cwd);
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        },
      }),
    }),
  );
  const write = (content: string) => ({
    name: "write_file",
    args: { path: "package/src/note.txt", content },
  });
  const shell = { name: "shell", args: { command: "pwd", cwd: "package/src" } };
  const llm = new FakeLlmClient([
    (request) => {
      assert.match(request.messages[0]?.content ?? "", /Общие правила/);
      assert.doesNotMatch(request.messages[0]?.content ?? "", /Правила пакета/);
      return {
        toolCalls: [write("первая запись"), write("вторая запись"), shell],
      };
    },
    (request) => {
      const currentRules = request.messages[0]?.content ?? "";
      assert.match(
        currentRules,
        /Общие правила[\s\S]*Правила пакета[\s\S]*пишите «готово»/,
      );
      assert.match(request.messages.at(-1)?.content ?? "", /Загружены правила/);
      assert.equal(existsSync(target), false);
      assert.deepEqual(shellCalls, []);
      return { toolCalls: [write("готово"), shell] };
    },
    { text: "Записано" },
  ]);
  const { runtime } = setup(llm, {
    tools,
    workspaceRoot: root,
    instructions: (directory) => collectAgentsMd(root, directory),
  });

  assert.equal((await runtime.run(task("Создай файл"))).text, "Записано");
  assert.equal(await readFile(target, "utf8"), "готово");
  assert.equal(shellCalls[0]?.endsWith(join("package", "src")), true);
});

test("compaction: старая часть заменяется сводкой и в памяти процесса, и в хранилище", async () => {
  const long = "x".repeat(900);
  let summaries = 0;
  const learned: Array<string | null> = [];
  const responder = (request: { messages: ChatMessage[] }) => {
    if (request.messages[0]!.content!.includes("сжимаешь историю")) {
      summaries++;
      return { text: `- сводка №${summaries}` };
    }
    return { text: `ответ ${long}` };
  };
  const llm = new FakeLlmClient(Array.from({ length: 20 }, () => responder));
  const { runtime, sessions } = setup(llm, {
    context: { window: 2000, compactAt: 0.7 },
    extractFacts: async (messages) => {
      learned.push(messages[0]?.content ?? null);
      return [];
    },
  });

  const events: AgentEvent[] = [];
  const compactions = [];
  for (let i = 0; i < 5; i++) {
    const result = await runtime.run(task(`вопрос ${i} ${long}`), {
      onEvent: (e) => events.push(e),
    });
    await result.background;
    compactions.push(...result.compactions);
  }

  assert.ok(summaries >= 1);
  assert.ok(compactions.some((c) => c.kind === "summarized"));
  assert.ok(
    events.some((e) => e.type === "status" && e.text.includes("контекст сжат")),
  );
  const history = await sessions.load("owner:main");
  assert.deepEqual(
    learned,
    Array.from({ length: 5 }, (_, i) => `вопрос ${i} ${long}`),
  );
  assert.equal(history[0]!.role, "assistant");
  assert.equal(
    history[0]!.content,
    `${SUMMARY_PREFIX}\n- сводка №${summaries}`,
  );
  assert.equal(history.at(-2)!.content, `вопрос 4 ${long}`);
  // в запросах к основной модели после сжатия: system, сводка, короткий хвост — окно не переполнено
  const lastMain = llm.requests
    .filter((r) => !r.messages[0]!.content!.includes("сжимаешь"))
    .at(-1)!;
  assert.equal(lastMain.messages[1]!.role, "assistant");
  assert.ok(lastMain.messages[1]!.content!.startsWith(SUMMARY_PREFIX));
  assert.ok(lastMain.messages.length <= 6);
});

test("compaction: длинные свежие результаты помещаются в окно, вызовы и ответы остаются связаны", async (t) => {
  const window = 32_000;
  const question = "Суммируй документы";
  const content = `Начало ${"пример ".repeat(2800)}Конец`;
  const tools = new ToolRegistry();
  tools.register({
    name: "read_document",
    description: "Прочитать тестовый документ",
    parameters: { type: "object" },
    execute: async () => content,
  });
  const llm = new FakeLlmClient([
    {
      toolCalls: Array.from({ length: 5 }, () => ({
        name: "read_document",
        args: {},
      })),
    },
    ({ messages }) => {
      assert.deepEqual(messages[1], { role: "user", content: question });
      const call = messages[2];
      assert.equal(call?.role, "assistant");
      const outputs = messages.slice(3).filter((m) => m.role === "tool");
      assert.equal(outputs.length, 5);
      assert.deepEqual(
        outputs.map((m) => m.tool_call_id),
        call.tool_calls?.map((t) => t.id),
      );
      for (const output of outputs) {
        assert.match(
          output.content,
          /^Начало .*сокращён при compaction.*Конец$/s,
        );
        assert.ok(output.content.length < content.length);
      }
      return { text: "Готово" };
    },
  ]);
  const { runtime, sessions } = setup(llm, {
    tools,
    context: { window, compactAt: 0.7, providerOverheadTokens: 1700 },
  });

  const result = await runtime.run(task(question));
  assert.equal(result.text, "Готово");
  assert.equal(result.compactions.length, 1);
  const [compaction] = result.compactions;
  assert.equal(compaction!.kind, "pruned");
  assert.ok(compaction!.tokensBefore >= window);
  assert.ok(compaction!.tokensAfter <= window * 0.7);
  const stored = (await sessions.load("owner:main")).filter(
    (message) => message.role === "tool",
  );
  assert.deepEqual(
    stored.map((message) => message.content),
    Array(5).fill(content),
  );
  t.diagnostic(
    `Оценка контекста — ${compaction!.tokensBefore} → ${compaction!.tokensAfter} токенов. Лимит — ${window}.`,
  );
  t.diagnostic(`Полных результатов инструментов в истории — ${stored.length}.`);
  t.diagnostic(`Ответ агента — «${result.text}».`);
});

test("запрос больше окна отклоняется до вызова модели и не мешает следующей задаче", async () => {
  const llm = new FakeLlmClient([{ text: "Короткий ответ" }]);
  const { runtime, sessions } = setup(llm, {
    context: { window: 2_000, compactAt: 0.7 },
  });
  const events: AgentEvent[] = [];

  await assert.rejects(
    runtime.run(task("длинный фрагмент ".repeat(500)), {
      onEvent: (event) => events.push(event),
    }),
    /Контекст превышает окно модели/,
  );
  assert.equal(events.at(-1)?.type, "error");
  assert.equal(llm.requests.length, 0);
  assert.deepEqual(await sessions.load("owner:main"), []);
  assert.equal(
    (await runtime.run(task("Короткий вопрос"))).text,
    "Короткий ответ",
  );
});

test("старое сообщение за пределами окна сворачивается, новая задача сохраняется целиком", async () => {
  const window = 2_000;
  const latest = "Что осталось по задаче?";
  const llm = new FakeLlmClient([
    (request) => {
      assert.match(request.messages[0]?.content ?? "", /сжимаешь историю/);
      assert.ok(estimateTokens(request.messages) < window);
      assert.match(request.messages[1]?.content ?? "", /начало.*конец/s);
      return { text: "Сводка старой задачи" };
    },
    (request) => {
      assert.ok(estimateTokens(request.messages) < window);
      assert.equal(request.messages.at(-1)?.content, latest);
      return { text: "Продолжаю" };
    },
  ]);
  const { runtime, sessions } = setup(llm, {
    context: { window, compactAt: 0.7 },
  });
  await sessions.append("owner:main", "cli", {
    role: "user",
    content: `начало ${"длинная история ".repeat(1000)} конец`,
  });
  await sessions.append("owner:main", "cli", {
    role: "assistant",
    content: "Принял",
  });

  assert.equal((await runtime.run(task(latest))).text, "Продолжаю");
  assert.deepEqual(
    (await sessions.load("owner:main")).map((message) => message.content),
    [`${SUMMARY_PREFIX}\nСводка старой задачи`, latest, "Продолжаю"],
  );
});

test("задачи одной сессии выполняются по очереди", async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const slow: RuntimeDeps["llm"] = {
    async chat(request) {
      const text = String(request.messages.at(-1)!.content);
      order.push(`start ${text}`);
      if (text === "первая") await gate;
      order.push(`end ${text}`);
      return {
        id: "x",
        model: request.model,
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "ok" },
          },
        ],
      };
    },
  };
  const { runtime } = setup(new FakeLlmClient([]), { llm: slow });
  const a = runtime.run(task("первая"));
  const b = runtime.run(task("вторая"));
  await new Promise((r) => setTimeout(r, 20));
  release();
  await Promise.all([a, b]);
  assert.deepEqual(order, [
    "start первая",
    "end первая",
    "start вторая",
    "end вторая",
  ]);
});

test("фоновое извлечение фактов сохраняет новые факты", async () => {
  const seen: ChatMessage[][] = [];
  let releaseExtraction!: () => void;
  const extractionGate = new Promise<void>((resolve) => {
    releaseExtraction = resolve;
  });
  const llm = new FakeLlmClient([
    { text: "Учту." },
    { text: "[]", usage: { prompt_tokens: 50, completion_tokens: 2 } },
  ]);
  const { runtime, facts, usage } = setup(llm, {
    extractFacts: async (messages, _known, _session, metered) => {
      seen.push(messages);
      await extractionGate;
      await metered.chat({ model: "assistant-fast", messages: [] });
      return ["Владелец учится в ТГУ"];
    },
  });
  await runtime.run(task("Я учусь в ТГУ"));
  const closing = runtime.close();
  setImmediate(releaseExtraction);
  await closing;
  // расход извлечения записан отдельной строкой журнала
  assert.equal(usage.length, 2);
  assert.equal(usage[1]![0]![0], "assistant-fast");
  assert.deepEqual(
    seen[0]!.map((m) => m.role),
    ["user", "assistant"],
  );
  assert.deepEqual(facts.saved, [
    { text: "Владелец учится в ТГУ", source: "extract" },
  ]);
});

test("ошибка модели — событие error и проброс", async () => {
  const { runtime } = setup(new FakeLlmClient([]));
  const events: AgentEvent[] = [];
  await assert.rejects(
    runtime.run(task("x"), { onEvent: (e) => events.push(e) }),
    /сценарий закончился/,
  );
  assert.equal(events.at(-1)?.type, "error");
});

test("system prompt: скиллы только метаданными, AGENTS.md целиком", () => {
  const prompt = buildSystemPrompt({
    now: new Date("2026-11-24T05:00:00Z"),
    agentsMd: [{ path: "AGENTS.md", content: "Пиши тесты." }],
    skills: [
      {
        name: "alice-home",
        description: "Умный дом Алисы",
        path: "/s/SKILL.md",
      },
    ],
  });
  assert.match(prompt, /Инструкции из AGENTS.md\nПиши тесты\./);
  assert.match(prompt, /- alice-home: Умный дом Алисы/);
  assert.doesNotMatch(prompt, /\/s\/SKILL.md/);
});
