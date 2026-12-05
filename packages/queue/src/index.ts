import type { AgentEvent, AgentTask } from "@assistant/shared";
import { setTimeout as delay } from "node:timers/promises";
import { Queue, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";

/**
 * Общая очередь задач для всех интерфейсов. Telegram и CLI кладут задачи сюда,
 * worker выполняет и публикует AgentEvent в канал events:<sessionId>.
 */
export const AGENT_QUEUE = "assistant-agent";
export const REMINDERS_QUEUE = "assistant-reminders";

export const eventsChannel = (sessionId: string): string =>
  `events:${sessionId}`;

export type TaskReply = Extract<AgentEvent, { type: "message" | "error" }>;
type ReplyChannel = "cli" | "telegram";
const REPLY_HISTORY_MS = 24 * 60 * 60 * 1000;

// Оставляем запас для других уже подключённых клиентов сессии и никогда не обрезаем неподтверждённые ответы
const acknowledgeReply = `
local previous = redis.call('GET', KEYS[2]) or '0-0'
local function parts(id)
  local time, seq = string.match(id, '^(%d+)-(%d+)$')
  return tonumber(time), tonumber(seq)
end
local time, seq = parts(ARGV[1])
local lastTime, lastSeq = parts(previous)
if time > lastTime or (time == lastTime and seq > lastSeq) then
  redis.call('SET', KEYS[2], ARGV[1])
  local cutoff = string.format('%.0f-0', math.min(time, tonumber(ARGV[2])))
  redis.call('XTRIM', KEYS[1], 'MINID', cutoff)
end
`;

/** BullMQ принимает опции ioredis, а не URL — разбираем сами. */
export function redisConnection(redisUrl: string): {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
} {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db: url.pathname.length > 1 ? Number(url.pathname.slice(1)) : undefined,
  };
}

export function createAgentQueue(
  redisUrl: string,
  name = AGENT_QUEUE,
): Queue<AgentTask> {
  return new Queue<AgentTask>(name, {
    connection: redisConnection(redisUrl),
  });
}

export function serializeEvent(event: AgentEvent): string {
  return JSON.stringify(event);
}

export function parseEvent(raw: string): AgentEvent {
  return JSON.parse(raw) as AgentEvent;
}

/** Worker очереди агента. Порядок задач внутри сессии обеспечивает рантайм. */
export function createAgentWorker(
  redisUrl: string,
  handler: (task: AgentTask, job: Job<AgentTask>) => Promise<unknown>,
  concurrency = 4,
  name = AGENT_QUEUE,
): Worker<AgentTask> {
  return new Worker<AgentTask>(name, (job) => handler(job.data, job), {
    connection: { ...redisConnection(redisUrl), maxRetriesPerRequest: null },
    concurrency,
  });
}

/** События задач для интерфейсов общей сессии */
export class EventBus {
  private readonly pub: Redis;
  private readonly subs: Redis[] = [];
  private readonly replyStops = new Set<() => Promise<void>>();

  constructor(private readonly redisUrl: string) {
    this.pub = new Redis(redisUrl, { lazyConnect: false });
  }

  async publish(sessionId: string, event: AgentEvent): Promise<void> {
    await this.pub.publish(eventsChannel(sessionId), serializeEvent(event));
  }

  /** Ответы ждут исходный интерфейс в Redis даже после выхода или обрыва связи */
  async publishReply(
    sessionId: string,
    channel: ReplyChannel,
    event: TaskReply,
  ): Promise<void> {
    await this.pub.xadd(
      replyStream(sessionId, channel),
      "*",
      "event",
      serializeEvent(event),
    );
  }

  /** Сохраняет позицию чтения только после успешного показа ответа владельцу */
  subscribeReplies(
    sessionId: string,
    channel: ReplyChannel,
    deliver: (event: TaskReply) => Promise<void>,
    options: { onError: (error: unknown) => void; retryDelayMs?: number },
  ): () => Promise<void> {
    const stream = replyStream(sessionId, channel);
    const checkpoint = `${stream}:checkpoint`;
    const reader = this.pub.duplicate();
    reader.on("error", options.onError);
    const abort = new AbortController();
    const read = async () => {
      let cursor: string | undefined;
      while (!abort.signal.aborted) {
        try {
          cursor ??= (await reader.get(checkpoint)) ?? "0-0";
          const batch = await reader.xread(
            "COUNT",
            1,
            "BLOCK",
            1_000,
            "STREAMS",
            stream,
            cursor,
          );
          const entry = batch?.[0]?.[1][0];
          if (!entry || abort.signal.aborted) continue;
          const [id, [, raw]] = entry;
          if (raw === undefined)
            throw new Error("В потоке ответов нет события");
          await deliver(parseEvent(raw) as TaskReply);
          await this.pub.eval(
            acknowledgeReply,
            2,
            stream,
            checkpoint,
            id,
            Date.now() - REPLY_HISTORY_MS,
          );
          cursor = id;
        } catch (error) {
          if (abort.signal.aborted) return;
          options.onError(error);
          await delay(options.retryDelayMs ?? 1_000, undefined, {
            signal: abort.signal,
          }).catch(() => undefined);
        }
      }
    };
    const reading = read();
    const stop = async () => {
      abort.abort();
      reader.disconnect();
      await reading;
      this.replyStops.delete(stop);
    };
    this.replyStops.add(stop);
    return stop;
  }

  /** Подписка на события сессии (для Telegram/CLI). Возвращает функцию отписки. */
  async subscribe(
    sessionId: string,
    onEvent: (event: AgentEvent) => void,
  ): Promise<() => Promise<void>> {
    return this.subscribeChannel(eventsChannel(sessionId), (raw) =>
      onEvent(parseEvent(raw)),
    );
  }

  private async subscribeChannel(
    channel: string,
    receive: (raw: string) => void,
  ): Promise<() => Promise<void>> {
    const sub = new Redis(this.redisUrl);
    this.subs.push(sub);
    sub.on("message", (_channel: string, raw: string) => receive(raw));
    await sub.subscribe(channel);
    return async () => {
      await sub.quit().catch(() => undefined);
    };
  }

  /**
   * Подтверждение опасного действия: worker публикует approval_required и ждёт ответа
   * интерфейса в списке approval:<requestId> (BLPOP), по таймауту — отказ.
   */
  async waitApproval(requestId: string, timeoutSec = 300): Promise<boolean> {
    const client = this.pub.duplicate();
    try {
      const reply = await client.blpop(approvalKey(requestId), timeoutSec);
      return reply?.[1] === "yes";
    } finally {
      client.disconnect();
    }
  }

  async answerApproval(requestId: string, approved: boolean): Promise<void> {
    await this.pub
      .multi()
      .rpush(approvalKey(requestId), approved ? "yes" : "no")
      .expire(approvalKey(requestId), 600)
      .exec();
  }

  async close(): Promise<void> {
    await Promise.all([...this.replyStops].map((stop) => stop()));
    await Promise.all(
      [this.pub, ...this.subs].map((c) => c.quit().catch(() => undefined)),
    );
  }
}

function replyStream(sessionId: string, channel: ReplyChannel): string {
  return `assistant:replies:${channel}:${sessionId}`;
}

export const approvalKey = (requestId: string): string =>
  `approval:${requestId}`;

export { enqueueAgentTask, ownerSession, reduceTurn } from "./submit";
export type { TurnState } from "./submit";
export {
  createReminderConsumer,
  createReminderPublisher,
} from "./reminderDelivery";
export {
  createBullReminderStore,
  createMemoryReminderStore,
  createReminderWorker,
  parseZonedIso,
  planReminder,
} from "./reminders";
export type {
  ReminderDraft,
  ReminderRecord,
  ReminderService,
  ReminderStore,
} from "./reminders";
