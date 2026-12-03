import { test } from "node:test";
import assert from "node:assert/strict";
import { createAliceClient } from "./client";

const TOKEN = "super-secret-token";

const home = {
  status: "ok",
  request_id: "req-1",
  rooms: [{ id: "room-1", name: "Кухня" }],
  groups: [
    {
      id: "group-1",
      name: "Люстра",
      aliases: ["Верхний свет"],
      type: "devices.types.light",
      devices: ["lamp-1"],
      capabilities: [
        {
          type: "devices.capabilities.on_off",
          state: { instance: "on", value: false },
        },
      ],
    },
  ],
  devices: [
    {
      id: "lamp-1",
      name: "Лампочка",
      aliases: [],
      type: "devices.types.light",
      room: "room-1",
      groups: ["group-1"],
      capabilities: [
        {
          type: "devices.capabilities.range",
          parameters: { instance: "brightness" },
          state: { instance: "brightness", value: 40 },
        },
      ],
    },
  ],
  scenarios: [{ id: "scene-1", name: "Я ушёл", is_active: true }],
  households: [{ id: "house-1", name: "Дом" }],
};

test("user/info: комната по id, яркость и сценарий", async () => {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const client = createAliceClient({
    token: TOKEN,
    fetchImpl: async (input, init) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return Response.json(home);
    },
  });
  const parsed = await client.getHome();
  assert.equal(calls[0]?.url, "https://api.iot.yandex.net/v1.0/user/info");
  assert.equal(calls[0]?.authorization, `Bearer ${TOKEN}`);
  assert.equal(parsed.devices[0]?.room, "Кухня");
  assert.equal(parsed.devices[0]?.type, "light");
  assert.equal(parsed.devices[0]?.capabilities[0]?.instance, "brightness");
  assert.equal(parsed.devices[0]?.capabilities[0]?.value, 40);
  assert.equal(parsed.groups[0]?.aliases[0], "Верхний свет");
  assert.equal(parsed.scenarios[0]?.name, "Я ушёл");
});

test("devices/actions включает лампу", async () => {
  const bodies: unknown[] = [];
  const client = createAliceClient({
    token: TOKEN,
    baseUrl: "https://iot.example/",
    fetchImpl: async (input, init) => {
      if (String(input).endsWith("/user/info")) return Response.json(home);
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        status: "ok",
        devices: [
          {
            id: "lamp-1",
            capabilities: [
              {
                type: "devices.capabilities.on_off",
                state: {
                  instance: "on",
                  action_result: { status: "DONE" },
                },
              },
            ],
          },
        ],
      });
    },
  });
  const reports = await client.actOnDevices([
    {
      id: "lamp-1",
      actions: [
        {
          type: "devices.capabilities.on_off",
          state: { instance: "on", value: true },
        },
      ],
    },
  ]);
  assert.equal(reports[0]?.status, "DONE");
  assert.deepEqual(bodies[0], {
    devices: [
      {
        id: "lamp-1",
        actions: [
          {
            type: "devices.capabilities.on_off",
            state: { instance: "on", value: true },
          },
        ],
      },
    ],
  });
});

test("редирект не выполняется", async () => {
  const client = createAliceClient({
    token: TOKEN,
    fetchImpl: async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/steal" },
      }),
  });
  await assert.rejects(client.getHome(), (error: unknown) => {
    const message = error instanceof Error ? error.message : "";
    assert.match(message, /редирект HTTP 302/);
    assert.doesNotMatch(message, /evil\.example/);
    return true;
  });
});

test("ошибка действия и чужой токен не попадают в текст", async () => {
  const client = createAliceClient({
    token: TOKEN,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/scenarios/scene-1/actions")) {
        return Response.json({ status: "ok", request_id: "req-2" });
      }
      if (url.includes("/groups/")) {
        return Response.json(
          { status: "error", message: `нет группы ${TOKEN}` },
          { status: 404 },
        );
      }
      return Response.json({
        status: "ok",
        devices: [
          {
            id: "lamp-1",
            capabilities: [
              {
                type: "devices.capabilities.on_off",
                state: {
                  instance: "on",
                  action_result: {
                    status: "ERROR",
                    error_code: "DEVICE_UNREACHABLE",
                    error_message: "лампа недоступна",
                  },
                },
              },
            ],
          },
        ],
      });
    },
  });
  await assert.rejects(
    () =>
      client.actOnDevices([
        {
          id: "lamp-1",
          actions: [
            {
              type: "devices.capabilities.on_off",
              state: { instance: "on", value: true },
            },
          ],
        },
      ]),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : "";
      assert.match(message, /DEVICE_UNREACHABLE/);
      assert.doesNotMatch(message, /super-secret-token/);
      return true;
    },
  );
  await assert.rejects(
    () =>
      client.actOnGroup("group-1", [
        {
          type: "devices.capabilities.on_off",
          state: { instance: "on", value: false },
        },
      ]),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : "";
      assert.match(message, /HTTP 404/);
      assert.doesNotMatch(message, /super-secret-token/);
      return true;
    },
  );
  await client.runScenario("scene-1");
});

test("401 не повторяет токен", async () => {
  const client = createAliceClient({
    token: TOKEN,
    fetchImpl: async () => Response.json({ message: TOKEN }, { status: 401 }),
  });
  await assert.rejects(client.getHome(), (error: unknown) => {
    const message = error instanceof Error ? error.message : "";
    assert.match(message, /iot:view/);
    assert.doesNotMatch(message, /super-secret-token/);
    return true;
  });
});
