import assert from "node:assert/strict";
import test from "node:test";
import { localTime, timeChoices } from "../src/schedule-time.js";

test("schedule times reject spring gaps and distinguish both fall-back offsets", () => {
  assert.deepEqual(timeChoices("2026-03-08T02:30", "America/New_York"), []);
  const repeated = timeChoices("2026-11-01T01:30", "America/New_York");
  assert.deepEqual(
    repeated.map(({ value, instant }) => ({ value, instant })),
    [
      {
        value: "2026-11-01T01:30:00-04:00",
        instant: "2026-11-01T05:30:00.000Z",
      },
      {
        value: "2026-11-01T01:30:00-05:00",
        instant: "2026-11-01T06:30:00.000Z",
      },
    ],
  );
  for (const choice of repeated)
    assert.equal(
      localTime(choice.instant, "America/New_York"),
      "2026-11-01T01:30:00",
    );
});

test("schedule times support half-hour daylight saving and quarter-hour zones", () => {
  const repeated = timeChoices("2026-04-05T01:45:12", "Australia/Lord_Howe");
  assert.equal(repeated.length, 2);
  assert.equal(
    Date.parse(repeated[1].instant) - Date.parse(repeated[0].instant),
    1800000,
  );
  assert.equal(
    timeChoices("2026-11-04T10:15:05", "Asia/Kathmandu")[0].value,
    "2026-11-04T10:15:05+05:45",
  );
});

test("schedule input validates real dates and IANA zones rather than normalizing them", () => {
  assert.throws(() => timeChoices("2026-02-30T10:00", "UTC"), /valid date/);
  assert.throws(() => timeChoices("2026-11-04T24:00", "UTC"), /valid date/);
  assert.throws(
    () => timeChoices("2026-11-04T10:00", "Unknown/Zone"),
    /IANA time zone/,
  );
  assert.deepEqual(timeChoices("2027-01-01T00:00:05", "UTC"), [
    {
      value: "2027-01-01T00:00:05+00:00",
      instant: "2027-01-01T00:00:05.000Z",
      label: "UTC+00:00",
    },
  ]);
});
