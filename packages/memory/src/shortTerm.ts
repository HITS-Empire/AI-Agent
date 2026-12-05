import type pg from "pg";
import { SUMMARY_PREFIX, type ChatMessage } from "@assistant/core";

/**
 * Краткосрочная память: история сессии. Сессия принадлежит владельцу, а не каналу,
 * поэтому разговор из Telegram продолжается в CLI.
 */
export class ShortTermMemory {
  constructor(
    private readonly pool: pg.Pool,
    private readonly client?: pg.PoolClient,
  ) {}

  private get db() {
    return this.client ?? this.pool;
  }

  /** Блокировка сессии между процессами, на одном соединении со всеми записями задачи */
  async lock(sessionId: string): Promise<{
    sessions: ShortTermMemory;
    release(): Promise<void>;
  }> {
    const client = await this.pool.connect();
    const key = `assistant:session:${sessionId}`;
    let disconnected = false;
    const onError = () => {
      disconnected = true;
    };
    client.on("error", onError);
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
        key,
      ]);
    } catch (error) {
      client.removeListener("error", onError);
      client.release(true);
      throw error;
    }

    return {
      sessions: new ShortTermMemory(this.pool, client),
      async release() {
        try {
          if (!disconnected) {
            await client.query(
              "SELECT pg_advisory_unlock(hashtextextended($1, 0))",
              [key],
            );
          }
        } catch {
          disconnected = true;
        } finally {
          client.removeListener("error", onError);
          client.release(disconnected);
        }
      },
    };
  }

  async ensureSession(sessionId: string, ownerId: string): Promise<void> {
    await this.db.query(
      `INSERT INTO sessions (id, owner_id) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET updated_at = now()`,
      [sessionId, ownerId],
    );
  }

  async append(
    sessionId: string,
    channel: string,
    message: ChatMessage,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO messages (session_id, channel, role, payload) VALUES ($1, $2, $3, $4)`,
      [sessionId, channel, message.role, JSON.stringify(message)],
    );
  }

  /** Активная история: последняя сводка ассистента и несвёрнутые сообщения по порядку */
  async load(sessionId: string): Promise<ChatMessage[]> {
    const summary = await this.db.query<{ content: string }>(
      `SELECT content FROM summaries WHERE session_id = $1 ORDER BY id DESC LIMIT 1`,
      [sessionId],
    );
    const rows = await this.db.query<{ payload: ChatMessage }>(
      `SELECT payload FROM messages WHERE session_id = $1 AND NOT compacted ORDER BY id`,
      [sessionId],
    );
    const history = sanitizeHistory(rows.rows.map((row) => row.payload));
    const latest = summary.rows[0];
    return latest
      ? [
          {
            role: "assistant",
            content: `${SUMMARY_PREFIX}\n${latest.content}`,
          },
          ...history,
        ]
      : history;
  }

  /**
   * Отразить compaction: все активные сообщения, кроме последних keptMessages, помечаются свёрнутыми,
   * сводка сохраняется. Сообщения пишутся в БД сразу, поэтому порядок в памяти и в БД совпадает.
   */
  async compact(
    sessionId: string,
    summary: string,
    keptMessages: number,
  ): Promise<number> {
    const client = this.client ?? (await this.pool.connect());
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<{ id: string; payload: ChatMessage }>(
        `SELECT id, payload FROM messages
         WHERE session_id = $1 AND NOT compacted ORDER BY id`,
        [sessionId],
      );
      const history = validHistoryEntries(rows.map((row) => row.payload));
      const firstKept =
        keptMessages > 0
          ? history[Math.max(0, history.length - keptMessages)]
          : undefined;
      const firstKeptId = firstKept ? rows[firstKept.index]!.id : null;
      const result = await client.query(
        `UPDATE messages SET compacted = true
         WHERE session_id = $1 AND NOT compacted AND ($2::bigint IS NULL OR id < $2)`,
        [sessionId, firstKeptId],
      );
      await client.query(
        `INSERT INTO summaries (session_id, content, messages_compacted) VALUES ($1, $2, $3)`,
        [sessionId, summary, result.rowCount ?? 0],
      );
      await client.query("COMMIT");
      return result.rowCount ?? 0;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (!this.client) client.release();
    }
  }

  async clear(sessionId: string): Promise<void> {
    await this.db.query(
      `UPDATE messages SET compacted = true WHERE session_id = $1`,
      [sessionId],
    );
    await this.db.query(`DELETE FROM summaries WHERE session_id = $1`, [
      sessionId,
    ]);
  }
}

/**
 * Защита от «битой» истории (например, процесс упал между tool_call и tool):
 * сохраняем результаты только из непрерывного блока после вызова, чтобы восстановить
 * валидный порядок даже для историй, перемешанных старой версией.
 */
export function sanitizeHistory(messages: ChatMessage[]): ChatMessage[] {
  return validHistoryEntries(messages).map(({ message }) => message);
}

interface HistoryEntry {
  index: number;
  message: ChatMessage;
}

/** Номера исходных строк позволяют compaction оставить столько же сообщений, сколько было в контексте */
function validHistoryEntries(messages: ChatMessage[]): HistoryEntry[] {
  const result: HistoryEntry[] = [];
  for (let i = 0; i < messages.length; i++) {
    const index = i;
    const message = messages[i]!;
    if (message.role === "assistant" && message.tool_calls?.length) {
      const pending = new Set(message.tool_calls.map((call) => call.id));
      const answers: HistoryEntry[] = [];
      for (
        let next = messages[i + 1];
        next?.role === "tool";
        next = messages[i + 1]
      ) {
        i++;
        if (pending.delete(next.tool_call_id))
          answers.push({ index: i, message: next });
      }
      const calls = message.tool_calls.filter((call) => !pending.has(call.id));
      if (calls.length === 0) {
        if (message.content)
          result.push({
            index,
            message: { role: "assistant", content: message.content },
          });
        continue;
      }
      result.push(
        { index, message: { ...message, tool_calls: calls } },
        ...answers,
      );
    } else if (message.role !== "tool") {
      result.push({ index, message });
    }
  }
  return result;
}
