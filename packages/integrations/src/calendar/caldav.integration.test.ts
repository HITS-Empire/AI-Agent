import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createCalDavCalendar } from "./caldav";
import { formatEventIcs } from "./icsParse";

const url = process.env.TEST_CALDAV_URL ?? process.env.CALDAV_URL;
const username =
  process.env.TEST_CALDAV_USERNAME ?? process.env.CALDAV_USERNAME ?? "owner";
const password =
  process.env.TEST_CALDAV_PASSWORD ?? process.env.CALDAV_PASSWORD;

test("Radicale: создать, прочитать и удалить событие", async (t) => {
  if (!url || !password) {
    t.skip("нет CALDAV_URL/CALDAV_PASSWORD");
    return;
  }
  try {
    // У Radicale неудачный вход ждёт auth.delay (1 с). Короткий таймаут принимал живой сервер за молчание.
    const probe = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (probe.status >= 500) {
      t.skip(`Radicale HTTP ${probe.status}`);
      return;
    }
  } catch {
    t.skip("Radicale не отвечает");
    return;
  }

  const calendar = createCalDavCalendar({ url, username, password });
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 60 * 60 * 1000);
  const created = await calendar.createEvent({
    title: "тест-ассистента",
    start: start.toISOString(),
    end: end.toISOString(),
  });
  try {
    const listed = await calendar.listEvents(
      new Date(start.getTime() - 60_000),
      new Date(end.getTime() + 60_000),
    );
    assert.equal(
      listed.some(
        (event) => event.id === created.id && event.title === "тест-ассистента",
      ),
      true,
    );
  } finally {
    await calendar.deleteEvent(created.id);
  }

  await t.test("удаляет импортированное событие по точному UID", async () => {
    const suffix = randomUUID();
    const uid = `imported-&-${suffix}@calendar.example`;
    const otherUid = `${uid}-other`;
    const collection = url.endsWith("/") ? url : `${url}/`;
    const imported = new URL(`event-${suffix}-%D1%8F.ics`, collection);
    const other = new URL(`${encodeURIComponent(uid)}.ics`, collection);
    const auth = Buffer.from(`${username}:${password}`).toString("base64");
    const headers = { authorization: `Basic ${auth}` };
    const uploaded: URL[] = [];

    try {
      for (const [resource, eventUid] of [
        [imported, uid],
        [other, otherUid],
      ] as const) {
        const put = await fetch(resource, {
          method: "PUT",
          headers: {
            ...headers,
            "content-type": "text/calendar; charset=utf-8",
            "if-none-match": "*",
          },
          body: formatEventIcs({
            uid: eventUid,
            title: "Импортированная встреча",
            start: start.toISOString(),
            end: end.toISOString(),
          }),
        });
        assert.equal(put.status, 201);
        uploaded.push(resource);
      }

      const ids = (await calendar.listEvents(start, end)).map(({ id }) => id);
      assert.ok(ids.includes(uid));
      assert.ok(ids.includes(otherUid));
      const freshCalendar = createCalDavCalendar({ url, username, password });
      await freshCalendar.deleteEvent(uid);
      assert.equal((await fetch(other, { headers })).status, 200);
      assert.equal((await fetch(imported, { headers })).status, 404);
      await assert.rejects(
        freshCalendar.deleteEvent(uid),
        /Событие не найдено/,
      );
    } finally {
      await Promise.all(
        uploaded.map((resource) =>
          fetch(resource, { method: "DELETE", headers }),
        ),
      );
    }
  });
});
