/** К одной Станции, явно выбранной владельцем в Home Assistant. */
export function stationFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const url = env.HOME_ASSISTANT_URL?.trim();
  const token = env.HOME_ASSISTANT_TOKEN?.trim();
  const entity = env.YANDEX_STATION_ENTITY_ID?.trim() ?? "";
  if (!url || !token || !entity) {
    throw new Error(
      "Для связи со Станцией укажи HOME_ASSISTANT_URL, HOME_ASSISTANT_TOKEN и YANDEX_STATION_ENTITY_ID в .env.",
    );
  }
  const base = new URL(url);
  if (
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error(
      "HOME_ASSISTANT_URL должен содержать HTTP(S)-адрес сервера.",
    );
  if (!/^media_player\.[a-z0-9_]+$/.test(entity))
    throw new Error(
      "YANDEX_STATION_ENTITY_ID должен иметь вид media_player.имя_колонки.",
    );

  async function request(path: string, body?: Record<string, string>) {
    const response = await fetch(base.href.replace(/\/$/, "") + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      const hint =
        response.status === 401 || response.status === 403
          ? " Проверь токен и права Home Assistant."
          : response.status === 404
            ? " Проверь адрес Home Assistant и entity_id Станции."
            : "";
      throw new Error(`Home Assistant: HTTP ${response.status}.${hint}`);
    }
    return response.json();
  }

  async function state() {
    const data = await request("/api/states/" + entity);
    if (
      !data ||
      typeof data !== "object" ||
      !("entity_id" in data) ||
      data.entity_id !== entity ||
      !("state" in data) ||
      typeof data.state !== "string"
    )
      throw new Error("Home Assistant не вернул состояние указанной Станции.");
    return { entity_id: entity, state: data.state };
  }

  async function send(type: "text" | "command", text: string) {
    if (typeof text !== "string" || !text.trim())
      throw new Error("Введи фразу для Станции.");
    const station = await state();
    if (station.state === "unavailable")
      throw new Error("Станция недоступна в Home Assistant.");
    const result = await request("/api/services/media_player/play_media", {
      entity_id: entity,
      media_content_type: type,
      media_content_id: text,
    });
    if (!Array.isArray(result))
      throw new Error("Неожиданный ответ сервиса media_player Home Assistant.");
    return { accepted: true, entity_id: entity };
  }

  return {
    state,
    say: (text: string) => send("text", text),
    command: (text: string) => send("command", text),
  };
}
