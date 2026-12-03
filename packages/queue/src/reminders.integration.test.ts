import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createReminderConsumer, createReminderPublisher } from "./index";
import { createBullReminderStore, createReminderWorker } from "./reminders";

const url = process.env.TEST_REDIS_URL;

test(
  "напоминание ждёт оба интерфейса в Redis и переживает повтор планировщика",
  { skip: !url && "нет TEST_REDIS_URL" },
  async () => {
    const name = `burmalda-reminders-${randomUUID()}`;
    const sessionId = `test:${randomUUID()}`;
    const service = createBullReminderStore(url!, name);
    const publisher = createReminderPublisher(url!);
    const cli: string[] = [];
    const telegram: string[] = [];
    const errors: unknown[] = [];
    let attempts = 0;
    const consumers: ReturnType<typeof createReminderConsumer>[] = [];
    const worker = createReminderWorker(
      url!,
      (reminder, occurrence) =>
        publisher.publish(reminder.sessionId, occurrence, reminder.text),
      name,
    );
    try {
      const completed = once(worker, "completed", {
        signal: AbortSignal.timeout(5_000),
      });
      const reminder = await service.store.create({
        text: "вода",
        at: new Date(Date.now() + 400).toISOString(),
        sessionId,
      });
      await completed;
      assert.equal((await service.store.list(sessionId)).length, 0);

      const cliWorker = createReminderConsumer(
        url!,
        sessionId,
        "cli",
        async (text) => {
          cli.push(text);
        },
        { onError: (error) => errors.push(error) },
      );
      consumers.push(cliWorker);
      await once(cliWorker, "completed", {
        signal: AbortSignal.timeout(5_000),
      });
      await publisher.publish(sessionId, reminder.id, reminder.text);

      const telegramWorker = createReminderConsumer(
        url!,
        sessionId,
        "telegram",
        async (text) => {
          attempts++;
          if (attempts === 1) throw new Error("Telegram временно недоступен");
          telegram.push(text);
        },
        { onError: (error) => errors.push(error), retryDelayMs: 100 },
      );
      consumers.push(telegramWorker);
      await once(telegramWorker, "completed", {
        signal: AbortSignal.timeout(5_000),
      });
      await delay(150);
      assert.deepEqual(cli, ["вода"]);
      assert.deepEqual(telegram, ["вода"]);
      assert.equal(attempts, 2);
      assert.deepEqual(errors.map(String), [
        "Error: Telegram временно недоступен",
      ]);
    } finally {
      await worker.close();
      await Promise.all(consumers.map((consumer) => consumer.close()));
      await service.close();
      await publisher.close();
    }
  },
);
