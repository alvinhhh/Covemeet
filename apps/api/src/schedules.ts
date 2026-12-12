import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "./config.js";
import type { Meeting, Store } from "./store.js";
import { meetingAllowed } from "./meeting-limits.js";
import {
  digest,
  HttpError,
  keyedDigest,
  passwordHash,
  randomToken,
  safeEqual,
} from "./security.js";

const day = 86400000;
const label = z.string().trim().min(1).max(80);
const revision = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER - 1);
const publicId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const capability = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const fields = {
  title: label,
  hostName: label,
  mode: z.enum(["meeting", "webinar"]),
  startsAt: z.string().max(40),
  endsAt: z.string().max(40),
  timeZone: z.string().min(1).max(100),
};
export type Schedule = {
  id: string;
  title: string;
  hostName: string;
  mode: "meeting" | "webinar";
  passwordHash: string;
  startsAt: number;
  endsAt: number;
  timeZone: string;
  status: "scheduled" | "started" | "canceled";
  revision: number;
  createdAt: number;
  organizerHash: string;
  organizerGeneration: number;
  organizerExpiresAt: number;
  calendarUid: string;
  calendarSequence: number;
  calendarStamp: number;
  meetingCode?: string;
  start?: { requestId: string; revision: number; generation: number };
  hostEntry?: { requestId: string; revision: number; generation: number };
};
export type ScheduleChange<T> = { value: T; createMeeting?: Meeting };

// Match the submitted wall time to its explicit offset and named zone. This rejects
// gaps; a repeated fall-back time is unambiguous only after the caller picks an offset.
export function scheduleInstant(value: string, timeZone: string): number {
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  const instant = Date.parse(value);
  if (!parts || !Number.isFinite(instant))
    throw new HttpError(400, "Use a date and time with an explicit UTC offset");
  let actual: Record<string, string>;
  try {
    actual = Object.fromEntries(
      new Intl.DateTimeFormat("en-GB", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(instant)
        .map((p) => [p.type, p.value]),
    );
  } catch {
    throw new HttpError(400, "Choose a valid IANA time zone");
  }
  const expected = [
    parts[1],
    parts[2],
    parts[3],
    parts[4],
    parts[5],
    parts[6] ?? "00",
  ];
  if (
    ["year", "month", "day", "hour", "minute", "second"].some(
      (key, i) => actual[key] !== expected[i],
    )
  )
    throw new HttpError(
      400,
      "The time and UTC offset do not match the selected time zone",
    );
  return instant;
}
function times(
  input: { startsAt: string; endsAt: string; timeZone: string },
  now: number,
) {
  const startsAt = scheduleInstant(input.startsAt, input.timeZone);
  const endsAt = scheduleInstant(input.endsAt, input.timeZone);
  if (endsAt <= startsAt || endsAt - startsAt > day)
    throw new HttpError(
      400,
      "Choose an end time within 24 hours after the start",
    );
  if (endsAt <= now || startsAt > now + 365 * day)
    throw new HttpError(
      400,
      "Choose a future end time and a start within 365 days",
    );
  return { startsAt, endsAt, timeZone: input.timeZone };
}
const managerHash = (id: string, token: string) =>
  digest(`schedule-organizer-v1:${id}:${token}`);
const cookieName = (id: string) => `mp_schedule_${id}`;
function requireRevision(s: Schedule, expected: number) {
  if (s.revision !== expected)
    throw new HttpError(
      409,
      "Schedule changed. Reload before trying again.",
      "SCHEDULE_REVISION_CHANGED",
    );
}
function requireEditable(s: Schedule) {
  if (s.status !== "scheduled")
    throw new HttpError(409, "Only an unstarted schedule can be changed");
}
const stamp = (value: number) =>
  new Date(value)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
const calendarText = (value: string) =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
function fold(line: string) {
  let output = "",
    used = 0;
  for (const character of line) {
    const bytes = Buffer.byteLength(character);
    if (used + bytes > 75) {
      output += "\r\n ";
      used = 1;
    }
    output += character;
    used += bytes;
  }
  return output;
}
export function scheduleCalendar(s: Schedule, guestUrl: string) {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Covemeet//Scheduled meeting//EN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${s.calendarUid}`,
    `SEQUENCE:${s.calendarSequence}`,
    `DTSTAMP:${stamp(s.calendarStamp)}`,
    `DTSTART:${stamp(s.startsAt)}`,
    `DTEND:${stamp(s.endsAt)}`,
    `SUMMARY:${calendarText(s.title)}`,
    `STATUS:${s.status === "canceled" ? "CANCELLED" : "CONFIRMED"}`,
    `URL:${guestUrl}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ]
    .map(fold)
    .join("\r\n");
}

export function registerSchedules(
  app: FastifyInstance,
  config: Config,
  store: Store,
  build: (schedule: Schedule, hostToken: string) => Promise<Meeting>,
  admin: (req: FastifyRequest) => void,
) {
  function selfHosted() {
    if (config.edition !== "self-hosted")
      throw new HttpError(404, "Schedule unavailable");
  }
  const idOf = (req: FastifyRequest) => {
    selfHosted();
    return publicId.parse((req.params as { id: string }).id);
  };
  const guestUrl = (s: Schedule) => `${config.origin}/scheduled/${s.id}`;
  const organizerUrl = (s: Schedule, token: string) =>
    `${config.portalOrigin}/organize/${s.id}#${token}`;
  const hostUrl = (m: Meeting, token: string) =>
    `${config.origin}/host/${m.code}#${token}`;
  const sessionSignature = (s: Schedule, expiry: number) =>
    keyedDigest(
      config.secret,
      `schedule-session-v1:${s.id}:${s.organizerGeneration}:${expiry}`,
    );
  function organizerCookie(reply: FastifyReply, s: Schedule, currentEnd = 0) {
    const now = Date.now();
    const expiry = Math.min(now + 3600000, s.organizerExpiresAt);
    // The organizer page polls while waiting for Start. Only renew in the
    // last 15 minutes, and never extend the lifetime of the organizer link.
    if (currentEnd > now + 15 * 60000 || expiry <= currentEnd) return;
    reply.setCookie(
      cookieName(s.id),
      `${s.organizerGeneration}.${expiry}.${sessionSignature(s, expiry)}`,
      {
        httpOnly: true,
        secure: config.portalOrigin.startsWith("https:"),
        sameSite: "strict",
        path: `/api/schedules/${s.id}`,
        maxAge: Math.floor((expiry - now) / 1000),
      },
    );
  }
  function authorize(req: FastifyRequest, s: Schedule) {
    const [generation, expiry, signature, extra] = (
      req.cookies[cookieName(s.id)] ?? ""
    ).split(".");
    const end = Number(expiry);
    if (
      extra !== undefined ||
      generation !== String(s.organizerGeneration) ||
      !Number.isSafeInteger(end) ||
      end <= Date.now() ||
      end > s.organizerExpiresAt ||
      s.organizerExpiresAt <= Date.now() ||
      !safeEqual(signature ?? "", sessionSignature(s, end))
    )
      throw new HttpError(
        401,
        "Open the organizer link to manage this schedule",
        "SCHEDULE_ACCESS_REQUIRED",
      );
    return end;
  }
  async function load(id: string) {
    const s = await store.getSchedule(id);
    if (!s) throw new HttpError(404, "Schedule unavailable");
    return s;
  }
  async function meeting(s: Schedule) {
    return s.meetingCode ? store.get(s.meetingCode) : null;
  }
  function dto(s: Schedule, m: Meeting | null, managed = false) {
    const live =
      s.status === "started" &&
      m !== null &&
      !m.retentionPurgedAt &&
      meetingAllowed(m);
    const status =
      s.status === "started"
        ? !m || m.retentionPurgedAt
          ? "unavailable"
          : live
            ? "started"
            : "ended"
        : s.status;
    const now = Date.now();
    return {
      id: s.id,
      title: s.title,
      mode: s.mode,
      startsAt: new Date(s.startsAt).toISOString(),
      endsAt: new Date(s.endsAt).toISOString(),
      timeZone: s.timeZone,
      status,
      revision: s.revision,
      serverTime: new Date(now).toISOString(),
      guestUrl: guestUrl(s),
      calendarUrl: `${config.origin}/api/schedules/${s.id}/calendar.ics`,
      liveGuestUrl: live ? `${config.origin}/join/${m!.code}` : null,
      ...(managed
        ? {
            hostName: s.hostName,
            organizerExpiresAt: new Date(s.organizerExpiresAt).toISOString(),
            canStart:
              s.status === "scheduled" && now >= s.startsAt && now < s.endsAt,
            canEdit: s.status === "scheduled",
            canCancel: s.status === "scheduled",
            canEnterHost: live,
          }
        : {}),
    };
  }
  const ticket = (
    s: Schedule,
    operation: NonNullable<Schedule["start"]>,
    purpose: "start" | "entry",
  ) =>
    keyedDigest(
      config.secret,
      `schedule-host-${purpose}-v1:${s.id}:${operation.generation}:${operation.revision}:${operation.requestId}`,
    );
  const ticketAvailable = (m: Meeting, token: string) =>
    m.hostTokenExpiresAt > Date.now() &&
    safeEqual(m.hostTokenHash ?? "", digest(token));
  const mutation = z.object({ expectedRevision: revision }).strict();
  const operation = mutation.extend({
    requestId: z
      .string()
      .uuid()
      .transform((v) => v.toLowerCase()),
  });

  app.post(
    "/api/schedules",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req) => {
      selfHosted();
      const input = z
        .object({
          ...fields,
          password: z.string().min(1).max(256),
          creationKey: z.string().max(256).optional(),
        })
        .strict()
        .parse(req.body);
      if (
        config.creationKey &&
        !safeEqual(input.creationKey ?? "", config.creationKey)
      )
        throw new HttpError(401, "Creation key required");
      const now = Date.now(),
        selected = times(input, now),
        token = randomToken(),
        id = randomToken();
      const s: Schedule = {
        id,
        title: input.title,
        hostName: input.hostName,
        mode: input.mode,
        passwordHash: await passwordHash(input.password),
        ...selected,
        status: "scheduled",
        revision: 1,
        createdAt: now,
        organizerHash: managerHash(id, token),
        organizerGeneration: 1,
        organizerExpiresAt: selected.endsAt + 30 * day,
        calendarUid: `${randomUUID()}@covemeet`,
        calendarSequence: 0,
        calendarStamp: now,
      };
      times(input, Date.now());
      await store.createSchedule(s);
      return {
        schedule: dto(s, null, true),
        organizerUrl: organizerUrl(s, token),
      };
    },
  );
  app.get("/api/schedules/:id", async (req) => {
    const s = await load(idOf(req));
    return { schedule: dto(s, await meeting(s)) };
  });
  app.get("/api/schedules/:id/calendar.ics", async (req, reply) => {
    const s = await load(idOf(req));
    return reply
      .type("text/calendar; charset=utf-8")
      .header("Content-Disposition", 'attachment; filename="meeting.ics"')
      .send(scheduleCalendar(s, guestUrl(s)));
  });
  app.post(
    "/api/schedules/:id/organizer-session",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const id = idOf(req),
        input = z.object({ capability }).strict().parse(req.body);
      return store.withSchedule(id, (s, m) => {
        if (
          s.organizerExpiresAt <= Date.now() ||
          !safeEqual(s.organizerHash, managerHash(id, input.capability))
        )
          throw new HttpError(
            401,
            "Organizer link is invalid or expired",
            "SCHEDULE_ACCESS_REQUIRED",
          );
        organizerCookie(reply, s);
        return { value: { schedule: dto(s, m, true) } };
      });
    },
  );
  app.get("/api/schedules/:id/organizer", async (req, reply) => {
    const s = await load(idOf(req));
    const currentEnd = authorize(req, s);
    const schedule = dto(s, await meeting(s), true);
    if (
      schedule.status === "started" ||
      (s.status === "scheduled" && Date.now() < s.endsAt)
    )
      organizerCookie(reply, s, currentEnd);
    return { schedule };
  });
  app.patch("/api/schedules/:id", async (req) => {
    const id = idOf(req),
      input = z
        .object({
          ...fields,
          expectedRevision: revision,
          password: z.string().min(1).max(256).optional(),
        })
        .strict()
        .parse(req.body);
    authorize(req, await load(id));
    times(input, Date.now());
    const prepared =
      input.password === undefined
        ? undefined
        : await passwordHash(input.password);
    return store.withSchedule(id, (s, m) => {
      authorize(req, s);
      requireRevision(s, input.expectedRevision);
      requireEditable(s);
      Object.assign(s, times(input, Date.now()), {
        title: input.title,
        hostName: input.hostName,
        mode: input.mode,
      });
      if (prepared !== undefined) s.passwordHash = prepared;
      s.organizerExpiresAt = s.endsAt + 30 * day;
      s.revision++;
      s.calendarSequence++;
      s.calendarStamp = Date.now();
      return { value: { schedule: dto(s, m, true) } };
    });
  });
  app.post("/api/schedules/:id/cancel", async (req) => {
    const id = idOf(req),
      input = mutation.parse(req.body);
    return store.withSchedule(id, (s, m) => {
      authorize(req, s);
      requireRevision(s, input.expectedRevision);
      requireEditable(s);
      s.status = "canceled";
      s.revision++;
      s.calendarSequence++;
      s.calendarStamp = Date.now();
      return { value: { schedule: dto(s, m, true) } };
    });
  });
  app.post("/api/schedules/:id/start", async (req) => {
    const id = idOf(req),
      input = operation.parse(req.body);
    return store.withSchedule(id, async (s, m) => {
      authorize(req, s);
      if (
        s.status === "started" &&
        s.start?.requestId === input.requestId &&
        s.start.revision === input.expectedRevision
      ) {
        const token = ticket(s, s.start, "start");
        return {
          value: {
            schedule: dto(s, m, true),
            hostUrl: m && ticketAvailable(m, token) ? hostUrl(m, token) : null,
          },
        };
      }
      requireRevision(s, input.expectedRevision);
      requireEditable(s);
      const now = Date.now();
      if (now < s.startsAt)
        throw new HttpError(
          409,
          "The scheduled start time has not arrived",
          "SCHEDULE_NOT_READY",
        );
      if (now >= s.endsAt)
        throw new HttpError(
          409,
          "Reschedule this meeting before starting",
          "SCHEDULE_WINDOW_CLOSED",
        );
      s.start = {
        requestId: input.requestId,
        revision: input.expectedRevision,
        generation: s.organizerGeneration,
      };
      const created = await build(s, ticket(s, s.start, "start"));
      created.scheduleId = s.id;
      s.meetingCode = created.code;
      s.status = "started";
      s.revision++;
      return {
        createMeeting: created,
        value: {
          schedule: dto(s, created, true),
          hostUrl: hostUrl(created, ticket(s, s.start, "start")),
        },
      };
    });
  });
  app.post("/api/schedules/:id/host-entry", async (req) => {
    const id = idOf(req),
      input = operation.parse(req.body);
    return store.withSchedule(id, (s, m) => {
      authorize(req, s);
      if (
        s.status !== "started" ||
        !m ||
        m.retentionPurgedAt ||
        !meetingAllowed(m)
      )
        throw new HttpError(409, "Meeting is no longer available");
      if (
        s.hostEntry?.requestId === input.requestId &&
        s.hostEntry.revision === input.expectedRevision
      ) {
        const token = ticket(s, s.hostEntry, "entry");
        if (!ticketAvailable(m, token))
          throw new HttpError(409, "Host entry link is no longer available");
        return {
          value: { schedule: dto(s, m, true), hostUrl: hostUrl(m, token) },
        };
      }
      requireRevision(s, input.expectedRevision);
      const host = m.participants.find((p) => p.role === "host")!;
      if (host.enforcementPending)
        throw new HttpError(503, "Host media disconnect is pending");
      s.hostEntry = {
        requestId: input.requestId,
        revision: input.expectedRevision,
        generation: s.organizerGeneration,
      };
      const token = ticket(s, s.hostEntry, "entry");
      m.hostReentryRevision = (m.hostReentryRevision ?? 0) + 1;
      m.hostReentry = {
        requestId: input.requestId,
        phase: m.hostReentry?.phase === "fenced" ? "fenced" : "issued",
      };
      m.hostTokenHash = digest(token);
      m.hostTokenExpiresAt = Date.now() + 30 * 60000;
      s.revision++;
      return {
        value: { schedule: dto(s, m, true), hostUrl: hostUrl(m, token) },
      };
    });
  });
  app.post("/api/admin/schedules/:id/recover", async (req) => {
    const id = idOf(req);
    admin(req);
    z.object({}).strict().parse(req.body);
    const token = randomToken();
    return store.withSchedule(id, (s, m) => {
      if (s.organizerExpiresAt <= Date.now())
        throw new HttpError(410, "Schedule recovery period has ended");
      s.organizerGeneration++;
      s.organizerHash = managerHash(id, token);
      s.revision++;
      if (m) delete m.hostTokenHash;
      return {
        value: {
          schedule: dto(s, m, true),
          organizerUrl: organizerUrl(s, token),
        },
      };
    });
  });
}
