import { createHash } from "node:crypto";
import { DelayedError, Queue, Worker } from "bullmq";
import { redisConnection } from "./index";

const channels = ["cli", "telegram"] as const;
type ReminderChannel = (typeof channels)[number];
const RETRY_DELAY_MS = 60_000;

interface ReminderDelivery {
  text: string;
}

/** Сохраняет каждое срабатывание в очередях обоих каналов до их подключения */
export function createReminderPublisher(redisUrl: string) {
  const queues = new Map<string, Queue<ReminderDelivery>>();
  return {
    async publish(sessionId: string, occurrenceId: string, text: string) {
      const jobId = createHash("sha256").update(occurrenceId).digest("hex");
      await Promise.all(
        channels.map(async (channel) => {
          const name = queueName(sessionId, channel);
          let queue = queues.get(name);
          if (!queue) {
            queue = new Queue<ReminderDelivery>(name, {
              connection: redisConnection(redisUrl),
            });
            queues.set(name, queue);
          }
          await queue.add(
            "deliver",
            { text },
            {
              jobId,
              // Повтор планировщика не добавит доставку, уже подтверждённую каналом
              removeOnComplete: { age: 7 * 24 * 60 * 60 },
            },
          );
        }),
      );
    },
    async close() {
      await Promise.all([...queues.values()].map((queue) => queue.close()));
    },
  };
}

/** Подтверждает доставку после ответа интерфейса и оставляет сбои в очереди на повтор */
export function createReminderConsumer(
  redisUrl: string,
  sessionId: string,
  channel: ReminderChannel,
  deliver: (text: string) => Promise<void>,
  options: { onError: (error: unknown) => void; retryDelayMs?: number },
) {
  return new Worker<ReminderDelivery>(
    queueName(sessionId, channel),
    async (job, token) => {
      try {
        await deliver(job.data.text);
      } catch (error) {
        options.onError(error);
        await job.moveToDelayed(
          Date.now() + (options.retryDelayMs ?? RETRY_DELAY_MS),
          token,
        );
        throw new DelayedError();
      }
    },
    {
      connection: { ...redisConnection(redisUrl), maxRetriesPerRequest: null },
    },
  ).on("error", options.onError);
}

/** Доступ к одному каналу сессии не подтверждает доставку в другом */
function queueName(sessionId: string, channel: ReminderChannel): string {
  const session = createHash("sha256").update(sessionId).digest("hex");
  return `assistant-reminder-delivery-${channel}-${session}`;
}
