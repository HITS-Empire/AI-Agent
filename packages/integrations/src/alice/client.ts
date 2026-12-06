import type {
  AliceAction,
  AliceActionReport,
  AliceCapability,
  AliceDevice,
  AliceGroup,
  AliceHome,
  AliceScenario,
  AliceValue,
} from "./types";

const DEFAULT_BASE = "https://api.iot.yandex.net";

export interface AliceClient {
  getHome(): Promise<AliceHome>;
  actOnDevices(
    devices: Array<{ id: string; actions: AliceAction[] }>,
  ): Promise<AliceActionReport[]>;
  actOnGroup(
    groupId: string,
    actions: AliceAction[],
  ): Promise<AliceActionReport[]>;
  runScenario(scenarioId: string): Promise<void>;
}

export interface AliceClientOptions {
  token: string;
  /** По умолчанию https://api.iot.yandex.net */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Клиент пользовательского API Яндекс Умного дома (Алиса).
 * Токен — OAuth с правами iot:view и iot:control, только в заголовке Authorization.
 * Редиректы не следуем: токен не должен уехать на другой хост.
 */
export function createAliceClient(options: AliceClientOptions): AliceClient {
  const token = options.token.trim();
  if (!token) throw new Error("Алиса: пустой токен");
  const base = (options.baseUrl ?? DEFAULT_BASE).replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      redirect: "manual",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status >= 300 && response.status < 400) {
      fail(`Алиса: неожиданный редирект HTTP ${response.status}`);
    }
    const payload = await readBody(response);
    if (response.status === 401 || response.status === 403) {
      fail("Алиса: токен не принят. Нужны права iot:view и iot:control.");
    }
    if (!response.ok) {
      fail(`Алиса: HTTP ${response.status}${messageOf(payload)}`);
    }
    const status = text(record(payload).status);
    if (status === "error") {
      fail(`Алиса: ${text(record(payload).message) || "ошибка"}`);
    }
    if (status !== "ok") fail("Алиса: API не подтвердил запрос.");
    return payload;
  }

  function fail(message: string): never {
    throw new Error(message.split(token).join("[token]"));
  }

  return {
    async getHome() {
      return parseHome(await request("GET", "/v1.0/user/info"));
    },
    async actOnDevices(devices) {
      const payload = await request("POST", "/v1.0/devices/actions", {
        devices,
      });
      const reports = reportsOf(payload);
      const problem = actionProblem(reports);
      if (problem) fail(problem);
      return reports;
    },
    async actOnGroup(groupId, actions) {
      const payload = await request(
        "POST",
        `/v1.0/groups/${encodeURIComponent(groupId)}/actions`,
        { actions },
      );
      const reports = reportsOf(payload);
      const problem = actionProblem(reports);
      if (problem) fail(problem);
      return reports;
    },
    async runScenario(scenarioId) {
      await request(
        "POST",
        `/v1.0/scenarios/${encodeURIComponent(scenarioId)}/actions`,
        {},
      );
    },
  };
}

export function parseHome(payload: unknown): AliceHome {
  const root = record(payload);
  const rooms = arrayOf(root.rooms)
    .map(parseRoom)
    .filter((room) => room.id);
  const roomName = new Map(rooms.map((room) => [room.id, room.name]));
  return {
    rooms,
    groups: arrayOf(root.groups)
      .map(parseGroup)
      .filter((group) => group.id),
    devices: arrayOf(root.devices)
      .map((item) => parseDevice(item, roomName))
      .filter((device) => device.id),
    scenarios: arrayOf(root.scenarios)
      .map(parseScenario)
      .filter((scenario) => scenario.id),
    households: arrayOf(root.households)
      .map((item) => {
        const row = record(item);
        return { id: text(row.id), name: text(row.name) };
      })
      .filter((house) => house.id),
  };
}

function parseRoom(item: unknown): { id: string; name: string } {
  const row = record(item);
  return { id: text(row.id), name: text(row.name) || text(row.id) };
}

function parseDevice(
  item: unknown,
  roomName: Map<string, string>,
): AliceDevice {
  const row = record(item);
  const roomId = text(row.room);
  return {
    id: text(row.id),
    name: text(row.name) || text(row.id),
    aliases: stringList(row.aliases),
    type: text(row.type).replace(/^devices\.types\./, ""),
    room: roomId ? (roomName.get(roomId) ?? roomId) : undefined,
    groups: stringList(row.groups),
    capabilities: parseCapabilities(row.capabilities),
  };
}

function parseGroup(item: unknown): AliceGroup {
  const row = record(item);
  const type = text(row.type).replace(/^devices\.types\./, "");
  return {
    id: text(row.id),
    name: text(row.name) || text(row.id),
    aliases: stringList(row.aliases),
    ...(type ? { type } : {}),
    devices: stringList(row.devices),
    capabilities: parseCapabilities(row.capabilities),
  };
}

function parseScenario(item: unknown): AliceScenario {
  const row = record(item);
  return {
    id: text(row.id),
    name: text(row.name) || text(row.id),
    active: row.is_active !== false,
  };
}

function parseCapabilities(value: unknown): AliceCapability[] {
  return arrayOf(value).flatMap((item) => {
    const row = record(item);
    const type = text(row.type);
    if (!type) return [];
    const state = record(row.state);
    const parameters = record(row.parameters);
    const instance = text(state.instance) || text(parameters.instance);
    const capability: AliceCapability = { type };
    if (instance) capability.instance = instance;
    const parsed = parseValue(state.value);
    if (parsed !== undefined) capability.value = parsed;
    return [capability];
  });
}

function reportsOf(payload: unknown): AliceActionReport[] {
  const devices = arrayOf(record(payload).devices);
  const reports: AliceActionReport[] = [];
  for (const device of devices) {
    const row = record(device);
    const id = text(row.id);
    for (const capability of arrayOf(row.capabilities)) {
      const cap = record(capability);
      const state = record(cap.state);
      const result = record(state.action_result);
      const status = text(result.status);
      if (!status) continue;
      reports.push({
        id,
        type: text(cap.type),
        instance: text(state.instance),
        status,
        ...(text(result.error_code)
          ? { errorCode: text(result.error_code) }
          : {}),
        ...(text(result.error_message)
          ? { errorMessage: text(result.error_message) }
          : {}),
      });
    }
  }
  return reports;
}

function actionProblem(reports: AliceActionReport[]): string | undefined {
  const failed = reports.filter((report) => report.status !== "DONE");
  if (failed.length === 0) return undefined;
  const detail = failed
    .map((report) =>
      [report.instance || report.type, report.errorCode, report.errorMessage]
        .filter(Boolean)
        .join(": "),
    )
    .join("; ");
  return `Алиса: команда не выполнена (${detail || "ERROR"})`;
}

async function readBody(response: Response): Promise<unknown> {
  const textBody = await response.text();
  if (!textBody) return {};
  try {
    return JSON.parse(textBody) as unknown;
  } catch {
    return { message: textBody.slice(0, 200) };
  }
}

function messageOf(payload: unknown): string {
  const message = text(record(payload).message);
  return message ? `: ${message.slice(0, 200)}` : "";
}

function parseValue(value: unknown): AliceValue | undefined {
  if (typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string" && value) return value;
  return undefined;
}

function stringList(value: unknown): string[] {
  return arrayOf(value).map(text).filter(Boolean);
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function aliceClientFromEnv(): AliceClient | undefined {
  const token = process.env.YANDEX_IOT_TOKEN?.trim();
  if (!token) return undefined;
  const baseUrl = process.env.YANDEX_IOT_BASE_URL?.trim();
  return createAliceClient(baseUrl ? { token, baseUrl } : { token });
}
