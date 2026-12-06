import { existsSync, readFileSync } from "node:fs";
import { parse } from "dotenv";
import { aliceClientFromEnv } from "../packages/integrations/src/alice/client.ts";
import { stationFromEnv } from "../packages/integrations/src/alice/station.ts";
import { aliceTools } from "../packages/runtime/src/tools/alice.ts";

const usage = [
  "node scripts/alice.mjs list",
  'node scripts/alice.mjs scenario "Имя или ID сценария"',
  "node scripts/alice.mjs station",
  'node scripts/alice.mjs command "Включи музыку"',
  'node scripts/alice.mjs say "Текст для колонки"',
].join("\n");

async function main() {
  const [command, ...words] = process.argv.slice(2);
  if (!command || ["help", "--help", "-h"].includes(command)) {
    console.log(usage);
    return;
  }
  const envFile = new URL("../.env", import.meta.url);
  if (existsSync(envFile)) {
    const values = parse(readFileSync(envFile));
    for (const [key, value] of Object.entries(values)) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
  const value = words.join(" ").trim();
  if (command === "station" && !value) return stationFromEnv().state();
  if (command === "command" && value) return stationFromEnv().command(value);
  if (command === "say" && value) return stationFromEnv().say(value);
  if ((command !== "list" || value) && (command !== "scenario" || !value))
    throw new Error(usage);
  const client = aliceClientFromEnv();
  if (!client) throw new Error("Укажи YANDEX_IOT_TOKEN в .env.");
  if (command === "list") {
    const home = await client.getHome();
    return {
      devices: home.devices.map(({ id, name, room }) => ({ id, name, room })),
      scenarios: home.scenarios,
    };
  }
  const tool = aliceTools(client).find((tool) => tool.name === "alice_command");
  const result = JSON.parse(
    await tool.execute({ command: "run", kind: "scenario", target: value }),
  );
  if (result.ambiguous)
    throw new Error(
      "Несколько сценариев с таким именем. Повтори с ID:\n" +
        JSON.stringify(result.matches, null, 2),
    );
  return result;
}

try {
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
