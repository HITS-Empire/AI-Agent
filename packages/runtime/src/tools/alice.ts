import type { Tool } from "@assistant/core";
import type {
  AliceAction,
  AliceCapability,
  AliceClient,
  AliceHome,
  AliceValue,
} from "@assistant/integrations";

const NOT_CONNECTED =
  "Умный дом Алисы не подключён: в .env нет YANDEX_IOT_TOKEN (права iot:view и iot:control).";

type Command = "on" | "off" | "set" | "run";
type Kind = "device" | "group" | "scenario";
type CapabilityKind = "on_off" | "range" | "mode" | "toggle" | "color_setting";

type CommandArgs = {
  target: string;
  command: Command;
  kind?: Kind;
  capability?: CapabilityKind;
  instance?: string;
  value?: AliceValue;
};

const RANGE = new Set([
  "brightness",
  "temperature",
  "volume",
  "humidity",
  "open",
  "channel",
]);
const MODE = new Set([
  "thermostat",
  "fan_speed",
  "swing",
  "program",
  "work_speed",
  "tea_mode",
  "input_source",
  "cleanup_mode",
  "heat",
]);
const TOGGLE = new Set([
  "mute",
  "backlight",
  "pause",
  "oscillation",
  "ionization",
  "keep_warm",
  "controls_locked",
]);
const COLOR = new Set(["rgb", "temperature_k", "scene", "hsv"]);

/**
 * Инструменты Алисы. Команда меняет дом, поэтому она dangerous:
 * реестр спрашивает владельца до вызова API.
 */
export function aliceTools(client: AliceClient | undefined): Tool[] {
  const list: Tool<Record<string, never>> = {
    name: "alice_devices",
    description:
      "Устройства, группы, комнаты и сценарии умного дома Алисы и их текущее состояние. Только чтение.",
    parameters: { type: "object", properties: {} },
    async execute() {
      if (!client) throw new Error(NOT_CONNECTED);
      return JSON.stringify(presentHome(await client.getHome()));
    },
  };

  const command: Tool<CommandArgs> = {
    name: "alice_command",
    description:
      "Базовая команда умному дому Алисы. target — имя или id устройства, группы или сценария. " +
      "command: on, off, set (нужны instance и value) или run (сценарий). " +
      "Перед set посмотри умения в alice_devices. Несколько совпадений имени — команда не уходит, в ответе список id.",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "Имя, псевдоним или id" },
        command: { type: "string", enum: ["on", "off", "set", "run"] },
        kind: {
          type: "string",
          enum: ["device", "group", "scenario"],
          description:
            "Кого искать, если имя встречается и у устройства, и у группы",
        },
        capability: {
          type: "string",
          enum: ["on_off", "range", "mode", "toggle", "color_setting"],
        },
        instance: {
          type: "string",
          description:
            "on, brightness, temperature, thermostat, mute, temperature_k, …",
        },
        value: {
          description:
            "Для range и temperature_k — число, для mode и scene — строка, для toggle — true/false",
        },
      },
      required: ["target", "command"],
    },
    dangerous: true,
    async execute(args) {
      if (!client) throw new Error(NOT_CONNECTED);
      const target = required(args.target, "target");
      const commandName = parseCommand(args.command);
      const home = await client.getHome();
      const matches = findTargets(home, target, args.kind);
      if (matches.length === 0) {
        throw new Error(
          `Алиса: «${target}» не найдено. Сначала alice_devices.`,
        );
      }
      if (matches.length > 1) {
        return JSON.stringify({
          ambiguous: true,
          matches: matches.map((item) => ({
            kind: item.kind,
            id: item.id,
            name: item.name,
          })),
        });
      }
      const found = matches[0]!;
      if (commandName === "run") {
        if (found.kind !== "scenario") {
          throw new Error("Алиса: run запускает только сценарий");
        }
        await client.runScenario(found.id);
        return JSON.stringify({
          ok: true,
          target: { kind: found.kind, id: found.id, name: found.name },
          command: "run",
        });
      }
      if (found.kind === "scenario") {
        throw new Error("Алиса: сценарий запускается командой run");
      }
      const action = buildAction(commandName, args);
      assertCapability(found.capabilities, action);
      const reports =
        found.kind === "group"
          ? await client.actOnGroup(found.id, [action])
          : await client.actOnDevices([{ id: found.id, actions: [action] }]);
      return JSON.stringify({
        ok: true,
        target: { kind: found.kind, id: found.id, name: found.name },
        action: {
          type: action.type,
          instance: action.state.instance,
          value: action.state.value,
        },
        reports,
      });
    },
  };

  return [list, command];
}

interface NamedTarget {
  kind: Kind;
  id: string;
  name: string;
  capabilities: AliceCapability[];
}

function findTargets(
  home: AliceHome,
  query: string,
  kind: Kind | undefined,
): NamedTarget[] {
  const all = [
    ...home.devices.map((item) => ({ ...item, kind: "device" as const })),
    ...home.groups.map((item) => ({ ...item, kind: "group" as const })),
    ...home.scenarios.map((item) => ({
      kind: "scenario" as const,
      id: item.id,
      name: item.name,
      aliases: [] as string[],
      capabilities: [] as AliceCapability[],
    })),
  ].filter((item) => !kind || item.kind === kind);
  const byId = all.filter((item) => item.id === query);
  if (byId.length > 0) return byId;
  const needle = normalize(query);
  return all.filter((item) =>
    [item.name, ...item.aliases].some((name) => normalize(name) === needle),
  );
}

function buildAction(command: Command, args: CommandArgs): AliceAction {
  if (command === "on" || command === "off") {
    return {
      type: "devices.capabilities.on_off",
      state: { instance: "on", value: command === "on" },
    };
  }
  const instance = required(args.instance, "instance");
  const capability = args.capability ?? inferCapability(instance);
  return {
    type: `devices.capabilities.${capability}`,
    state: { instance, value: coerceValue(capability, args.value) },
  };
}

function inferCapability(instance: string): CapabilityKind {
  if (RANGE.has(instance)) return "range";
  if (MODE.has(instance)) return "mode";
  if (TOGGLE.has(instance)) return "toggle";
  if (COLOR.has(instance)) return "color_setting";
  throw new Error(
    `Алиса: для instance «${instance}» укажи capability: range, mode, toggle или color_setting`,
  );
}

function coerceValue(
  capability: CapabilityKind,
  value: AliceValue | undefined,
): AliceValue {
  if (value === undefined || value === "") {
    throw new Error("Алиса: для set нужно value");
  }
  if (capability === "range") {
    return finiteNumber(value);
  }
  if (capability === "color_setting") {
    if (typeof value === "number") return value;
    if (
      typeof value === "string" &&
      value.trim() !== "" &&
      Number.isFinite(Number(value))
    ) {
      return Number(value);
    }
    return String(value);
  }
  if (capability === "toggle" || capability === "on_off") {
    if (typeof value === "boolean") return value;
    const text = String(value).toLowerCase();
    if (text === "true" || text === "on" || text === "1") return true;
    if (text === "false" || text === "off" || text === "0") return false;
    throw new Error("Алиса: для toggle value — true или false");
  }
  return String(value);
}

function finiteNumber(value: AliceValue): number {
  const number = typeof value === "number" ? value : Number(value);
  if (typeof value === "boolean" || !Number.isFinite(number)) {
    throw new Error("Алиса: value должно быть числом");
  }
  return number;
}

function assertCapability(
  capabilities: AliceCapability[],
  action: AliceAction,
): void {
  const ok = capabilities.some(
    (item) =>
      item.type === action.type &&
      (!item.instance || item.instance === action.state.instance),
  );
  if (ok) return;
  const known = capabilities
    .map(
      (item) => item.instance || item.type.replace("devices.capabilities.", ""),
    )
    .join(", ");
  throw new Error(
    `Алиса: умения «${action.state.instance}» нет. Доступны: ${known || "нет"}`,
  );
}

function presentHome(home: AliceHome): unknown {
  const stateOf = (capabilities: AliceCapability[]) =>
    capabilities
      .filter((item) => item.instance && item.value !== undefined)
      .map((item) => ({
        capability: item.type.replace("devices.capabilities.", ""),
        instance: item.instance,
        value: item.value,
      }));
  return {
    households: home.households,
    rooms: home.rooms,
    devices: home.devices.map((device) => ({
      id: device.id,
      name: device.name,
      ...(device.aliases.length ? { aliases: device.aliases } : {}),
      type: device.type,
      ...(device.room ? { room: device.room } : {}),
      state: stateOf(device.capabilities),
    })),
    groups: home.groups.map((group) => ({
      id: group.id,
      name: group.name,
      ...(group.aliases.length ? { aliases: group.aliases } : {}),
      ...(group.type ? { type: group.type } : {}),
      state: stateOf(group.capabilities),
    })),
    scenarios: home.scenarios.map((scenario) => ({
      id: scenario.id,
      name: scenario.name,
      active: scenario.active,
    })),
  };
}

function parseCommand(value: string): Command {
  if (value === "on" || value === "off" || value === "set" || value === "run") {
    return value;
  }
  throw new Error("Алиса: command — on, off, set или run");
}

function required(value: string | undefined, name: string): string {
  const text = value?.trim() ?? "";
  if (!text) throw new Error(`Алиса: пустой ${name}`);
  return text;
}

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase("ru-RU").replace(/\s+/g, " ");
}

export function stationPhraseTool(
  name: "alice_say" | "alice_station_command",
  send: (text: string) => Promise<{ accepted: boolean; entity_id: string }>,
): Tool<{ text: string }> {
  return {
    name,
    description:
      name === "alice_station_command"
        ? "Передать Яндекс Станции просьбу для выполнения как голосовой команды, например включить музыку, пропустить трек или поставить таймер. Текст — сама команда владельца."
        : "Произнести заданный текст на выбранной Яндекс Станции через Home Assistant. Передай точную фразу владельца.",
    parameters: {
      type: "object",
      properties: { text: { type: "string", minLength: 1 } },
      required: ["text"],
    },
    dangerous: true,
    async execute({ text }) {
      if (typeof text !== "string" || !text.trim())
        throw new Error("Нужен текст для колонки.");
      return JSON.stringify(await send(text));
    },
  };
}
