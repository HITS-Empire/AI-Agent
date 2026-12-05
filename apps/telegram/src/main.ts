import { Markup, Telegraf, TelegramError } from "telegraf";
import type { AgentEvent } from "@assistant/shared";
import { createLogger, loadConfig } from "@assistant/shared";
import {
  EventBus,
  createAgentQueue,
  createReminderConsumer,
  enqueueAgentTask,
  ownerSession,
} from "@assistant/queue";
import {
  approvalButtons,
  isOwner,
  parseApprovalCallback,
  splitOwnerReply,
} from "./format";

/**
 * Telegram-бот отвечает только владельцу в личном чате.
 * Текст кладётся в общую очередь, ответы ждут доставки в Redis.
 * Сессия та же, что у CLI, поэтому разговор можно продолжить там.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger("telegram", config.logLevel);

  if (!config.telegram.token) {
    throw new Error("Не задан TELEGRAM_BOT_TOKEN");
  }
  if (!config.telegram.ownerId) {
    throw new Error("Не задан TELEGRAM_OWNER_ID");
  }

  const { sessionId } = ownerSession();
  const ownerId = config.telegram.ownerId;
  const chatId = Number(ownerId);
  if (!Number.isSafeInteger(chatId) || chatId <= 0) {
    throw new Error("TELEGRAM_OWNER_ID должен быть ID пользователя Telegram");
  }
  const queue = createAgentQueue(config.redisUrl);
  const bus = new EventBus(config.redisUrl);
  const bot = new Telegraf(config.telegram.token);

  bot.use(async (ctx, next) => {
    if (!isOwner(ctx.from?.id, ctx.chat?.type, ownerId)) return;
    await next();
  });

  bot.start((ctx) =>
    ctx.reply(
      "Напишите задачу. Начатый здесь разговор можно продолжить в CLI.",
    ),
  );

  bot.on("text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (!text) return;
    await enqueueAgentTask(queue, {
      sessionId,
      channel: "telegram",
      text,
    });
    await ctx.reply("думаю…");
  });

  bot.action(/^apr:[0-9a-fA-F-]{36}:[yn]$/, async (ctx) => {
    const data = "data" in ctx.callbackQuery ? ctx.callbackQuery.data : "";
    const parsed = parseApprovalCallback(data);
    if (!parsed) return;
    await bus.answerApproval(parsed.requestId, parsed.approved);
    await ctx.answerCbQuery(parsed.approved ? "Разрешено" : "Отклонено");
    await ctx.editMessageText(parsed.approved ? "разрешено" : "отклонено");
  });

  await bus.subscribe(sessionId, (event) => {
    void deliver(bot, chatId, event).catch((error: unknown) =>
      log.warn({ error: String(error) }, "не удалось отправить сообщение"),
    );
  });
  bus.subscribeReplies(
    sessionId,
    "telegram",
    (event) => deliver(bot, chatId, event),
    {
      onError: (error) =>
        log.warn(
          { code: error instanceof TelegramError ? error.code : undefined },
          "не удалось доставить ответ",
        ),
    },
  );
  const reminders = createReminderConsumer(
    config.redisUrl,
    sessionId,
    "telegram",
    (text) => sendOwnerReply(bot, chatId, `Напоминание: ${text}`),
    {
      onError: (error) =>
        log.warn(
          { code: error instanceof TelegramError ? error.code : undefined },
          "не удалось отправить напоминание",
        ),
    },
  );

  await bot.telegram
    .setMyDescription(
      "Принимаю задачи и присылаю напоминания. История общая с CLI.",
    )
    .catch(() => undefined);
  await bot.telegram
    .setMyShortDescription("Задачи и напоминания")
    .catch(() => undefined);

  const stop = async () => {
    bot.stop("shutdown");
    await reminders.close();
    await queue.close();
    await bus.close();
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());

  log.info({ sessionId }, "telegram bot started");
  await bot.launch();
}

/** Отправляет части по порядку и прикрепляет кнопки к последней части */
async function sendOwnerReply(
  bot: Telegraf,
  chatId: number,
  text: string,
  extra?: Parameters<Telegraf["telegram"]["sendMessage"]>[2],
): Promise<void> {
  const parts = splitOwnerReply(text);
  for (const [index, part] of parts.entries()) {
    await bot.telegram.sendMessage(
      chatId,
      part,
      index === parts.length - 1 ? extra : undefined,
    );
  }
}

async function deliver(
  bot: Telegraf,
  chatId: number,
  event: AgentEvent,
): Promise<void> {
  if (event.type === "tool_call") {
    await sendOwnerReply(
      bot,
      chatId,
      `${event.name} ${event.argsPreview}`.trim(),
    );
    return;
  }
  if (event.type === "approval_required") {
    const buttons = approvalButtons(event.requestId);
    await sendOwnerReply(
      bot,
      chatId,
      event.text,
      Markup.inlineKeyboard([
        Markup.button.callback("Разрешить", buttons.yes),
        Markup.button.callback("Отклонить", buttons.no),
      ]),
    );
    return;
  }
  if (event.type === "message" || event.type === "error") {
    await sendOwnerReply(
      bot,
      chatId,
      event.text.trim() ? event.text : "Ответ пуст.",
    );
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
