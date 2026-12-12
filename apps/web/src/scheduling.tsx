import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { api, ApiError, meetingPath, messageOf, type Config } from "./api";
import { initialTimeZone, localTime, timeChoices } from "./schedule-time";
import "./scheduling.css";

type Schedule = {
  id: string;
  title: string;
  mode: "meeting" | "webinar";
  startsAt: string;
  endsAt: string;
  timeZone: string;
  status: "scheduled" | "started" | "canceled" | "ended" | "unavailable";
  revision: number;
  serverTime: string;
  guestUrl: string;
  calendarUrl: string;
  liveGuestUrl: string | null;
};
type ManagedSchedule = Schedule & {
  hostName: string;
  organizerExpiresAt: string | number;
  canStart: boolean;
  canEdit: boolean;
  canCancel: boolean;
  canEnterHost: boolean;
};
type ScheduleResponse = {
  schedule: ManagedSchedule;
  organizerUrl?: string;
  hostUrl?: string;
};
type ScheduleInput = {
  title: string;
  hostName: string;
  mode: "meeting" | "webinar";
  password?: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  creationKey?: string;
};
type Navigation = (path: string) => void;
const schedulePath = (id: string, suffix = "") =>
  `/schedules/${encodeURIComponent(id)}${suffix}`;
const organizerTokens = new Map<
  string,
  { capability: string; showLink: boolean }
>();

export function schedulingRoute(path: string) {
  if (path === "/schedule") return { kind: "create" as const, id: "" };
  const match = /^\/(organize|scheduled)\/([A-Za-z0-9_-]{8,100})\/?$/.exec(
    path,
  );
  return match
    ? { kind: match[1] as "organize" | "scheduled", id: match[2] }
    : undefined;
}

export function scrubOrganizerFragment() {
  const route = schedulingRoute(location.pathname);
  if (route?.kind !== "organize" || !location.hash) return;
  const capability = location.hash.slice(1);
  history.replaceState(null, "", location.pathname + location.search);
  organizerTokens.set(route.id, { capability, showLink: false });
}
scrubOrganizerFragment();

function origin(config: Config, kind: "portal" | "meeting") {
  return new URL(
    (kind === "portal" ? config.portalOrigin : config.meetingOrigin) ||
      location.origin,
  ).origin;
}
function checkedUrl(value: string, expectedOrigin: string, pathname: string) {
  const url = new URL(value, expectedOrigin);
  if (
    url.origin !== expectedOrigin ||
    url.pathname !== pathname ||
    url.username ||
    url.password ||
    url.search
  )
    throw new Error("The server returned an invalid meeting link.");
  return url;
}
function organizerLink(value: string, config: Config, id: string) {
  const url = checkedUrl(value, origin(config, "portal"), `/organize/${id}`);
  if (!/^[A-Za-z0-9_-]{40,256}$/.test(url.hash.slice(1)))
    throw new Error("The server returned an invalid organizer link.");
  return url;
}
function guestLink(schedule: Schedule, config: Config) {
  const url = checkedUrl(
    schedule.guestUrl,
    origin(config, "meeting"),
    `/scheduled/${schedule.id}`,
  );
  if (url.hash) throw new Error("The server returned an invalid guest link.");
  return url.href;
}
function calendarLink(schedule: Schedule, config: Config) {
  const url = checkedUrl(
    schedule.calendarUrl,
    origin(config, "meeting"),
    `/api/schedules/${schedule.id}/calendar.ics`,
  );
  if (url.hash)
    throw new Error("The server returned an invalid calendar link.");
  return url.href;
}
function newer<T extends Schedule>(current: T | undefined, next: T): T {
  return current &&
    (current.revision > next.revision ||
      (current.revision === next.revision &&
        Date.parse(current.serverTime) > Date.parse(next.serverTime)))
    ? current
    : next;
}
function dateLabel(value: string, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  }).format(new Date(value));
}
function Message({
  children,
  error = false,
}: {
  children: ReactNode;
  error?: boolean;
}) {
  return (
    <div className="schedule-message" role={error ? "alert" : "status"}>
      {children}
    </div>
  );
}
function Page({
  config,
  title,
  onBack,
  children,
}: {
  config: Config;
  title: string;
  onBack: () => void;
  children: ReactNode;
}) {
  return (
    <main className="schedule-page">
      <header className="schedule-header">
        <strong>{config.brandName}</strong>
        <button className="button" onClick={onBack}>
          Control panel
        </button>
      </header>
      <section className="schedule-card">
        <h1>{title}</h1>
        {children}
      </section>
    </main>
  );
}
function Details({ schedule }: { schedule: Schedule }) {
  return (
    <dl className="schedule-details">
      <dt>Meeting</dt>
      <dd>{schedule.title}</dd>
      <dt>Start</dt>
      <dd>{dateLabel(schedule.startsAt, schedule.timeZone)}</dd>
      <dt>End</dt>
      <dd>{dateLabel(schedule.endsAt, schedule.timeZone)}</dd>
      <dt>Time zone</dt>
      <dd>{schedule.timeZone}</dd>
      <dt>Status</dt>
      <dd>
        {schedule.status === "canceled"
          ? "Canceled"
          : schedule.status === "started"
            ? "Started"
            : schedule.status === "ended"
              ? "Ended"
              : schedule.status === "unavailable"
                ? "Unavailable"
                : "Scheduled"}
      </dd>
    </dl>
  );
}
function CopyLink({
  label,
  value,
  privateLink = false,
}: {
  label: string;
  value: string;
  privateLink?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const inputId = useId();
  useEffect(() => {
    setCopied(false);
    setError("");
  }, [value]);
  return (
    <div className="schedule-link">
      <div className="schedule-field">
        <label htmlFor={inputId}>{label}</label>
        <div className="schedule-copy">
          <input
            id={inputId}
            value={value}
            readOnly
            type={privateLink ? "password" : "text"}
            autoComplete="off"
            aria-describedby={privateLink ? `${inputId}-help` : undefined}
            onFocus={(event) => event.currentTarget.select()}
          />
          <button
            type="button"
            className="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(value);
                setCopied(true);
                setError("");
              } catch {
                setError("Select the link and copy it.");
              }
            }}
          >
            {copied ? "Copied" : `Copy ${label.toLowerCase()}`}
          </button>
        </div>
        {privateLink && (
          <small id={`${inputId}-help`}>
            Save this private link for later access. It can edit and start this
            meeting.
          </small>
        )}
      </div>
      {error && <Message error>{error}</Message>}
    </div>
  );
}

function resolveTime(value: string, timeZone: string) {
  try {
    return { choices: timeChoices(value, timeZone), error: "" };
  } catch (error) {
    return { choices: [], error: messageOf(error) };
  }
}
function ScheduleForm({
  config,
  initial,
  disabled = false,
  onSubmit,
  onCancel,
}: {
  config: Config;
  initial?: ManagedSchedule;
  disabled?: boolean;
  onSubmit: (input: ScheduleInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [zone, setZone] = useState(initial?.timeZone || initialTimeZone);
  const [start, setStart] = useState(() =>
    localTime(
      initial?.startsAt || new Date(Date.now() + 3600000).toISOString(),
      initial?.timeZone || initialTimeZone(),
    ),
  );
  const [end, setEnd] = useState(() =>
    localTime(
      initial?.endsAt || new Date(Date.now() + 7200000).toISOString(),
      initial?.timeZone || initialTimeZone(),
    ),
  );
  const starts = useMemo(() => resolveTime(start, zone), [start, zone]);
  const ends = useMemo(() => resolveTime(end, zone), [end, zone]);
  const [startChoice, setStartChoice] = useState(() =>
    initial
      ? timeChoices(
          localTime(initial.startsAt, initial.timeZone),
          initial.timeZone,
        ).find((item) => item.instant === initial.startsAt)?.value || ""
      : "",
  );
  const [endChoice, setEndChoice] = useState(() =>
    initial
      ? timeChoices(
          localTime(initial.endsAt, initial.timeZone),
          initial.timeZone,
        ).find((item) => item.instant === initial.endsAt)?.value || ""
      : "",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const zoneList = useId();
  const modeId = useId();
  const zones = useMemo(
    () => ["UTC", ...Intl.supportedValuesOf("timeZone")],
    [],
  );
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled) return;
    setError("");
    const data = new FormData(event.currentTarget);
    try {
      if (starts.error || ends.error)
        throw new Error(starts.error || ends.error);
      if (!starts.choices.length || !ends.choices.length)
        throw new Error(
          "This local time does not exist in the selected time zone. Choose another time.",
        );
      const from =
        starts.choices.length === 1
          ? starts.choices[0]
          : starts.choices.find((item) => item.value === startChoice);
      const to =
        ends.choices.length === 1
          ? ends.choices[0]
          : ends.choices.find((item) => item.value === endChoice);
      if (!from || !to)
        throw new Error("Choose an offset for each repeated local time.");
      const duration = Date.parse(to.instant) - Date.parse(from.instant);
      if (duration <= 0 || duration > 86400000)
        throw new Error(
          "End time must be after start time and within 24 hours.",
        );
      const password = String(data.get("password") || "");
      setBusy(true);
      await onSubmit({
        title: String(data.get("title")),
        hostName: String(data.get("hostName")),
        mode: data.get("mode") === "webinar" ? "webinar" : "meeting",
        startsAt: from.value,
        endsAt: to.value,
        timeZone: zone,
        ...(!initial || password ? { password } : {}),
        ...(!initial && config.creationRequiresKey
          ? { creationKey: String(data.get("creationKey")) }
          : {}),
      });
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  function offsetField(
    label: string,
    choices: ReturnType<typeof timeChoices>,
    selected: string,
    choose: (value: string) => void,
  ) {
    return (
      choices.length > 1 && (
        <label className="schedule-field">
          <span>{label}</span>
          <select
            required
            value={selected}
            onChange={(event) => choose(event.target.value)}
          >
            <option value="">Choose offset</option>
            {choices.map((item, index) => (
              <option key={item.value} value={item.value}>
                {item.label} (
                {index === 0 ? "first occurrence" : "second occurrence"})
              </option>
            ))}
          </select>
          <small>This local time occurs twice.</small>
        </label>
      )
    );
  }
  return (
    <form className="schedule-form" onSubmit={submit}>
      {error && <Message error>{error}</Message>}
      <fieldset className="schedule-fields" disabled={busy || disabled}>
        <label className="schedule-field">
          <span>Meeting title</span>
          <input
            name="title"
            required
            maxLength={80}
            defaultValue={initial?.title}
            autoFocus={!!initial}
          />
        </label>
        <div className="schedule-row">
          <label className="schedule-field">
            <span>Host name</span>
            <input
              name="hostName"
              required
              maxLength={80}
              defaultValue={initial?.hostName}
              autoComplete="name"
            />
          </label>
          <label className="schedule-field">
            <span>
              {initial ? "New meeting password (optional)" : "Meeting password"}
            </span>
            <input
              name="password"
              required={!initial}
              maxLength={256}
              type="password"
              autoComplete="new-password"
            />
          </label>
        </div>
        <div className="schedule-field">
          <label htmlFor={modeId}>Meeting type</label>
          <select
            id={modeId}
            name="mode"
            defaultValue={initial?.mode || "meeting"}
          >
            <option value="meeting">Meeting</option>
            <option value="webinar">Webinar</option>
          </select>
        </div>
        <label className="schedule-field">
          <span>Time zone</span>
          <input
            required
            list={zoneList}
            value={zone}
            maxLength={100}
            autoComplete="off"
            onChange={(event) => {
              setZone(event.target.value);
              setStartChoice("");
              setEndChoice("");
            }}
          />
          <datalist id={zoneList}>
            {zones.map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
        </label>
        <div className="schedule-row">
          <label className="schedule-field">
            <span>Start time</span>
            <input
              required
              type="datetime-local"
              step="1"
              value={start}
              onChange={(event) => {
                setStart(event.target.value);
                setStartChoice("");
              }}
            />
          </label>
          <label className="schedule-field">
            <span>End time</span>
            <input
              required
              type="datetime-local"
              step="1"
              value={end}
              onChange={(event) => {
                setEnd(event.target.value);
                setEndChoice("");
              }}
            />
          </label>
        </div>
        <div className="schedule-row">
          {offsetField(
            "Start time offset",
            starts.choices,
            startChoice,
            setStartChoice,
          )}
          {offsetField(
            "End time offset",
            ends.choices,
            endChoice,
            setEndChoice,
          )}
        </div>
        {!initial && config.creationRequiresKey && (
          <label className="schedule-field">
            <span>Creation key</span>
            <input
              name="creationKey"
              type="password"
              required
              autoComplete="off"
            />
          </label>
        )}
        <div className="schedule-actions">
          <button className="button primary" type="submit">
            {busy ? "Saving…" : initial ? "Save changes" : "Schedule meeting"}
          </button>
          <button className="button" type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  );
}

function openOrganizer(
  value: string,
  config: Config,
  id: string,
  navigate: Navigation,
) {
  const url = organizerLink(value, config, id);
  if (url.origin !== location.origin) {
    location.assign(url.href);
    return;
  }
  organizerTokens.set(id, { capability: url.hash.slice(1), showLink: true });
  navigate(url.pathname);
}
async function enterHost(
  value: string,
  config: Config,
  navigate: Navigation,
  signal: AbortSignal,
) {
  if (signal.aborted) return;
  const url = new URL(value);
  const match = /^\/host\/([A-Z0-9]{6,48})$/.exec(url.pathname);
  if (
    url.origin !== origin(config, "meeting") ||
    !match ||
    url.search ||
    url.username ||
    url.password ||
    !/^[A-Za-z0-9_-]{20,256}$/.test(url.hash.slice(1))
  )
    throw new Error("The server returned an invalid host link.");
  if (url.origin !== location.origin) {
    location.assign(url.href);
    return;
  }
  await api(
    meetingPath(match[1], "/host"),
    { token: url.hash.slice(1) },
    undefined,
    signal,
  );
  if (signal.aborted) return;
  navigate(`/meet/${match[1]}`);
}

function CreateSchedule({
  config,
  navigate,
  onBack,
}: {
  config: Config;
  navigate: Navigation;
  onBack: () => void;
}) {
  return (
    <Page config={config} title="Schedule meeting" onBack={onBack}>
      <ScheduleForm
        config={config}
        onCancel={onBack}
        onSubmit={async (input) => {
          const result = await api<ScheduleResponse>("/schedules", input);
          if (!result.organizerUrl)
            throw new Error("Organizer link was not returned.");
          openOrganizer(
            result.organizerUrl,
            config,
            result.schedule.id,
            navigate,
          );
        }}
      />
    </Page>
  );
}

function Organizer({
  id,
  config,
  navigate,
  onBack,
}: {
  id: string;
  config: Config;
  navigate: Navigation;
  onBack: () => void;
}) {
  const saved = useRef(organizerTokens.get(id));
  const [schedule, setSchedule] = useState<ManagedSchedule>();
  const [privateLink, setPrivateLink] = useState(() =>
    saved.current?.showLink
      ? new URL(
          `/organize/${id}#${saved.current.capability}`,
          origin(config, "portal"),
        ).href
      : "",
  );
  const [accessRequired, setAccessRequired] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<ManagedSchedule>();
  const [confirmation, setConfirmation] = useState<"cancel" | "host">();
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const lifetime = useRef<AbortController | null>(null);
  const editTrigger = useRef<HTMLButtonElement>(null);
  const cancelTrigger = useRef<HTMLButtonElement>(null);
  const hostTrigger = useRef<HTMLButtonElement>(null);
  const reloadTrigger = useRef<HTMLButtonElement>(null);
  const confirmationAction = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<"edit" | "cancel" | "host" | undefined>(undefined);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  useLayoutEffect(() => {
    if (editing || busy) return;
    if (confirmation) {
      confirmationAction.current?.focus();
      return;
    }
    if (returnFocus.current) {
      const trigger =
        returnFocus.current === "edit"
          ? editTrigger.current
          : returnFocus.current === "cancel"
            ? cancelTrigger.current
            : hostTrigger.current;
      (trigger && !trigger.disabled ? trigger : reloadTrigger.current)?.focus();
      returnFocus.current = undefined;
    }
  }, [editing, confirmation, busy]);
  const operation = useRef<
    { action: string; revision: number; requestId: string } | undefined
  >(undefined);
  const apply = useCallback(
    (next: ManagedSchedule) => setSchedule((current) => newer(current, next)),
    [],
  );
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const current = ++generation.current;
      try {
        const result = await api<ScheduleResponse>(
          schedulePath(id, "/organizer"),
          undefined,
          undefined,
          signal,
        );
        if (current !== generation.current || signal?.aborted) return;
        apply(result.schedule);
        setAccessRequired(false);
        setError("");
        return (
          result.schedule.status === "scheduled" ||
          result.schedule.status === "started"
        );
      } catch (error) {
        if (current !== generation.current || signal?.aborted) return;
        if (error instanceof ApiError && error.status === 401) {
          setAccessRequired(true);
          setSchedule(undefined);
          setError("");
          return false;
        }
        setError(messageOf(error));
        if (error instanceof ApiError && error.status === 404) {
          setSchedule(undefined);
          return false;
        }
      }
    },
    [id, apply],
  );
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const keepPolling = await load(controller.signal);
      if (keepPolling !== false && !controller.signal.aborted)
        timer = setTimeout(poll, 5000);
    }
    async function begin() {
      try {
        if (saved.current) {
          await api(
            schedulePath(id, "/organizer-session"),
            { capability: saved.current.capability },
            undefined,
            controller.signal,
          );
          if (controller.signal.aborted) return;
          organizerTokens.delete(id);
          saved.current = undefined;
        }
        if (!controller.signal.aborted) await poll();
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && [400, 401, 403, 404].includes(error.status)) {
          organizerTokens.delete(id);
          saved.current = undefined;
          setPrivateLink("");
          setAccessRequired(true);
        }
        setError(messageOf(error));
      }
    }
    void begin();
    return () => {
      controller.abort();
      clearTimeout(timer);
      generation.current++;
    };
  }, [id, load, attempt]);
  async function action(kind: "cancel" | "start" | "host-entry") {
    const signal = lifetime.current?.signal;
    if (!schedule || busy || !signal || signal.aborted) return;
    const revision = schedule.revision;
    if (
      operation.current?.action !== kind ||
      operation.current.revision !== revision
    )
      operation.current = {
        action: kind,
        revision,
        requestId: crypto.randomUUID(),
      };
    generation.current++;
    setBusy(true);
    setError("");
    try {
      const result = await api<ScheduleResponse>(
        schedulePath(id, `/${kind}`),
        {
          expectedRevision: revision,
          ...(kind !== "cancel"
            ? { requestId: operation.current.requestId }
            : {}),
        },
        undefined,
        signal,
      );
      if (signal.aborted) return;
      apply(result.schedule);
      setConfirmation(undefined);
      if (kind !== "cancel" && result.hostUrl) {
        await enterHost(result.hostUrl, config, navigate, signal);
      }
      if (signal.aborted) return;
      operation.current = undefined;
    } catch (error) {
      if (!signal.aborted) setError(messageOf(error));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  async function recover(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || busy) return;
    const key = String(
      new FormData(event.currentTarget).get("creationKey") || "",
    );
    setBusy(true);
    setError("");
    generation.current++;
    try {
      await api("/admin/session", { creationKey: key }, undefined, signal);
      const result = await api<ScheduleResponse>(
        `/admin/schedules/${encodeURIComponent(id)}/recover`,
        {},
        undefined,
        signal,
      );
      if (signal.aborted) return;
      if (!result.organizerUrl)
        throw new Error("Organizer link was not returned.");
      const url = organizerLink(result.organizerUrl, config, id);
      // The old link is already revoked. Keep its replacement available if
      // the session exchange has to be retried.
      saved.current = { capability: url.hash.slice(1), showLink: true };
      setPrivateLink(url.href);
      setSchedule(undefined);
      setAccessRequired(false);
      setAttempt((value) => value + 1);
    } catch (error) {
      if (!signal.aborted) setError(messageOf(error));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <Page
      config={config}
      title="Scheduled meeting"
      onBack={() => {
        lifetime.current?.abort();
        onBack();
      }}
    >
      {error && <Message error>{error}</Message>}
      {privateLink && (
        <CopyLink label="Organizer link" value={privateLink} privateLink />
      )}
      {accessRequired ? (
        <>
          <Message>
            Open the private organizer link to manage this meeting.
          </Message>
          {config.creationRequiresKey && (
            <form className="schedule-form" onSubmit={recover}>
              <h2>Recover organizer access</h2>
              <label className="schedule-field">
                <span>Creation key</span>
                <input
                  name="creationKey"
                  type="password"
                  required
                  autoComplete="off"
                />
              </label>
              <p>This replaces the organizer link and its previous access.</p>
              <button className="button" disabled={busy}>
                Recover organizer access
              </button>
            </form>
          )}
        </>
      ) : !schedule ? (
        <>
          {!error && <Message>Loading schedule…</Message>}
          {error && (
            <button className="button" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
          )}
        </>
      ) : (
        <>
          <Details schedule={schedule} />
          <CopyLink label="Guest link" value={guestLink(schedule, config)} />
          <p>Share the meeting password separately.</p>
          {editing ? (
            <ScheduleForm
              key={editing.revision}
              config={config}
              initial={editing}
              disabled={!schedule.canEdit || busy}
              onCancel={() => setEditing(undefined)}
              onSubmit={async (input) => {
                generation.current++;
                const result = await api<ScheduleResponse>(
                  schedulePath(id),
                  { ...input, expectedRevision: editing.revision },
                  "PATCH",
                );
                apply(result.schedule);
                setEditing(undefined);
              }}
            />
          ) : (
            <div className="schedule-actions">
              <a className="button" href={calendarLink(schedule, config)}>
                Download calendar
              </a>
              {schedule.canEdit && (
                <button
                  ref={editTrigger}
                  className="button"
                  disabled={busy}
                  onClick={() => {
                    returnFocus.current = "edit";
                    setEditing(schedule);
                    setConfirmation(undefined);
                  }}
                >
                  Edit schedule
                </button>
              )}
              {schedule.canCancel && (
                <button
                  ref={cancelTrigger}
                  className="button"
                  disabled={busy}
                  onClick={() => {
                    returnFocus.current = "cancel";
                    setConfirmation("cancel");
                  }}
                >
                  Cancel meeting
                </button>
              )}
              {schedule.canStart && (
                <button
                  className="button primary"
                  disabled={busy}
                  onClick={() => void action("start")}
                >
                  Start meeting
                </button>
              )}
              {schedule.canEnterHost && (
                <button
                  ref={hostTrigger}
                  className="button primary"
                  disabled={busy}
                  onClick={() => {
                    returnFocus.current = "host";
                    setConfirmation("host");
                  }}
                >
                  Open as host
                </button>
              )}
              <button
                ref={reloadTrigger}
                className="button"
                disabled={busy}
                onClick={() => {
                  setEditing(undefined);
                  operation.current = undefined;
                  void load();
                }}
              >
                Reload schedule
              </button>
            </div>
          )}
          {schedule.status === "scheduled" && !schedule.canStart && (
            <p className="schedule-start-note">
              {Date.parse(schedule.serverTime) >= Date.parse(schedule.endsAt)
                ? "The scheduled time has ended. Edit the schedule to choose a new time."
                : `Start is available at ${dateLabel(schedule.startsAt, schedule.timeZone)}.`}
            </p>
          )}
          {confirmation && (
            <fieldset className="schedule-confirm" disabled={busy}>
              <legend>
                {confirmation === "cancel"
                  ? "Cancel this scheduled meeting?"
                  : "Replace existing host access?"}
              </legend>
              <p>
                {confirmation === "cancel"
                  ? "Guests will see that the meeting is canceled."
                  : "The previous host session will be disconnected."}
              </p>
              <div className="schedule-actions">
                <button
                  ref={confirmationAction}
                  className="button"
                  onClick={() =>
                    void action(
                      confirmation === "cancel" ? "cancel" : "host-entry",
                    )
                  }
                >
                  {confirmation === "cancel"
                    ? "Confirm cancellation"
                    : "Continue as host"}
                </button>
                <button
                  className="button"
                  onClick={() => setConfirmation(undefined)}
                >
                  Keep current state
                </button>
              </div>
            </fieldset>
          )}
        </>
      )}
    </Page>
  );
}

function ScheduledGuest({
  id,
  config,
  navigate,
  onBack,
}: {
  id: string;
  config: Config;
  navigate: Navigation;
  onBack: () => void;
}) {
  const [schedule, setSchedule] = useState<Schedule>();
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let latest: Schedule | undefined;
    async function poll() {
      try {
        const result = await api<{ schedule: Schedule }>(
          schedulePath(id),
          undefined,
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        latest = newer(latest, result.schedule);
        setSchedule(latest);
        setError("");
        if (latest.status === "started" && latest.liveGuestUrl) {
          const url = new URL(latest.liveGuestUrl);
          if (
            url.origin !== origin(config, "meeting") ||
            !/^\/join\/[A-Z0-9]{6,48}$/.test(url.pathname) ||
            url.hash ||
            url.search ||
            url.username ||
            url.password
          )
            throw new Error("The server returned an invalid guest link.");
          navigate(url.href);
          return;
        }
        if (latest.status !== "scheduled") return;
      } catch (error) {
        if (controller.signal.aborted) return;
        setError(messageOf(error));
        if (error instanceof ApiError && error.status === 404) {
          setUnavailable(true);
          return;
        }
      }
      timer = setTimeout(poll, 5000);
    }
    setUnavailable(false);
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, config, navigate, attempt]);
  const title =
    schedule?.status === "canceled"
      ? "Meeting canceled"
      : schedule?.status === "ended"
        ? "Meeting ended"
        : unavailable || schedule?.status === "unavailable"
          ? "Meeting unavailable"
          : "Meeting has not started";
  return (
    <Page config={config} title={title} onBack={onBack}>
      {error && <Message error>{error}</Message>}
      {schedule ? (
        <>
          <Details schedule={schedule} />
          <div className="schedule-actions">
            <a className="button" href={calendarLink(schedule, config)}>
              Download calendar
            </a>
            <button
              className="button"
              onClick={() => setAttempt((value) => value + 1)}
            >
              Try again
            </button>
          </div>
        </>
      ) : error ? (
        <button
          className="button"
          onClick={() => setAttempt((value) => value + 1)}
        >
          Try again
        </button>
      ) : (
        <Message>Loading schedule…</Message>
      )}
    </Page>
  );
}

export function Scheduling({
  path,
  config,
  navigate,
  onBack,
}: {
  path: string;
  config: Config;
  navigate: Navigation;
  onBack: () => void;
}) {
  const route = schedulingRoute(path)!;
  const expected = origin(
    config,
    route.kind === "scheduled" ? "meeting" : "portal",
  );
  useEffect(() => {
    if (location.origin !== expected) {
      const token =
        route.kind === "organize"
          ? organizerTokens.get(route.id)?.capability
          : undefined;
      location.replace(
        new URL(path + (token ? `#${token}` : ""), expected).href,
      );
    }
  }, [expected, path, route.kind, route.id]);
  if (location.origin !== expected)
    return (
      <Page config={config} title="Opening meeting page…" onBack={onBack}>
        <Message>Opening the configured address…</Message>
      </Page>
    );
  if (route.kind === "create")
    return (
      <CreateSchedule config={config} navigate={navigate} onBack={onBack} />
    );
  if (route.kind === "organize")
    return (
      <Organizer
        key={route.id}
        id={route.id}
        config={config}
        navigate={navigate}
        onBack={onBack}
      />
    );
  return (
    <ScheduledGuest
      key={route.id}
      id={route.id}
      config={config}
      navigate={navigate}
      onBack={onBack}
    />
  );
}
