import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { FakeLlmClient, runAgent, ToolRegistry } from "@assistant/core";
import { stationFromEnv } from "@assistant/integrations";
import { stationPhraseTool } from "./alice";

test("озвучивание через агента требует подтверждения до отправки", async () => {
  const tools = new ToolRegistry();
  const spoken: string[] = [];
  tools.register(
    stationPhraseTool("alice_say", async (text) => {
      spoken.push(text);
      return { accepted: true, entity_id: "media_player.test" };
    }),
  );
  const ctx = {
    workspaceRoot: ".",
    taskId: "test",
    sessionId: "test",
    requestApproval: async () => false,
  };
  const args = JSON.stringify({ text: "Привет!" });
  assert.equal((await tools.call("alice_say", args, ctx)).ok, false);
  assert.equal(spoken.length, 0);
  assert.equal(
    (
      await tools.call("alice_say", args, {
        ...ctx,
        requestApproval: async () => true,
      })
    ).ok,
    true,
  );
  assert.deepEqual(spoken, ["Привет!"]);
});

test("автономный CLI отдельно проверяет Станцию, речь и сценарии", async (t) => {
  const entity = "media_player.mini";
  const text = "Илья, «раз, два», проверка!";
  const calls: Array<{
    path: string;
    method?: string;
    auth?: string;
    body: string;
  }> = [];
  let stationState = "idle";
  let mediaStatus = 200;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = req.url ?? "";
    calls.push({
      path,
      method: req.method,
      auth: req.headers.authorization,
      body,
    });
    res.setHeader("content-type", "application/json");
    if (path === "/api/states/" + entity)
      res.end(JSON.stringify({ entity_id: entity, state: stationState }));
    else if (path === "/api/services/media_player/play_media") {
      res.writeHead(mediaStatus);
      res.end("[]");
    } else if (path === "/v1.0/user/info")
      res.end(
        JSON.stringify({
          status: "ok",
          scenarios: [{ id: "s1", name: "Проверка" }],
        }),
      );
    else if (path === "/v1.0/scenarios/s1/actions")
      res.end(JSON.stringify({ status: "ok" }));
    else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const cli = resolve(import.meta.dirname, "../../../../scripts/alice.mjs");
  const run = (command: string, args: string[], env: NodeJS.ProcessEnv) =>
    promisify(execFile)(process.execPath, [cli, command, ...args], {
      env: {
        ...process.env,
        YANDEX_IOT_TOKEN: "",
        HOME_ASSISTANT_TOKEN: "",
        ...env,
      },
    });
  const ha = {
    HOME_ASSISTANT_URL: url,
    HOME_ASSISTANT_TOKEN: "ha-test",
    YANDEX_STATION_ENTITY_ID: entity,
  };
  const iot = { YANDEX_IOT_BASE_URL: url, YANDEX_IOT_TOKEN: "iot-test" };
  assert.equal(JSON.parse((await run("station", [], ha)).stdout).state, "idle");
  assert.equal(
    JSON.parse((await run("say", [text], ha)).stdout).accepted,
    true,
  );
  assert.deepEqual(calls.at(-1), {
    path: "/api/services/media_player/play_media",
    method: "POST",
    auth: "Bearer ha-test",
    body: JSON.stringify({
      entity_id: entity,
      media_content_type: "text",
      media_content_id: text,
    }),
  });
  const phrase = "Включи музыку";
  const requested: string[] = [];
  const tools = new ToolRegistry();
  tools.register(
    stationPhraseTool("alice_station_command", (text) =>
      stationFromEnv(ha).command(text),
    ),
  );
  for (const approved of [false, true]) {
    const before = calls.length;
    await runAgent({
      llm: new FakeLlmClient([
        {
          toolCalls: [
            { name: "alice_station_command", args: { text: phrase } },
          ],
        },
        { text: "Ответ" },
      ]),
      model: "assistant-mock",
      messages: [{ role: "user", content: "Алиса, включи музыку" }],
      tools,
      ctx: {
        workspaceRoot: ".",
        taskId: "station",
        sessionId: "test",
        requestApproval: async (question) => {
          requested.push(question);
          return approved;
        },
      },
    });
    assert.equal(calls.length - before, approved ? 2 : 0);
  }
  assert.equal(requested.length, 2);
  assert.ok(requested.every((question) => question.includes(phrase)));
  const commandRequest = {
    path: "/api/services/media_player/play_media",
    method: "POST",
    auth: "Bearer ha-test",
    body: JSON.stringify({
      entity_id: entity,
      media_content_type: "command",
      media_content_id: phrase,
    }),
  };
  assert.deepEqual(calls.at(-1), commandRequest);
  assert.equal(
    JSON.parse((await run("command", [phrase], ha)).stdout).accepted,
    true,
  );
  assert.deepEqual(calls.at(-1), commandRequest);
  mediaStatus = 401;
  await assert.rejects(run("say", [text], ha), /HTTP 401/);
  stationState = "unavailable";
  await assert.rejects(run("say", [text], ha), /недоступна/);
  assert.equal(calls.at(-1)?.method, "GET");
  assert.equal(
    JSON.parse((await run("list", [], iot)).stdout).scenarios[0].id,
    "s1",
  );
  assert.equal(
    JSON.parse((await run("scenario", ["Проверка"], iot)).stdout).target.id,
    "s1",
  );
  assert.deepEqual(calls.at(-1), {
    path: "/v1.0/scenarios/s1/actions",
    method: "POST",
    auth: "Bearer iot-test",
    body: "{}",
  });
});
