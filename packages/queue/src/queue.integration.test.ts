import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentEvent } from "@assistant/shared";
import {
  EventBus,
  createAgentQueue,
  createAgentWorker,
  enqueueAgentTask,
  redisConnection,
} from "./index";
import { reduceTurn, type TurnState } from "./submit";

const url = process.env.TEST_REDIS_URL;

test("redisConnection разбирает URL", () => {
  assert.deepEqual(redisConnection("redis://u:p%40ss@host:6380/2"), {
    host: "host",
    port: 6380,
    username: "u",
    password: "p@ss",
    db: 2,
  });
});

test(
  "EventBus: события сессии и подтверждения",
  { skip: !url && "нет TEST_REDIS_URL" },
  async () => {
    const bus = new EventBus(url!);
    const got: AgentEvent[] = [];
    const unsubscribe = await bus.subscribe("test:session", (e) => got.push(e));
    await bus.publish("test:session", {
      type: "message",
      taskId: "t",
      text: "привет",
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(got, [{ type: "message", taskId: "t", text: "привет" }]);

    const waiting = bus.waitApproval("req-1", 5);
    await bus.answerApproval("req-1", true);
    assert.equal(await waiting, true);
    assert.equal(await bus.waitApproval("req-2", 1), false);

    await unsubscribe();
    await bus.close();
  },
);

test(
  "ответы переживают отключение интерфейса и повторяются после ошибки доставки",
  { skip: !url && "нет TEST_REDIS_URL", timeout: 10_000 },
  async () => {
    const publisher = new EventBus(url!);
    const sessionId = `test:${randomUUID()}`;
    const first = new EventBus(url!);
    const active = new EventBus(url!);
    const restarted = new EventBus(url!);
    const replies: string[] = [];
    const cliReplies: string[] = [];
    const errors: string[] = [];
    let attempts = 0;
    const onError = (error: unknown) => errors.push(String(error));
    const waitFor = async (condition: () => boolean) => {
      const deadline = Date.now() + 2_500;
      while (!condition() && Date.now() < deadline) await delay(20);
      assert.ok(condition(), "Ответ не доставлен");
    };
    try {
      first.subscribeReplies(
        sessionId,
        "telegram",
        async (event) => {
          replies.push(event.text);
        },
        { onError },
      );
      await publisher.publishReply(sessionId, "telegram", {
        type: "message",
        taskId: "before",
        text: "ответ до отключения",
      });
      await waitFor(() => replies.length === 1);
      await first.close();
      await publisher.publishReply(sessionId, "telegram", {
        type: "message",
        taskId: "first",
        text: "ответ после отключения",
      });
      await publisher.publishReply(sessionId, "telegram", {
        type: "error",
        taskId: "second",
        text: "ошибка задачи",
      });
      restarted.subscribeReplies(
        sessionId,
        "cli",
        async (event) => {
          cliReplies.push(event.text);
        },
        { onError },
      );
      active.subscribeReplies(
        sessionId,
        "telegram",
        async (event) => {
          attempts++;
          if (attempts === 1) throw new Error("временный сбой интерфейса");
          replies.push(event.text);
        },
        { onError, retryDelayMs: 20 },
      );
      await waitFor(() => replies.length === 3);
      await active.close();
      restarted.subscribeReplies(
        sessionId,
        "telegram",
        async (event) => {
          replies.push(event.text);
        },
        { onError },
      );
      await publisher.publishReply(sessionId, "cli", {
        type: "message",
        taskId: "cli",
        text: "ответ CLI",
      });
      await publisher.publishReply(sessionId, "telegram", {
        type: "message",
        taskId: "after",
        text: "новый ответ",
      });
      await waitFor(
        () => replies.includes("новый ответ") && cliReplies.length > 0,
      );
      assert.deepEqual(replies, [
        "ответ до отключения",
        "ответ после отключения",
        "ошибка задачи",
        "новый ответ",
      ]);
      assert.deepEqual(cliReplies, ["ответ CLI"]);
      assert.deepEqual(errors, ["Error: временный сбой интерфейса"]);
    } finally {
      await first.close();
      await active.close();
      await restarted.close();
      await publisher.close();
    }
  },
);

test(
  "задача из очереди возвращается событием в ту же сессию",
  { skip: !url && "нет TEST_REDIS_URL" },
  async () => {
    const name = `assistant-test-${randomUUID()}`;
    const queue = createAgentQueue(url!, name);
    const bus = new EventBus(url!);
    const sessionId = `test:${randomUUID()}`;
    const events: AgentEvent[] = [];
    const unsubscribe = await bus.subscribe(sessionId, (event) =>
      events.push(event),
    );
    const worker = createAgentWorker(
      url!,
      async (task) => {
        await bus.publish(task.sessionId, {
          type: "message",
          taskId: task.taskId,
          text: `эхо ${task.text}`,
        });
        await bus.publish(task.sessionId, {
          type: "done",
          taskId: task.taskId,
        });
      },
      1,
      name,
    );
    try {
      const task = await enqueueAgentTask(queue, {
        sessionId,
        channel: "cli",
        text: "привет",
      });
      const start: TurnState = {
        taskId: task.taskId,
        text: "",
        status: "running",
      };
      let state = start;
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline && state.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 50));
        state = events.reduce(reduceTurn, start);
      }
      assert.equal(state.status, "done");
      assert.equal(state.text, "эхо привет");
    } finally {
      await worker.close();
      await queue.close();
      await unsubscribe();
      await bus.close();
    }
  },
);
