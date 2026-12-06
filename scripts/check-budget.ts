// Проверка бюджета на временном ключе с тестовым расходом и моделью-заглушкой
// Запуск: corepack pnpm@10.34.9 run check:budget
import { randomUUID } from "node:crypto";
import process from "node:process";
import {
  GatewayClient,
  GatewayError,
  type ChatRequest,
} from "../packages/core/src/index";

const base = (process.env.LITELLM_BASE_URL ?? "http://127.0.0.1:4000").replace(
  /\/$/,
  "",
);
const master = process.env.LITELLM_MASTER_KEY;
const model = "assistant-mock";
const maxBudget = 0.0005;
const testSpend = 0.001;
if (!master) throw new Error("нужен LITELLM_MASTER_KEY в .env");

/** Вызывает управляющий API LiteLLM без вывода ключей */
async function admin<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${master}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

const { key } = await admin<{ key: string }>("/key/generate", {
  key_alias: `budget-check-${randomUUID()}`,
  models: [model],
  max_budget: maxBudget,
});
const client = new GatewayClient({ baseUrl: base, apiKey: key, maxRetries: 0 });
const request: ChatRequest = {
  model,
  messages: [{ role: "user", content: "Ответь: ок" }],
};

try {
  await client.chat(request);
  console.log("1: запрос в пределах бюджета принят");

  await admin("/key/update", { key, spend: testSpend });
  console.log(`Тестовый расход $${testSpend} при лимите $${maxBudget}`);

  try {
    await client.chat(request);
    throw new Error("Шлюз принял запрос после превышения бюджета");
  } catch (error) {
    if (!(error instanceof GatewayError) || error.code !== "budget_exceeded")
      throw error;
    console.log(`2: отклонено шлюзом (${error.status} ${error.code})`);
  }
} finally {
  await admin("/key/delete", { keys: [key] });
}
console.log("Бюджет соблюдается. Временный ключ удалён");
