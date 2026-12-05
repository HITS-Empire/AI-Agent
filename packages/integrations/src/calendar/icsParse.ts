import ICAL from "ical.js";

const OWNER_TIMEZONE = "Asia/Tomsk";
const MAX_RECURRENCES = 100_000;

export interface ParsedEvent {
  uid: string;
  title: string;
  start: Date;
  end: Date;
  location?: string;
  description?: string;
  recurrenceId?: string;
}

interface CalendarRange {
  from: Date;
  to: Date;
}

/** Собирает события и раскрывает их повторы в заданном интервале */
export function parseIcs(text: string, range?: CalendarRange): ParsedEvent[] {
  const groups = new Map<string, ICAL.Event[]>();
  const zones = new Map<string, ICAL.Timezone>();
  for (const component of eventComponents(text)) {
    resolveDateZones(component, zones);
    const event = new ICAL.Event(component, { exceptions: [] });
    if (!event.startDate && !event.recurrenceId) continue;
    const uid =
      event.uid ||
      `${toDate(event.startDate ?? event.recurrenceId).toISOString()}-${groups.size}`;
    const group = groups.get(uid);
    if (group) group.push(event);
    else groups.set(uid, [event]);
  }
  let remaining = MAX_RECURRENCES;
  const countRecurrence = () => {
    if (--remaining < 0)
      throw new Error("iCal: слишком много повторов для расчёта диапазона");
  };
  return [...groups]
    .flatMap(([uid, group]) => expandEvents(uid, group, range, countRecurrence))
    .sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** Сверяет UID напрямую в VEVENT, включая отменённые события */
export function hasIcsEventUid(text: string, uid: string): boolean {
  return eventComponents(text).some(
    (component) => component.getFirstPropertyValue("uid") === uid,
  );
}

/** Читает компоненты событий из отдельных VEVENT и календарей */
function eventComponents(text: string): ICAL.Component[] {
  const parsed = ICAL.parse(text.trim());
  const roots: unknown[][] = typeof parsed[0] === "string" ? [parsed] : parsed;
  return roots.flatMap((root) => {
    const calendar = new ICAL.Component(root);
    return calendar.name === "vevent"
      ? [calendar]
      : calendar.getAllSubcomponents("vevent");
  });
}

/** Сохраняет отдельный ID вхождения, чтобы его нельзя было принять за ID всей серии */
export function icsEventId(event: ParsedEvent): string {
  return event.recurrenceId
    ? `recurrence:${encodeURIComponent(event.uid)}:${event.recurrenceId}`
    : event.uid;
}

function expandEvents(
  uid: string,
  group: ICAL.Event[],
  range: CalendarRange | undefined,
  countRecurrence: () => void,
): ParsedEvent[] {
  const master = group.find((event) => !event.isRecurrenceException());
  if (master && isCancelled(master)) return [];
  const overrides = new Map<string, ICAL.Event>();
  for (const event of group) {
    if (event.recurrenceId) overrides.set(dateKey(event.recurrenceId), event);
  }
  const events = new Map<string, ParsedEvent>();
  const add = (
    event: ICAL.Event,
    start: ICAL.Time,
    end: ICAL.Time,
    recurrenceId?: string,
  ) => {
    if (isCancelled(event)) return;
    const result = eventData(uid, event, start, end, recurrenceId, master);
    if (!range || overlaps(result, range.from, range.to)) {
      events.set(recurrenceId ?? "", result);
    }
  };
  if (
    !range ||
    (master &&
      !master.isRecurring() &&
      !master.component.hasProperty("exdate") &&
      overrides.size === 0)
  ) {
    if (master) add(master, master.startDate, master.endDate);
    return [...events.values()];
  }

  const excluded = new Set(
    dateValues(master, "exdate").map((date) => dateKey(date)),
  );
  let lookAhead = 0;
  for (const [id, override] of overrides) {
    if (excluded.has(id)) continue;
    if (override.startDate && !isCancelled(override)) {
      add(override, override.startDate, override.endDate, id);
    }
    if (master && override.modifiesFuture()) {
      if (!override.startDate)
        override.startDate = override.recurrenceId.clone();
      master.relateException(override);
      const shift = override.recurrenceId
        .subtractDate(override.startDate)
        .toSeconds();
      lookAhead = Math.max(lookAhead, shift * 1000);
    }
  }
  if (!master) return [...events.values()];
  const addOccurrence = (start: ICAL.Time, end?: ICAL.Time) => {
    const id = dateKey(start);
    if (excluded.has(id) || overrides.has(id) || events.has(id)) return;
    const occurrence = master.getOccurrenceDetails(start);
    const occurrenceEnd =
      occurrence.item === master && end ? end : occurrence.endDate;
    add(occurrence.item, occurrence.startDate, occurrenceEnd, id);
  };

  for (const date of dateValues(master, "rdate")) {
    countRecurrence();
    if (date instanceof ICAL.Period) addOccurrence(date.start, date.getEnd());
    else addOccurrence(date);
  }
  addOccurrence(master.startDate);
  const stop = range.to.getTime() + lookAhead;
  for (const property of master.component.getAllProperties("rrule")) {
    const rule = property.getFirstValue();
    if (!(rule instanceof ICAL.Recur)) continue;
    if (rule.until?.zone === ICAL.Timezone.localTimezone) {
      rule.until.zone = master.startDate.zone;
    }
    const iterator = rule.iterator(master.startDate);
    for (
      let date = iterator.next();
      date && date.toUnixTime() * 1000 < stop;
      date = iterator.next()
    ) {
      countRecurrence();
      addOccurrence(date);
    }
  }
  return [...events.values()];
}

function dateValues(event: ICAL.Event | undefined, name: "exdate"): ICAL.Time[];
function dateValues(
  event: ICAL.Event | undefined,
  name: "rdate",
): Array<ICAL.Time | ICAL.Period>;
function dateValues(event: ICAL.Event | undefined, name: string) {
  return (event?.component.getAllProperties(name) ?? []).flatMap((prop) =>
    prop
      .getValues()
      .filter(
        (value) => value instanceof ICAL.Time || value instanceof ICAL.Period,
      ),
  );
}

function eventData(
  uid: string,
  event: ICAL.Event,
  starts: ICAL.Time,
  ends: ICAL.Time,
  recurrenceId?: string,
  master?: ICAL.Event,
): ParsedEvent {
  const start = toDate(starts);
  let end = toDate(ends);
  if (
    end.getTime() === start.getTime() &&
    !event.component.hasProperty("dtend") &&
    !event.component.hasProperty("duration")
  ) {
    end = new Date(start.getTime() + 60 * 60 * 1000);
  }
  return {
    uid,
    title: event.summary?.trim() || master?.summary?.trim() || "Событие",
    start,
    end,
    location: event.location?.trim() || master?.location?.trim() || undefined,
    description:
      event.description?.trim() || master?.description?.trim() || undefined,
    recurrenceId,
  };
}

function isCancelled(event: ICAL.Event): boolean {
  return event.component.getFirstPropertyValue("status") === "CANCELLED";
}

function toDate(value: ICAL.Time): Date {
  return new Date(value.toUnixTime() * 1000);
}

function dateKey(value: ICAL.Time): string {
  return value.isDate ? value.toString() : toDate(value).toISOString();
}

/** Сохраняет VTIMEZONE из фида, для отсутствующих IANA-зон берёт правила из Intl */
function resolveDateZones(
  component: ICAL.Component,
  zones: Map<string, ICAL.Timezone>,
): void {
  const assignZone = (value: ICAL.Time, tzid: string) => {
    if (value.zone !== ICAL.Timezone.localTimezone) return;
    let zone = zones.get(tzid);
    if (!zone) {
      zone = new ICAL.Timezone({ tzid });
      const offsets = new Intl.DateTimeFormat("en", {
        timeZone: tzid,
        timeZoneName: "longOffset",
      });
      const offsetAt = (time: number) => {
        const label = offsets
          .formatToParts(time)
          .find((part) => part.type === "timeZoneName")?.value;
        const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
          label ?? "",
        );
        return match
          ? (match[1] === "-" ? -1 : 1) *
              (Number(match[2]) * 3600 +
                Number(match[3]) * 60 +
                Number(match[4] ?? 0))
          : 0;
      };
      zone.utcOffset = (time) => {
        const wall = Date.UTC(
          time.year,
          time.month - 1,
          time.day,
          time.hour,
          time.minute,
          time.second,
        );
        const before = offsetAt(wall - 86_400_000);
        const current = offsetAt(wall - before * 1000);
        // При повторе или пропуске локального часа берём смещение до перевода часов
        return offsetAt(wall - current * 1000) === current ? current : before;
      };
      zones.set(tzid, zone);
    }
    value.zone = zone;
  };
  for (const name of ["dtstart", "dtend", "recurrence-id", "rdate", "exdate"]) {
    for (const prop of component.getAllProperties(name)) {
      const tzid = String(prop.getParameter("tzid") || OWNER_TIMEZONE);
      for (const value of prop.getValues()) {
        if (value instanceof ICAL.Time) assignZone(value, tzid);
        if (value instanceof ICAL.Period) {
          assignZone(value.start, tzid);
          if (value.end) assignZone(value.end, tzid);
        }
      }
    }
  }
}

export function overlaps(event: ParsedEvent, from: Date, to: Date): boolean {
  return event.start < to && event.end > from;
}

export function formatEventIcs(event: {
  uid: string;
  title: string;
  start: string;
  end: string;
  location?: string;
  description?: string;
}): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//assistant//calendar//RU",
    "BEGIN:VTIMEZONE",
    "TZID:Asia/Tomsk",
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    "TZOFFSETFROM:+0700",
    "TZOFFSETTO:+0700",
    "TZNAME:KRAT",
    "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VEVENT",
    `UID:${escapeText(event.uid)}`,
    `DTSTAMP:${stamp(new Date())}`,
    `DTSTART;TZID=Asia/Tomsk:${tomskStamp(event.start)}`,
    `DTEND;TZID=Asia/Tomsk:${tomskStamp(event.end)}`,
    `SUMMARY:${escapeText(event.title)}`,
  ];
  if (event.location) lines.push(`LOCATION:${escapeText(event.location)}`);
  if (event.description)
    lines.push(`DESCRIPTION:${escapeText(event.description)}`);
  lines.push("END:VEVENT", "END:VCALENDAR");
  return lines.join("\r\n") + "\r\n";
}

function tomskStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime()))
    throw new Error("Некорректная дата события");
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: OWNER_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "00";
  let hour = pick("hour");
  if (hour === "24") hour = "00";
  return `${pick("year")}${pick("month")}${pick("day")}T${hour}${pick("minute")}${pick("second")}`;
}

function stamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}
