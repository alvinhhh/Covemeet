export type TimeChoice = {
  value: string;
  instant: string;
  label: string;
};

function formatter(timeZone: string) {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    throw new Error("Enter a valid IANA time zone, such as America/New_York.");
  }
}

function partsAt(format: Intl.DateTimeFormat, instant: number) {
  return Object.fromEntries(
    format
      .formatToParts(instant)
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, Number(value)]),
  );
}

function utc(parts: Record<string, number>) {
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  date.setUTCHours(parts.hour, parts.minute, parts.second, 0);
  return date.getTime();
}

function wallParts(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    value,
  );
  if (!match) throw new Error("Enter a valid date and time.");
  const parts = Object.fromEntries(
    ["year", "month", "day", "hour", "minute", "second"].map((key, index) => [
      key,
      Number(match[index + 1] ?? 0),
    ]),
  );
  const date = new Date(utc(parts));
  if (
    parts.year < 1970 ||
    parts.month !== date.getUTCMonth() + 1 ||
    parts.day !== date.getUTCDate() ||
    parts.hour !== date.getUTCHours() ||
    parts.minute !== date.getUTCMinutes() ||
    parts.second !== date.getUTCSeconds()
  )
    throw new Error("Enter a valid date and time.");
  return parts;
}

function pad(value: number, length = 2) {
  return String(value).padStart(length, "0");
}

function wallString(parts: Record<string, number>) {
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
}

export function localTime(instant: string, timeZone: string): string {
  return wallString(partsAt(formatter(timeZone), Date.parse(instant)));
}

// Enumerate real instants, including non-hour daylight-saving transitions.
// A gap has no candidates; a repeated wall time requires an explicit choice.
export function timeChoices(value: string, timeZone: string): TimeChoice[] {
  const parts = wallParts(value);
  const nominal = utc(parts);
  const format = formatter(timeZone);
  const offsets = new Set<number>();
  for (let hours = -36; hours <= 36; hours += 3) {
    const sample = nominal + hours * 3600000;
    offsets.add((utc(partsAt(format, sample)) - sample) / 60000);
  }
  return [...offsets]
    .flatMap((offset) => {
      const instant = nominal - offset * 60000;
      if (
        !Number.isInteger(offset) ||
        wallString(partsAt(format, instant)) !== wallString(parts)
      )
        return [];
      const sign = offset >= 0 ? "+" : "-";
      const absolute = Math.abs(offset);
      const suffix = `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
      return [
        {
          value: `${wallString(parts)}${suffix}`,
          instant: new Date(instant).toISOString(),
          label: `UTC${suffix}`,
        },
      ];
    })
    .sort((a, b) => a.instant.localeCompare(b.instant));
}

export function initialTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
