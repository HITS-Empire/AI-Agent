import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { PROJECT_NAME, createLogger, loadConfig } from "@assistant/shared";
import {
  AGENT_QUEUE,
  EventBus,
  createAgentWorker,
  createReminderPublisher,
  createReminderWorker,
  ownerSession,
} from "@assistant/queue";
import { createRuntimeFromConfig } from "@assistant/runtime";

/**
 * Worker выполняет задачи агента и доставляет напоминания.
 * Задача из AGENT_QUEUE → рантайм (память, system prompt, compaction, инструменты) → AgentEvent в events:<sessionId>.
 * Напоминания остаются в очередях доставки интерфейсов до подтверждения
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger("worker", config.logLevel);
  const { ownerId } = ownerSession();

  const bundle = await createRuntimeFromConfig(config, log, {
    serviceName: "assistant-worker",
    root: resolve(import.meta.dirname, "../../.."),
  });
  const bus = new EventBus(config.redisUrl);
  const reminderPublisher = createReminderPublisher(config.redisUrl);
  const reminders = createReminderWorker(
    config.redisUrl,
    async (reminder, occurrenceId) => {
      await reminderPublisher.publish(
        reminder.sessionId,
        occurrenceId,
        reminder.text,
      );
      log.info(
        { reminderId: reminder.id, sessionId: reminder.sessionId },
        "напоминание",
      );
    },
  );
  reminders.on("failed", (job, error) =>
    log.warn(
      { reminderId: job?.data.id, error: error.message },
      "не удалось поставить напоминание в очередь доставки",
    ),
  );

  const worker = createAgentWorker(config.redisUrl, async (task) => {
    // Задания, уже поставленные старой версией планировщика
    if (task.channel === "scheduler") {
      await reminderPublisher.publish(
        task.sessionId,
        task.taskId,
        task.text.replace(/^Напоминание: /, ""),
      );
      return;
    }
    log.info(
      { taskId: task.taskId, sessionId: task.sessionId, channel: task.channel },
      "задача",
    );
    const channel = task.channel;
    let published = Promise.resolve();
    const publish = (event: Parameters<EventBus["publish"]>[1]) => {
      published = published.then(async () => {
        if (
          (channel === "cli" || channel === "telegram") &&
          (event.type === "message" || event.type === "error")
        ) {
          await bus.publishReply(task.sessionId, channel, event);
          return;
        }
        await bus.publish(task.sessionId, event).catch((error: unknown) => {
          log.warn({ error: String(error) }, "не удалось опубликовать событие");
        });
      });
      // Ошибку записи ответа поднимет finally, даже если рантайм ещё работает
      void published.catch(() => undefined);
      return published;
    };
    try {
      const result = await bundle.runtime.run(
        { ...task, ownerId },
        {
          onEvent: (event) => {
            void publish(event);
          },
          requestApproval: async (text) => {
            const requestId = randomUUID();
            await publish({
              type: "approval_required",
              taskId: task.taskId,
              requestId,
              text,
            });
            return bus.waitApproval(requestId);
          },
        },
      );
      return { text: result.text, usage: result.usage };
    } finally {
      await published;
    }
  });

  worker.on("failed", (job, error) =>
    log.error(
      { taskId: job?.data.taskId, error: error.message },
      "задача упала",
    ),
  );
  log.info(
    { queue: AGENT_QUEUE, shellMode: config.sandbox.shellMode },
    `${PROJECT_NAME} worker запущен`,
  );

  const stop = async () => {
    log.info("останавливаюсь");
    await reminders.close();
    await worker.close();
    await reminderPublisher.close();
    await bus.close();
    await bundle.shutdown();
    process.exit(0);
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
