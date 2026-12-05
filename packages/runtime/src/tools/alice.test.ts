import { test } from "node:test";
import assert from "node:assert/strict";
import type { ToolContext } from "@assistant/core";
import type {
  AliceAction,
  AliceClient,
  AliceHome,
} from "@assistant/integrations";
import { aliceTools } from "./alice";

const ctx: ToolContext = {
  sessionId: "owner:main",
  taskId: "t",
  workspaceRoot: "/tmp",
  requestApproval: async () => true,
};

const home: AliceHome = {
  rooms: [{ id: "room-1", name: "Кухня" }],
  households: [{ id: "house-1", name: "Дом" }],
  devices: [
    {
      id: "lamp-1",
      name: "Лампочка",
      aliases: [],
      type: "light",
      room: "Кухня",
      groups: ["group-1"],
      capabilities: [
        { type: "devices.capabilities.on_off", instance: "on", value: true },
        {
          type: "devices.capabilities.range",
          instance: "brightness",
          value: 40,
        },
      ],
    },
    {
      id: "lamp-2",
      name: "Лампочка",
      aliases: ["Бра"],
      type: "light",
      room: "Спальня",
      groups: [],
      capabilities: [
        { type: "devices.capabilities.on_off", instance: "on", value: false },
      ],
    },
  ],
  groups: [
    {
      id: "group-1",
      name: "Люстра",
      aliases: ["Верхний свет"],
      type: "light",
      devices: ["lamp-1"],
      capabilities: [
        { type: "devices.capabilities.on_off", instance: "on", value: true },
      ],
    },
  ],
  scenarios: [{ id: "scene-1", name: "Я ушёл", active: true }],
};

function fakeClient(): AliceClient & { actions: AliceAction[] } {
  const actions: AliceAction[] = [];
  return {
    actions,
    async getHome() {
      return home;
    },
    async actOnDevices(devices) {
      actions.push(...devices.flatMap((device) => device.actions));
      return devices.flatMap((device) =>
        device.actions.map((action) => ({
          id: device.id,
          type: action.type,
          instance: action.state.instance,
          status: "DONE",
        })),
      );
    },
    async actOnGroup(_id, groupActions) {
      actions.push(...groupActions);
      return [];
    },
    async runScenario() {},
  };
}

test("alice_devices показывает комнату и состояние", async () => {
  const [list] = aliceTools(fakeClient());
  const parsed = JSON.parse(await list!.execute({}, ctx)) as {
    devices: Array<{ name: string; room?: string; state: unknown[] }>;
  };
  assert.equal(parsed.devices[0]?.room, "Кухня");
  assert.equal(parsed.devices[0]?.state.length, 2);
});

test("alice_command: имя, псевдоним группы, сценарий и неоднозначность", async () => {
  const client = fakeClient();
  const command = aliceTools(client)[1]!;
  assert.equal(command.dangerous, true);
  const off = JSON.parse(
    await command.execute({ target: "Бра", command: "off" }, ctx),
  ) as { target: { id: string }; action: { value: boolean } };
  assert.equal(off.target.id, "lamp-2");
  assert.equal(off.action.value, false);

  const group = JSON.parse(
    await command.execute({ target: "верхний свет", command: "on" }, ctx),
  ) as { target: { kind: string; id: string } };
  assert.equal(group.target.kind, "group");
  assert.equal(group.target.id, "group-1");

  const brightness = JSON.parse(
    await command.execute(
      {
        target: "lamp-1",
        command: "set",
        instance: "brightness",
        value: 15,
      },
      ctx,
    ),
  ) as { action: { value: number } };
  assert.equal(brightness.action.value, 15);

  const scenario = JSON.parse(
    await command.execute({ target: "Я ушёл", command: "run" }, ctx),
  ) as { command: string };
  assert.equal(scenario.command, "run");

  const ambiguous = JSON.parse(
    await command.execute({ target: "Лампочка", command: "off" }, ctx),
  ) as { ambiguous: boolean; matches: unknown[] };
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.matches.length, 2);
  assert.equal(client.actions.length, 3);
});

test("нет умения и нет токена — команда не уходит", async () => {
  const client = fakeClient();
  const command = aliceTools(client)[1]!;
  await assert.rejects(
    command.execute(
      { target: "Бра", command: "set", instance: "brightness", value: 10 },
      ctx,
    ),
    /умения/,
  );
  assert.equal(client.actions.length, 0);
  await assert.rejects(
    aliceTools(undefined)[0]!.execute({}, ctx),
    /YANDEX_IOT_TOKEN/,
  );
});
