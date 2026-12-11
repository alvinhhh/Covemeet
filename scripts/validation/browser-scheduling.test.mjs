import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

delete process.env.DEBUG;
delete process.env.PWDEBUG;
const { chromium } = await import("playwright-core");
const base = new URL(process.env.BASE_URL || "http://invalid");
assert.ok(
  ["http:", "https:"].includes(base.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname) &&
    !base.username && !base.password && !base.search && !base.hash &&
    base.pathname === "/",
  "BASE_URL must be a bare loopback HTTP(S) origin",
);
assert.ok(process.env.BROWSER_EXECUTABLE, "Set BROWSER_EXECUTABLE to installed Chromium or Chrome");
const creationKey = process.env.BROWSER_REJOIN_CREATION_KEY_FILE
  ? (await readFile(process.env.BROWSER_REJOIN_CREATION_KEY_FILE, "utf8")).trim()
  : process.env.BROWSER_REJOIN_CREATION_KEY;
assert.ok(creationKey?.length >= 32, "A private fixture creation key is required");
const outputDirectory = process.env.BROWSER_REJOIN_OUTPUT_DIR;
if (outputDirectory) assert.ok(
  path.isAbsolute(outputDirectory) &&
    path.dirname(outputDirectory) === path.join(process.cwd(), "test-results/browser-rejoin") &&
    /^covemeet-browser-rejoin-[a-f0-9]{12}$/.test(path.basename(outputDirectory)),
  "Screenshots must use the disposable fixture's output directory",
);

test("a standalone schedule stays pending until its organizer starts the meeting", { timeout: 90000 }, async (t) => {
  const suffix = randomBytes(6).toString("hex");
  const password = randomBytes(128).toString("hex");
  const guestName = `Schedule guest ${suffix}`;
  const owned = [], pending = [], checks = [], releases = [];
  let browser, cleanupDeadline, captureCalls = 0, stage = "browser startup";
  const cleanupRequests = [];
  const schedulePath = (item, tail = "") => `/api/schedules/${item.id}${tail}`;
  const meetingPath = (item, tail) => `/api/meetings/${item.code}${tail}`;
  function redacted(error) {
    let detail = String(error?.message ?? error);
    for (const secret of [creationKey, password, ...owned.flatMap(item => [item.id, item.capability, item.code, item.hostCookie])])
      if (secret) detail = detail.split(secret).join("[redacted]");
    return detail.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/g, "[fixture URL]")
      .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted token]").slice(0, 4000);
  }
  function invitation(value, pathname) {
    const url = new URL(value);
    assert.equal(url.origin, base.origin);
    assert.ok(!url.username && !url.password && !url.search && pathname.test(url.pathname));
    return url;
  }
  async function request(method, endpoint, body, cookie) {
    assert.ok(endpoint.startsWith("/api/") && !endpoint.startsWith("//"));
    const timeout = cleanupDeadline ? Math.min(5000, cleanupDeadline - Date.now()) : 5000;
    assert.ok(timeout > 0, "Owned cleanup exceeded its time budget");
    const response = await fetch(new URL(endpoint, base), {
      method, redirect: "error", signal: AbortSignal.timeout(timeout),
      headers: {
        Origin: base.origin,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { "Content-Type": "application/json", "X-Requested-With": "MeetingPlatform" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (cleanupDeadline) cleanupRequests.push({
      method, route: endpoint.replace(/^(\/api\/(?:schedules|meetings))\/[^/]+/, "$1/[owned]"),
      status: response.status,
    });
    return {
      status: response.status, data: await response.json(),
      cookie: response.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; "),
    };
  }
  function capture(promise, consume) {
    const task = promise.then(consume);
    pending.push(task);
    void task.catch(() => {});
    return task;
  }
  function response(page, method, endpoint) {
    return page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === endpoint);
  }
  async function focused(locator) {
    const deadline = Date.now() + 5000;
    do {
      if (await locator.evaluate(element => element === document.activeElement)) return;
      await delay(50, undefined, { signal: t.signal });
    } while (Date.now() < deadline);
    throw new Error("Expected control did not receive keyboard focus");
  }
  async function cleanup(item) {
    let step = "organizer session";
    try {
      const session = await request("POST", schedulePath(item, "/organizer-session"), { capability: item.capability });
      assert.equal(session.status, 200);
      step = "owned organizer state";
      const managed = await request("GET", schedulePath(item, "/organizer"), undefined, session.cookie);
      assert.equal(managed.status, 200);
      const schedule = managed.data.schedule;
      assert.equal(schedule.id, item.id);
      assert.equal(schedule.title, item.title);
      if (schedule.status === "scheduled") {
        step = "cancel owned unstarted schedule";
        const canceled = await request("POST", schedulePath(item, "/cancel"), { expectedRevision: schedule.revision }, session.cookie);
        assert.equal(canceled.status, 200);
        assert.equal(canceled.data.schedule.status, "canceled");
        return;
      }
      if (schedule.status === "canceled") return;
      assert.ok(["started", "ended"].includes(schedule.status));
      if (!item.code && schedule.liveGuestUrl) {
        item.code = invitation(schedule.liveGuestUrl, /^\/join\/[A-Z0-9]{6,48}$/).pathname.split("/")[2];
      }
      assert.ok(item.code, "Owned started meeting identity was not retained");
      step = "owned host state";
      let state = await request("GET", meetingPath(item, "/state"), undefined, item.hostCookie);
      if (state.status !== 200) {
        step = "recover owned host entry";
        const entered = await request("POST", schedulePath(item, "/host-entry"), {
          expectedRevision: schedule.revision, requestId: randomUUID(),
        }, session.cookie);
        assert.equal(entered.status, 200);
        const hostUrl = invitation(entered.data.hostUrl, /^\/host\/[A-Z0-9]{6,48}$/);
        assert.equal(hostUrl.pathname, `/host/${item.code}`);
        step = "exchange owned host entry";
        const host = await request("POST", meetingPath(item, "/host"), { token: hostUrl.hash.slice(1) });
        assert.equal(host.status, 200);
        item.hostCookie = host.cookie;
        step = "recovered owned host state";
        state = await request("GET", meetingPath(item, "/state"), undefined, item.hostCookie);
      }
      assert.equal(state.status, 200);
      assert.equal(state.data.meeting.code, item.code);
      assert.equal(state.data.meeting.title, item.title);
      assert.equal(state.data.me.role, "host");
      if (!state.data.meeting.ended || state.data.meeting.cleanupPending) {
        step = "end owned meeting";
        const ended = await request("POST", meetingPath(item, "/end"), {}, item.hostCookie);
        assert.ok([200, 202].includes(ended.status));
      }
      step = "confirm owned meeting ended and cleanup settled";
      const deadline = Date.now() + 10000;
      do {
        state = await request("GET", meetingPath(item, "/state"), undefined, item.hostCookie);
        assert.equal(state.status, 200);
        if (state.data.meeting?.ended && !state.data.meeting.cleanupPending) break;
        await delay(200);
      } while (Date.now() < deadline);
      assert.equal(state.data.meeting?.ended, true);
      assert.equal(state.data.meeting.cleanupPending, false);
    } catch (error) {
      throw new Error(`${step}: ${redacted(error)}`);
    }
  }
  t.after(async () => {
    const failures = { pendingResponses: [], browser: [], schedules: [] };
    const browserTeardown = { pageCloseErrors: [], pageCloseTimedOut: false, closeElapsedMs: 0 };
    for (const release of releases) release();
    // Retain real creation/start responses before closing their browser context.
    const settled = await Promise.race([
      Promise.allSettled(pending),
      delay(5000, null, { ref: false }),
    ]);
    if (!settled) failures.pendingResponses.push("response settlement exceeded 5 seconds");
    else for (const [index, result] of settled.entries())
      if (result.status === "rejected") failures.pendingResponses.push({ response: index + 1, error: redacted(result.reason) });
    try {
      if (browser) {
        // Release page-owned peer connections and routed sockets before closing Chromium.
        const pages = browser.contexts().flatMap(context => context.pages());
        const pagesClosed = await Promise.race([
          Promise.all(pages.map(async page => {
            try { await page.close({ runBeforeUnload: false }); }
            catch (error) { browserTeardown.pageCloseErrors.push(redacted(error)); }
          })).then(() => true),
          delay(5000, false, { ref: false }),
        ]);
        browserTeardown.pageCloseTimedOut = !pagesClosed;
        const closeStarted = Date.now();
        const closed = await Promise.race([browser.close().then(() => true), delay(35000, false, { ref: false })]);
        browserTeardown.closeElapsedMs = Date.now() - closeStarted;
        if (!closed) failures.browser.push("browser close exceeded 35 seconds");
      }
    } catch (error) { failures.browser.push(redacted(error)); }
    // Browser teardown has its own bounds; it must not consume the owned API cleanup budget.
    cleanupDeadline = Date.now() + 20000;
    for (const [index, item] of owned.entries()) {
      try { await cleanup(item); }
      catch (error) { failures.schedules.push({ schedule: index + 1, error: redacted(error) }); }
    }
    t.diagnostic(JSON.stringify({ cleanup: { ownedSchedules: owned.length, requests: cleanupRequests, browserTeardown, failures } }));
    assert.equal(failures.pendingResponses.length, 0, "Owned response settlement was not confirmed; see cleanup diagnostics");
    assert.equal(failures.browser.length, 0, "Browser closure was not confirmed; see cleanup diagnostics");
    assert.equal(failures.schedules.length, 0, "Owned schedule or meeting cleanup was not confirmed; see cleanup diagnostics");
    assert.equal(captureCalls, 0, "The UI attempted device or screen capture");
  });
  try {
    browser = await chromium.launch({
      executablePath: process.env.BROWSER_EXECUTABLE, headless: true,
      chromiumSandbox: true, args: ["--mute-audio"],
      env: Object.fromEntries(["PATH", "HOME", "LANG", "TMPDIR", "XDG_RUNTIME_DIR"]
        .filter(key => process.env[key]).map(key => [key, process.env[key]])),
    });
    async function context() {
      const context = await browser.newContext({ permissions: [], serviceWorkers: "block" });
      await context.exposeBinding("captureAttempt", () => { captureCalls++; });
      await context.addInitScript(() => {
        for (const name of ["getUserMedia", "getDisplayMedia"])
          if (navigator.mediaDevices) Object.defineProperty(navigator.mediaDevices, name, {
            value: async () => {
              await window.captureAttempt();
              throw new DOMException("Capture disabled for this test", "NotAllowedError");
            },
          });
        HTMLMediaElement.prototype.play = async function () { this.muted = true; };
      });
      await context.route("**/*", route => {
        const url = new URL(route.request().url());
        return url.origin === base.origin && !url.username && !url.password ? route.continue() : route.abort();
      });
      const socketOrigin = base.origin.replace(/^http/, "ws");
      await context.routeWebSocket(/.*/, route => {
        const url = new URL(route.url());
        if (url.origin === socketOrigin && !url.username && !url.password) return route.connectToServer();
        return route.close({ code: 1008, reason: "Outside fixture origin" });
      });
      context.setDefaultTimeout(10000);
      return context;
    }
    const hostContext = await context(), guestContext = await context();
    const host = await hostContext.newPage(), guest = await guestContext.newPage();
    const config = await request("GET", "/api/config");
    assert.equal(config.status, 200);
    assert.equal(config.data.edition, "self-hosted");
    assert.equal(new URL(config.data.meetingOrigin).origin, base.origin);
    assert.equal(new URL(config.data.portalOrigin).origin, base.origin);
    assert.equal(config.data.creationRequiresKey, true);
    async function create(page, title, expiredSoon = false) {
      await page.goto(base.href);
      await page.getByRole("button", { name: "Schedule meeting", exact: true }).click();
      await page.getByLabel("Meeting title", { exact: true }).fill(title);
      await page.getByLabel("Host name", { exact: true }).fill("Schedule host");
      await page.getByLabel("Meeting password", { exact: true }).fill(password);
      await page.getByLabel("Meeting type", { exact: true }).selectOption("meeting");
      await page.getByLabel("Time zone", { exact: true }).fill("UTC");
      await page.getByLabel("Creation key", { exact: true }).fill(creationKey);
      const start = Date.now() + (expiredSoon ? -1000 : 5000);
      await page.getByLabel("Start time", { exact: true }).fill(new Date(start).toISOString().slice(0, 19));
      await page.getByLabel("End time", { exact: true }).fill(new Date(start + (expiredSoon ? 6000 : 600000)).toISOString().slice(0, 19));
      const created = capture(response(page, "POST", "/api/schedules"), async r => {
        assert.equal(r.status(), 200);
        const data = await r.json();
        assert.match(data.schedule.id, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(data.schedule.mode, "meeting");
        const guestUrl = invitation(data.schedule.guestUrl, new RegExp(`^/scheduled/${data.schedule.id}$`));
        assert.equal(guestUrl.hash, "");
        const url = invitation(data.organizerUrl, new RegExp(`^/organize/${data.schedule.id}$`));
        assert.match(url.hash.slice(1), /^[A-Za-z0-9_-]{43}$/);
        const item = { id: data.schedule.id, capability: url.hash.slice(1), title, guestUrl: guestUrl.href, schedule: data.schedule };
        owned.push(item);
        return item;
      });
      await page.getByRole("button", { name: "Schedule meeting", exact: true }).click();
      const item = await created;
      await page.getByLabel("Guest link", { exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, "");
      assert.equal(await page.getByLabel("Guest link", { exact: true }).inputValue(), item.schedule.guestUrl);
      assert.equal(new URL(await page.getByLabel("Organizer link", { exact: true }).inputValue()).hash.slice(1), item.capability);
      return item;
    }
    stage = "schedule creation";
    const active = await create(host, `Scheduled call ${suffix}`);
    checks.push("normal creation retains a private organizer link and stable guest link");
    stage = "schedule edit";
    const editButton = host.getByRole("button", { name: "Edit schedule", exact: true });
    await editButton.focus();
    await host.keyboard.press("Enter");
    await focused(host.getByLabel("Meeting title", { exact: true }));
    const editedTitle = `Edited call ${suffix}`;
    await host.getByLabel("Meeting title", { exact: true }).fill(editedTitle);
    const edited = capture(response(host, "PATCH", schedulePath(active)), async r => {
      assert.equal(r.status(), 200);
      const data = await r.json();
      active.title = data.schedule.title;
      active.schedule = data.schedule;
      return data.schedule;
    });
    await host.getByRole("button", { name: "Save changes", exact: true }).click();
    assert.equal((await edited).title, editedTitle);
    assert.equal(active.schedule.guestUrl, active.guestUrl);
    await focused(editButton);
    assert.equal(await host.getByLabel("Guest link", { exact: true }).inputValue(), active.schedule.guestUrl);
    stage = "calendar download";
    const downloading = host.waitForEvent("download");
    await host.getByRole("link", { name: "Download calendar", exact: true }).click();
    const stream = await (await downloading).createReadStream();
    assert.ok(stream);
    let calendar = "";
    for await (const chunk of stream) { calendar += chunk.toString("utf8"); assert.ok(calendar.length < 65536); }
    const unfolded = calendar.replace(/\r\n[ \t]/g, "");
    assert.ok(unfolded.includes("BEGIN:VCALENDAR\r\n") && unfolded.includes("END:VCALENDAR\r\n"));
    assert.ok(unfolded.includes(`SUMMARY:${editedTitle}\r\n`));
    assert.ok(unfolded.includes("SEQUENCE:1\r\n"));
    assert.ok(unfolded.includes(`URL:${active.schedule.guestUrl}\r\n`));
    for (const secret of [password, creationKey, active.capability]) assert.ok(!calendar.includes(secret));
    assert.ok(!calendar.includes("/organize/") && !calendar.includes("/host/"));
    checks.push("edit keeps the guest alias and downloaded calendar contains the updated guest invitation only");
    stage = "pending guest after scheduled time";
    await guest.goto(active.schedule.guestUrl);
    await guest.getByRole("heading", { name: "Meeting has not started", exact: true }).waitFor();
    // The guest view may cancel its initial fetch when it remounts. Observe
    // actual subsequent polls and check the API clock on a completed request.
    const deadline = Date.now() + 15000;
    let stillPending;
    do {
      assert.ok(Date.now() < deadline, "Scheduled start time was never reached");
      await guest.waitForResponse(r => new URL(r.url()).pathname === schedulePath(active) && r.status() === 200,
        { timeout: Math.max(1, deadline - Date.now()) });
      const current = await request("GET", schedulePath(active));
      assert.equal(current.status, 200);
      stillPending = current.data.schedule;
    } while (Date.parse(stillPending.serverTime) < Date.parse(active.schedule.startsAt));
    assert.ok(Date.parse(stillPending.serverTime) >= Date.parse(active.schedule.startsAt));
    assert.equal(stillPending.status, "scheduled");
    assert.equal(stillPending.liveGuestUrl, null);
    await guest.waitForResponse(r => new URL(r.url()).pathname === schedulePath(active) && r.status() === 200);
    assert.equal(await guest.getByRole("heading", { name: "Meeting has not started", exact: true }).count(), 1);
    assert.equal(await guest.getByLabel("Display name", { exact: true }).count(), 0);
    if (outputDirectory) await guest.screenshot({
      path: path.join(outputDirectory, "schedule-pending.png"), fullPage: false,
      mask: [guest.locator('input[type="password"]')], timeout: 5000,
    });
    checks.push("passing the scheduled time does not start the meeting or admit guests");
    stage = "separate schedule cancellation";
    const canceledPage = await hostContext.newPage();
    const canceled = await create(canceledPage, `Canceled call ${suffix}`);
    const cancelButton = canceledPage.getByRole("button", { name: "Cancel meeting", exact: true });
    const confirmButton = canceledPage.getByRole("button", { name: "Confirm cancellation", exact: true });
    await cancelButton.focus();
    await canceledPage.keyboard.press("Enter");
    await focused(confirmButton);
    await canceledPage.getByRole("button", { name: "Keep current state", exact: true }).click();
    await focused(cancelButton);
    await cancelButton.click();
    await focused(confirmButton);
    const canceling = response(canceledPage, "POST", schedulePath(canceled, "/cancel"));
    await confirmButton.click();
    assert.equal((await canceling).status(), 200);
    const canceledGuest = await guestContext.newPage();
    await canceledGuest.goto(canceled.schedule.guestUrl);
    await canceledGuest.getByRole("heading", { name: "Meeting canceled", exact: true }).waitFor();
    assert.equal(await canceledGuest.getByLabel("Display name", { exact: true }).count(), 0);
    checks.push("edit and cancellation preserve keyboard focus; canceled schedule exposes no guest admission form");
    stage = "expired unstarted schedule";
    const expiredPage = await hostContext.newPage();
    await create(expiredPage, `Expired call ${suffix}`, true);
    await expiredPage.getByText("The scheduled time has ended. Edit the schedule to choose a new time.", { exact: true }).waitFor({ timeout: 15000 });
    await expiredPage.getByRole("button", { name: "Edit schedule", exact: true }).waitFor();
    assert.equal(await expiredPage.getByRole("button", { name: "Start meeting", exact: true }).count(), 0);
    checks.push("expired unstarted schedule offers editing and explains its closed start window");
    stage = "late Start response after leaving organizer";
    const startUrl = new URL(schedulePath(active, "/start"), base).href;
    let releaseStart, ready, rejected, finished, routeError;
    let navigatedAway = false, routeStarted = false, deliveredStart = false, startAborted = false, hostHandoffs = 0;
    const released = new Promise(resolve => { releaseStart = resolve; });
    const reachedServer = capture(new Promise((resolve, reject) => { ready = resolve; rejected = reject; }), value => value);
    const routeFinished = new Promise(resolve => { finished = resolve; });
    releases.push(releaseStart);
    const handoff = request => {
      if (request.method() === "POST" && /^\/api\/meetings\/[A-Z0-9]{6,48}\/host$/.test(new URL(request.url()).pathname)) hostHandoffs++;
    };
    const aborted = request => {
      if (request.url() === startUrl && request.failure()?.errorText === "net::ERR_ABORTED") startAborted = true;
    };
    const holdStart = async route => {
      routeStarted = true;
      pending.push(routeFinished);
      try {
        // Forward the real request once; only delivery of its real response is held.
        const actual = await route.fetch({ timeout: 5000, maxRedirects: 0 });
        assert.equal(actual.status(), 200);
        const data = await actual.json();
        const url = invitation(data.hostUrl, /^\/host\/[A-Z0-9]{6,48}$/);
        active.code = url.pathname.split("/")[2];
        ready(data);
        await Promise.race([released, delay(10000, undefined, { ref: false }).then(() => { throw new Error("Held Start response exceeded its deadline"); })]);
        try { await route.fulfill({ response: actual }); deliveredStart = true; }
        catch (error) {
          if (!navigatedAway || (!startAborted && route.request().failure()?.errorText !== "net::ERR_ABORTED")) throw error;
          startAborted = true;
        }
      } catch (error) {
        routeError = error;
        rejected(error);
        await route.abort().catch(() => {});
      } finally { finished(); }
    };
    host.on("request", handoff);
    host.on("requestfailed", aborted);
    await host.route(startUrl, holdStart, { times: 1 });
    try {
      await host.getByRole("button", { name: "Start meeting", exact: true }).click();
      const started = await Promise.race([reachedServer, delay(7000, undefined, { ref: false }).then(() => { throw new Error("Start did not reach the server"); })]);
      assert.equal(started.schedule.status, "started");
      await host.getByRole("button", { name: "Control panel", exact: true }).click();
      await host.getByRole("button", { name: "Schedule meeting", exact: true }).waitFor();
      navigatedAway = true;
      releaseStart();
      await Promise.race([routeFinished, delay(5000, undefined, { ref: false }).then(() => { throw new Error("Held Start route did not finish"); })]);
      if (routeError) throw routeError;
      assert.ok(deliveredStart || startAborted);
      // Observe a short negative window after real response delivery/abort settles.
      await delay(1500, undefined, { signal: t.signal });
      assert.equal(hostHandoffs, 0);
      assert.equal(new URL(host.url()).pathname, "/");
      checks.push("a late successful Start response cannot force host entry after leaving the organizer");
    } finally {
      releaseStart();
      await host.unroute(startUrl, holdStart);
      if (routeStarted) await Promise.race([routeFinished, delay(5000, undefined, { ref: false })]);
      host.off("request", handoff);
      host.off("requestfailed", aborted);
    }
    stage = "explicit host entry after Start";
    await host.goto(new URL(`/organize/${active.id}`, base).href);
    await host.getByRole("button", { name: "Open as host", exact: true }).click();
    await focused(host.getByRole("button", { name: "Continue as host", exact: true }));
    const entering = capture(response(host, "POST", schedulePath(active, "/host-entry")), async r => {
      assert.equal(r.status(), 200);
      const data = await r.json();
      assert.equal(invitation(data.hostUrl, /^\/host\/[A-Z0-9]{6,48}$/).pathname, `/host/${active.code}`);
    });
    const hostSession = capture(host.waitForResponse(r =>
      r.request().method() === "POST" && /^\/api\/meetings\/[A-Z0-9]{6,48}\/host$/.test(new URL(r.url()).pathname)), async r => {
      active.hostCookie = (await r.headerValues("set-cookie")).map(value => value.split(";", 1)[0]).join("; ");
      assert.equal(r.status(), 200);
      assert.ok(active.hostCookie);
    });
    await host.getByRole("button", { name: "Continue as host", exact: true }).click();
    await entering;
    await hostSession;
    await host.getByRole("button", { name: "Leave meeting", exact: true }).waitFor();
    stage = "ordinary guest admission";
    await guest.getByLabel("Display name", { exact: true }).fill(guestName);
    await guest.getByLabel("Meeting password", { exact: true }).fill(password);
    await guest.getByRole("button", { name: "Request to join", exact: true }).click();
    await guest.getByText("The host will admit you when the meeting is ready.", { exact: true }).waitFor();
    await host.getByRole("button", { name: "More", exact: true }).click();
    await host.getByRole("button", { name: "Participants", exact: true }).click();
    await host.locator(".participant-row").filter({ hasText: guestName }).getByRole("button", { name: "Admit", exact: true }).click();
    await guest.getByRole("button", { name: "Leave meeting", exact: true }).waitFor();
    const state = await guest.evaluate(async endpoint => {
      const r = await fetch(endpoint);
      return { status: r.status, data: await r.json() };
    }, meetingPath(active, "/state"));
    assert.equal(state.status, 200);
    assert.equal(state.data.me.status, "admitted");
    assert.equal(state.data.me.role, "participant");
    assert.equal(state.data.me.moderator, false);
    assert.equal(captureCalls, 0);
    // This UI fixture publishes the API without ICE or TURN ports. Assert admission
    // here; transport coverage uses the local media-controls.mjs and browser-turn.mjs fixtures.
    if (outputDirectory) await guest.screenshot({
      path: path.join(outputDirectory, "schedule-admitted.png"), fullPage: false,
      mask: [guest.locator('input[type="password"]')], timeout: 5000,
    });
    checks.push("explicit host Start leads to normal lobby admission with ordinary guest role and no capture");
    t.diagnostic(JSON.stringify({ browser: browser.version(), checks, captureCalls }));
  } catch (error) {
    t.diagnostic(JSON.stringify({ stage, browser: browser?.version(), checks, captureCalls }));
    throw new Error(`Browser scheduling regression failed during ${stage}: ${redacted(error)}`);
  }
});
