import { test } from "node:test";
import assert from "node:assert/strict";
import { formatEventIcs, overlaps, parseIcs } from "./icsParse";
import {
  createCalDavCalendar,
  extractCalendarData,
  extractHrefs,
} from "./caldav";
import { IcsSource } from "./ics";

const SAMPLE = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT",
  "UID:lesson-1",
  "DTSTART;TZID=Asia/Tomsk:20261127T150000",
  "DTEND;TZID=Asia/Tomsk:20261127T160000",
  "SUMMARY:Встреча\\, важная",
  "LOCATION:ауд. 1",
  "DESCRIPTION:перенос строки",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

test("ICS: Томск, экранирование и попадание в диапазон", () => {
  const [event] = parseIcs(SAMPLE);
  assert.ok(event);
  assert.equal(event.title, "Встреча, важная");
  assert.equal(event.location, "ауд. 1");
  assert.equal(event.start.toISOString(), "2026-11-27T08:00:00.000Z");
  assert.equal(
    overlaps(
      event,
      new Date("2026-11-27T07:00:00.000Z"),
      new Date("2026-11-27T09:00:00.000Z"),
    ),
    true,
  );
  assert.equal(
    overlaps(
      event,
      new Date("2026-11-27T10:00:00.000Z"),
      new Date("2026-11-27T11:00:00.000Z"),
    ),
    false,
  );
  const written = formatEventIcs({
    uid: event.uid,
    title: event.title,
    start: event.start.toISOString(),
    end: event.end.toISOString(),
  });
  const [again] = parseIcs(written);
  assert.equal(again?.start.toISOString(), event.start.toISOString());
});

test("ICS: UTC и свёрнутая строка", () => {
  const text =
    "BEGIN:VEVENT\r\nUID:a\r\nSUMMARY:длин\r\n ное\r\nDTSTART:20261126T000000Z\r\nEND:VEVENT";
  const [event] = parseIcs(text);
  assert.equal(event?.title, "длинное");
  assert.equal(event?.start.toISOString(), "2026-11-26T00:00:00.000Z");
});

test("extractCalendarData достаёт экранированный ICS", () => {
  const xml =
    "<D:multistatus><C:calendar-data>BEGIN:VCALENDAR&#10;BEGIN:VEVENT&#10;UID:z&#10;SUMMARY:A&amp;B&#10;DTSTART:20261126T000000Z&#10;END:VEVENT&#10;END:VCALENDAR</C:calendar-data></D:multistatus>";
  const [ics] = extractCalendarData(xml);
  assert.equal(parseIcs(ics ?? "")[0]?.title, "A&B");
});

test("IcsSource фильтрует фид по диапазону", async () => {
  const source = new IcsSource(
    "https://calendar.example/feed.ics",
    async () => new Response(SAMPLE, { status: 200 }),
    async () => ["93.184.216.34"],
  );
  const inside = await source.getEvents(
    new Date("2026-11-27T00:00:00.000Z"),
    new Date("2026-11-28T00:00:00.000Z"),
  );
  assert.equal(inside.length, 1);
  assert.equal(inside[0]?.source, "iCal");
  const outside = await source.getEvents(
    new Date("2026-11-28T00:00:00.000Z"),
    new Date("2026-11-29T00:00:00.000Z"),
  );
  assert.equal(outside.length, 0);
});

test("iCal раскрывает серию и учитывает исключения, перенос и дополнительную дату с длительностью", async () => {
  const series = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:daily",
    "DTSTART:20261129T120000Z",
    "DTEND:20261129T130000Z",
    "SUMMARY:Встреча",
    "RRULE:FREQ=DAILY;COUNT=4",
    "EXDATE:20261130T120000Z",
    "RDATE;VALUE=PERIOD:20261202T120000Z/PT2H,20261204T120000Z/PT3H",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:daily",
    "RECURRENCE-ID:20261201T120000Z",
    "DTSTART:20261203T110000Z",
    "DTEND:20261203T120000Z",
    "SUMMARY:Перенесено",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const source = new IcsSource(
    "https://calendar.example/feed.ics",
    async () => new Response(series),
    async () => ["93.184.216.34"],
  );
  const events = await source.getEvents(
    new Date("2026-11-30T00:00:00Z"),
    new Date("2026-12-05T00:00:00Z"),
  );
  assert.deepEqual(
    events.map(({ title, start, end }) => [title, start, end]),
    [
      ["Встреча", "2026-12-02T12:00:00.000Z", "2026-12-02T14:00:00.000Z"],
      ["Перенесено", "2026-12-03T11:00:00.000Z", "2026-12-03T12:00:00.000Z"],
      ["Встреча", "2026-12-04T12:00:00.000Z", "2026-12-04T15:00:00.000Z"],
    ],
  );
  assert.equal(new Set(events.map(({ id }) => id)).size, 3);
  const moved = await source.getEvents(
    new Date("2026-12-03T00:00:00Z"),
    new Date("2026-12-04T00:00:00Z"),
  );
  assert.equal(moved[0]?.id, events[1]?.id);
});

test("iCal: еженедельные повторы сохраняют местное время при переводе часов", () => {
  const ics = [
    "BEGIN:VEVENT",
    "UID:weekly",
    "DTSTART;TZID=Europe/Berlin:20260322T090000",
    "DURATION:PT30M",
    "RRULE:FREQ=WEEKLY;UNTIL=20260329T070000Z",
    "END:VEVENT",
  ].join("\r\n");
  const events = parseIcs(ics, {
    from: new Date("2026-03-22T00:00:00Z"),
    to: new Date("2026-04-06T00:00:00Z"),
  });
  assert.deepEqual(
    events.map(({ start, end }) => [start.toISOString(), end.toISOString()]),
    [
      ["2026-03-22T08:00:00.000Z", "2026-03-22T08:30:00.000Z"],
      ["2026-03-29T07:00:00.000Z", "2026-03-29T07:30:00.000Z"],
    ],
  );
});

test("iCal: RDATE дополняет исходную дату даже без RRULE, отмена исключает повтор", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:days",
    "DTSTART;VALUE=DATE:20261127",
    "RDATE;VALUE=DATE:20261128,20261129",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:days",
    "RECURRENCE-ID;VALUE=DATE:20261128",
    "STATUS:CANCELLED",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const events = parseIcs(ics, {
    from: new Date("2026-11-27T00:00:00Z"),
    to: new Date("2026-12-01T00:00:00Z"),
  });
  assert.deepEqual(
    events.map(({ start, end }) => [start.toISOString(), end.toISOString()]),
    [
      ["2026-11-26T17:00:00.000Z", "2026-11-27T17:00:00.000Z"],
      ["2026-11-28T17:00:00.000Z", "2026-11-29T17:00:00.000Z"],
    ],
  );
});

test("iCal: перенос всей оставшейся серии попадает в узкий диапазон", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:shift",
    "DTSTART:20261129T120000Z",
    "RRULE:FREQ=DAILY;COUNT=4",
    "DURATION:PT1H",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:shift",
    "RECURRENCE-ID;RANGE=THISANDFUTURE:20261130T120000Z",
    "DTSTART:20261130T100000Z",
    "DURATION:PT30M",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const events = parseIcs(ics, {
    from: new Date("2026-12-01T09:00:00Z"),
    to: new Date("2026-12-01T11:00:00Z"),
  });
  assert.deepEqual(
    events.map(({ start, end }) => [start.toISOString(), end.toISOString()]),
    [["2026-12-01T10:00:00.000Z", "2026-12-01T10:30:00.000Z"]],
  );
});

test("CalDAV: если PROPFIND без тела, событие читается GET-ом", async () => {
  const ics = formatEventIcs({
    uid: "uid-1",
    title: "Встреча",
    start: "2026-11-27T08:00:00.000Z",
    end: "2026-11-27T09:00:00.000Z",
  });
  const xml =
    "<multistatus><response><href>/owner/personal/</href></response><response><href>/owner/personal/uid-1.ics</href><propstat><prop><calendar-data /></prop><status>HTTP/1.1 404 Not Found</status></propstat></response></multistatus>";
  assert.deepEqual(extractHrefs(xml), ["/owner/personal/uid-1.ics"]);
  const calendar = createCalDavCalendar({
    url: "https://cal.example/owner/personal/",
    username: "owner",
    password: "secret",
    fetchImpl: async (input, init) => {
      const method = init?.method ?? "GET";
      const href = String(input);
      if (method === "PROPFIND" && href.endsWith("/")) {
        return new Response(xml, { status: 207 });
      }
      if (method === "GET" && href.endsWith("uid-1.ics")) {
        return new Response(ics, { status: 200 });
      }
      return new Response("", { status: 500 });
    },
  });
  const events = await calendar.listEvents(
    new Date("2026-11-27T00:00:00.000Z"),
    new Date("2026-11-28T00:00:00.000Z"),
  );
  assert.equal(events.length, 1);
  assert.equal(events[0]?.title, "Встреча");
});

test("CalDAV: событие удаляется только с ETag из поиска по UID", async () => {
  const collection = "https://cal.example/owner/personal/";
  const href = "/owner/personal/imported.ics";
  const uid = "imported-uid";
  const etag = '"first-version"';
  const ics = formatEventIcs({
    uid,
    title: "Встреча",
    start: "2026-11-27T08:00:00.000Z",
    end: "2026-11-27T09:00:00.000Z",
  });
  const calendar = createCalDavCalendar({
    url: collection,
    username: "owner",
    password: "fixture",
    fetchImpl: async (input, init) => {
      if (init?.method === "REPORT") {
        assert.equal(input, collection);
        return new Response(
          `<multistatus><response><href>${href}</href><propstat><prop><getetag>${etag}</getetag><calendar-data>${ics}</calendar-data></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
          { status: 207 },
        );
      }
      assert.equal(init?.method, "DELETE");
      assert.equal(input, new URL(href, collection).href);
      assert.equal(new Headers(init?.headers).get("if-match"), etag);
      return new Response(null, { status: 412 });
    },
  });

  await assert.rejects(
    calendar.deleteEvent(uid),
    /Событие изменилось перед удалением/,
  );
});

test("IcsSource не открывает частный адрес", async () => {
  const source = new IcsSource(
    "http://127.0.0.1/feed.ics",
    async () => new Response("BEGIN:VCALENDAR", { status: 200 }),
  );
  await assert.rejects(
    () => source.getEvents(new Date(), new Date(Date.now() + 1000)),
    /закрыт/,
  );
});
