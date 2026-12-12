import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createPortProbe } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";
import { blockCapture, engine, launchBrowser } from "./test-browser.mjs";

delete process.env.DEBUG;
delete process.env.PWDEBUG;
const root = fileURLToPath(new URL("../..", import.meta.url));
const output = process.env.SCHEDULING_CONTROLS_OUTPUT;
if (output) assert.ok(path.isAbsolute(output));

async function loopbackPort() {
  const probe = createPortProbe();
  try {
    await new Promise((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", resolve);
    });
    return probe.address().port;
  } finally {
    if (probe.listening)
      await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  }
}

function ownedFsModule(url, base) {
  if (url.origin !== base || !url.pathname.startsWith("/@fs/")) return false;
  const file = path.resolve(decodeURIComponent(url.pathname.slice(4)));
  return file.startsWith(path.join(root, "node_modules") + path.sep);
}
const preflightBase = "http://127.0.0.1:5173";
const preflightCases = [
  ["owned Vite module", `${preflightBase}/@fs${path.join(root, "node_modules/vite/dist/client/env.mjs")}`, true],
  ["sibling directory prefix", `${preflightBase}/@fs${path.join(root, "node_modules-other/vite/dist/client/env.mjs")}`, false],
  ["encoded traversal outside", `${preflightBase}/@fs${path.join(root, "node_modules")}/%2e%2e%2f..%2foutside.mjs`, false],
  ["external origin", `https://example.invalid/@fs${path.join(root, "node_modules/vite/dist/client/env.mjs")}`, false],
];
for (const [name, value, expected] of preflightCases) {
  assert.equal(ownedFsModule(new URL(value), preflightBase), expected, name);
  if (process.env.SCHEDULING_CONTROLS_PREFLIGHT === "1") console.log(`${name}: ${expected ? "allow" : "deny"}`);
}

test("scheduling controls have exact labels and keyboard focus", { skip: process.env.SCHEDULING_CONTROLS_PREFLIGHT === "1", timeout: Math.min(90000, Number(process.env.SCHEDULING_CONTROLS_TIMEOUT_MS) || 90000) }, async (t) => {
  const report = { startedAt: new Date().toISOString(), pid: process.pid, scope: "Rendered current UI with synthetic intercepted API only; no service/auth/media proof", checks: [], inventories: [], blockedRequests: [], errors: [] };
  let server, browser, context, page, stage = "startup", base;
  const records = new Map();
  const apiCounts = {};
  let counter = 0;
  const capability = "synthetic_control_capability_not_real_authority_000";
  const now = () => new Date().toISOString();
  function managed(record) {
    const inWindow = Date.now() >= Date.parse(record.startsAt) && Date.now() < Date.parse(record.endsAt);
    return { ...record, serverTime: now(), hostName: "Synthetic host", organizerExpiresAt: new Date(Date.parse(record.endsAt) + 30 * 86400000).toISOString(), canEdit: record.status === "scheduled", canCancel: record.status === "scheduled", canStart: record.status === "scheduled" && inWindow, canEnterHost: record.status === "started" };
  }
  function record(input, status = "scheduled") {
    const id = `synthetic_control_${++counter}`;
    const value = { id, title: input.title, mode: input.mode || "meeting", startsAt: new Date(input.startsAt).toISOString(), endsAt: new Date(input.endsAt).toISOString(), timeZone: input.timeZone || "UTC", status, revision: 1, serverTime: now(), guestUrl: `${base}/scheduled/${id}`, calendarUrl: `${base}/api/schedules/${id}/calendar.ics`, liveGuestUrl: null };
    records.set(id, value); return value;
  }
  async function inventory(label) {
    report.inventories.push({ stage: label, controls: await page.locator("input, select, button, a").evaluateAll(elements => elements.map(element => ({ tag: element.tagName.toLowerCase(), type: element.getAttribute("type"), name: element.getAttribute("aria-label") || (element.labels ? [...element.labels].map(label => label.textContent.trim()).join(" ") : element.textContent.trim()), readonly: !!element.readOnly, disabled: !!element.disabled, focused: element === document.activeElement }))) });
  }
  async function focused(locator) {
    await locator.waitFor();
    await page.waitForFunction(element => element === document.activeElement, await locator.elementHandle(), { timeout: 5000 });
  }
  function label(name) { return page.getByLabel(name, { exact: true }); }
  function button(name) { return page.getByRole("button", { name, exact: true }); }
  report.cleanupErrors = [];
  const closures = new Map();
  async function closeOwned() {
    // Closing the browser concurrently can tear down the context's protocol
    // connection before it acknowledges its own close.
    for (const [name, resource] of [["context", context], ["browser", browser], ["server", server]]) {
      if (!resource) continue;
      if (!closures.has(resource)) closures.set(resource, (async () => {
        let timer;
        try {
          await Promise.race([
            resource.close(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Close timed out")), name === "browser" ? 35000 : 5000); }),
          ]);
          report[`${name}Closed`] = name !== "server" || !resource.httpServer?.listening;
          if (!report[`${name}Closed`]) report.cleanupErrors.push(name);
        } catch { report.cleanupErrors.push(name); }
        finally { clearTimeout(timer); }
      })());
      await closures.get(resource);
    }
  }
  const abort = () => { void closeOwned().catch(() => { report.cleanupErrors.push("abort cleanup"); }); };
  t.signal.addEventListener("abort", abort, { once: true });
  async function checkAbort() {
    if (t.signal.aborted) { await closeOwned(); t.signal.throwIfAborted(); }
  }
  t.after(async () => {
    await closeOwned();
    t.signal.removeEventListener("abort", abort);
    if (report.cleanupErrors.length) report.passed = false;
    report.finishedAt = new Date().toISOString();
    if (output) { await mkdir(output, { recursive: true }); await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2) + "\n"); }
    assert.deepEqual(report.cleanupErrors, [], "Owned browser/server cleanup must complete");
  });
  try {
    stage = "Vite startup";
    const port = await loopbackPort();
    await checkAbort();
    server = await createServer({ root: path.join(root, "apps/web"), configFile: path.join(root, "apps/web/vite.config.ts"), logLevel: "silent", server: { host: "127.0.0.1", port, strictPort: true } });
    await checkAbort();
    await server.listen();
    await checkAbort();
    base = `http://127.0.0.1:${server.httpServer.address().port}`;
    report.base = base;
    report.sourceHashes = Object.fromEntries(await Promise.all(["apps/web/src/main.tsx", "apps/web/src/scheduling.tsx", "apps/web/src/scheduling.css", "apps/web/src/schedule-time.ts"].map(async file => [file, createHash("sha256").update(await readFile(path.join(root, file))).digest("hex")])));
    report.driverVersion = JSON.parse(await readFile(new URL("./node_modules/playwright-core/package.json", import.meta.url))).version;
    browser = await launchBrowser();
    await checkAbort();
    report.engine = engine;
    report.browserVersion = browser.version();
    context = await browser.newContext({ permissions: [], serviceWorkers: "block" });
    await checkAbort();
    await blockCapture(context, () => report.errors.push("Unexpected device request"));
    await context.route("**/*", async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== base) { report.blockedRequests.push({ method: request.method(), path: url.pathname }); return route.abort(); }
      const pathname = url.pathname;
      if (pathname.startsWith("/api/")) {
        const key = `${request.method()} ${pathname}`; apiCounts[key] = (apiCounts[key] || 0) + 1;
        const fulfill = (data, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
        if (pathname === "/api/config" && request.method() === "GET") return fulfill({ edition: "self-hosted", brandName: "Control inspection", mediaAvailable: false, recordingAvailable: false, phoneAvailable: false, creationRequiresKey: true, portalOrigin: base, meetingOrigin: base });
        if (pathname === "/api/schedules" && request.method() === "POST") {
          const item = record(request.postDataJSON());
          return fulfill({ schedule: managed(item), organizerUrl: `${base}/organize/${item.id}#${capability}` });
        }
        const match = /^\/api\/schedules\/(synthetic_control_\d+)(\/organizer-session|\/organizer|\/cancel|\/calendar\.ics)?$/.exec(pathname);
        const item = match && records.get(match[1]);
        if (item) {
          if (match[2] === "/organizer-session" && request.method() === "POST") return fulfill({ ok: true });
          if (request.method() === "PATCH" && !match[2]) { const input = request.postDataJSON(); Object.assign(item, { title: input.title, startsAt: new Date(input.startsAt).toISOString(), endsAt: new Date(input.endsAt).toISOString(), timeZone: input.timeZone, revision: item.revision + 1 }); return fulfill({ schedule: managed(item) }); }
          if (request.method() === "GET" && match[2] === "/organizer") return fulfill({ schedule: managed(item) });
          if (request.method() === "GET" && !match[2]) return fulfill({ schedule: { ...item, serverTime: now() } });
        }
        report.blockedRequests.push({ method: request.method(), path: pathname }); return route.abort();
      }
      const navigation = request.isNavigationRequest() && (/^\/(?:schedule|organize\/synthetic_control_\d+|scheduled\/synthetic_control_\d+)?$/.test(pathname));
      const module = pathname.startsWith("/src/") || pathname.startsWith("/node_modules/.vite/") || pathname.startsWith("/@vite/") || pathname === "/@react-refresh" || pathname.startsWith("/@id/");
      if (navigation || module || ownedFsModule(url, base) || pathname === "/favicon.svg") return route.continue();
      report.blockedRequests.push({ method: request.method(), path: pathname }); return route.abort();
    });
    await context.routeWebSocket(/.*/, route => {
      const url = new URL(route.url());
      if (url.origin === base.replace(/^http/, "ws") && url.pathname === "/") return route.connectToServer();
      report.blockedRequests.push({ method: "WS", path: url.pathname }); return route.close();
    });
    page = await context.newPage(); page.setDefaultTimeout(8000);
    page.on("pageerror", error => report.errors.push(error.message));
    stage = "initial Vite navigation";
    await page.goto(base, { waitUntil: "domcontentloaded", timeout: 20000 });
    stage = "create controls";
    await button("Schedule meeting").click();
    for (const name of ["Meeting title", "Host name", "Meeting password", "Time zone", "Creation key", "Start time", "End time"]) assert.equal(await label(name).count(), 1, name);
    await label("Meeting type").selectOption("meeting");
    await inventory(stage);
    await label("Meeting title").fill("Synthetic schedule"); await label("Host name").fill("Synthetic host"); await label("Meeting password").fill("synthetic-only"); await label("Creation key").fill("synthetic-input-not-an-actual-creation-key"); await label("Time zone").fill("UTC");
    await label("Start time").fill(new Date(Date.now() + 3600000).toISOString().slice(0, 19)); await label("End time").fill(new Date(Date.now() + 7200000).toISOString().slice(0, 19));
    await button("Schedule meeting").click();
    stage = "link controls";
    await label("Guest link").waitFor(); await label("Organizer link").waitFor();
    for (const name of ["Guest link", "Organizer link"]) assert.equal(await label(name).evaluate(element => element.readOnly && element.labels.length === 1 && element.labels[0].control === element), true);
    assert.equal(await label("Organizer link").getAttribute("type"), "password");
    for (const name of ["Copy guest link", "Copy organizer link"]) assert.equal(await button(name).evaluate(element => element.closest("label") === null), true);
    assert.equal(await page.getByRole("link", { name: "Download calendar", exact: true }).count(), 1);
    assert.equal(new URL(page.url()).hash, ""); await inventory(stage);
    stage = "edit and save focus";
    await button("Edit schedule").focus(); await page.keyboard.press("Enter"); await focused(label("Meeting title"));
    await label("Meeting title").fill("Edited synthetic schedule"); await label("Start time").fill(new Date(Date.now() - 5000).toISOString().slice(0, 19));
    await button("Save changes").click(); await focused(button("Edit schedule"));
    assert.equal(await button("Start meeting").count(), 1);
    await button("Edit schedule").click(); await focused(label("Meeting title")); await button("Cancel").click(); await focused(button("Edit schedule"));
    stage = "cancellation focus";
    await button("Cancel meeting").click(); await focused(button("Confirm cancellation")); await button("Keep current state").click(); await focused(button("Cancel meeting")); await inventory(stage);
    stage = "host reentry focus";
    const first = [...records.values()][0]; first.status = "started"; first.revision++; first.liveGuestUrl = `${base}/join/SYNTHETICLIVE123`;
    await page.reload(); await button("Open as host").click(); await focused(button("Continue as host")); await button("Keep current state").click(); await focused(button("Open as host")); await inventory(stage);
    stage = "transient organizer exchange failure";
    const sessionURL = base + "/api/schedules/" + first.id + "/organizer-session";
    const temporaryOutage = async (route) =>
      route.fulfill({ status: 503, json: { error: "Temporary outage" } });
    await page.route(sessionURL, temporaryOutage);
    await page.goto(base);
    await page.goto(base + "/organize/" + first.id + "#" + capability);
    await page.getByText("Temporary outage", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, "");
    assert.equal(await button("Recover organizer access").count(), 0);
    await page.unroute(sessionURL, temporaryOutage);
    await button("Try again").click();
    await button("Open as host").waitFor();
    assert.equal(new URL(page.url()).hash, "");
    report.checks.push("A temporary exchange failure can be retried without replacing the organizer link");
    stage = "expired organizer session";
    const organizerPath = "/api/schedules/" + first.id + "/organizer";
    await page.clock.install();
    let denied = 0;
    await page.route(base + organizerPath, (route) => {
      denied++;
      return route.fulfill({ status: 401, json: { error: "Session expired" } });
    });
    await page.reload();
    await page.getByRole("heading", { name: "Recover organizer access" }).waitFor();
    const requestsAtExpiry = denied;
    assert.ok(requestsAtExpiry > 0);
    await page.clock.fastForward(15000);
    assert.equal(await button("Open as host").count(), 0);
    assert.equal(denied, requestsAtExpiry, "An expired session must stop polling");
    report.checks.push("Expired organizer session stops polling and offers recovery");
    stage = "recover through temporary session outage";
    await page.unroute(base + organizerPath);
    const replacement = capability + "_replacement";
    let rotations = 0;
    await page.route(base + "/api/admin/session", route => route.fulfill({ json: { ok: true } }));
    await page.route(base + "/api/admin/schedules/" + first.id + "/recover", route => {
      rotations++;
      return route.fulfill({ json: {
        schedule: managed(first), organizerUrl: base + "/organize/" + first.id + "#" + replacement,
      } });
    });
    await page.route(sessionURL, temporaryOutage);
    await label("Creation key").fill("synthetic-test-key");
    await button("Recover organizer access").click();
    await page.getByText("Temporary outage", { exact: true }).waitFor();
    assert.ok((await label("Organizer link").inputValue()).endsWith("#" + replacement));
    await page.unroute(sessionURL, temporaryOutage);
    let exchangedReplacement = false;
    await page.route(sessionURL, route => {
      exchangedReplacement = route.request().postDataJSON().capability === replacement;
      return route.fulfill({ json: { ok: exchangedReplacement } });
    });
    await button("Try again").click();
    await button("Open as host").waitFor();
    assert.equal(rotations, 1);
    assert.equal(exchangedReplacement, true);
    report.checks.push("Recovery retries the new link without rotating it again");
    stage = "public alias states";
    const pending = record({ title: "Pending synthetic schedule", startsAt: new Date(Date.now() + 3600000), endsAt: new Date(Date.now() + 7200000) });
    await page.goto(pending.guestUrl); await page.getByRole("heading", { name: "Meeting has not started", exact: true }).waitFor();
    const canceled = record({ title: "Canceled synthetic schedule", startsAt: pending.startsAt, endsAt: pending.endsAt }, "canceled");
    await page.goto(canceled.guestUrl); await page.getByRole("heading", { name: "Meeting canceled", exact: true }).waitFor(); await inventory(stage);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.blockedRequests, []);
    report.checks.push("Exact creation/mode/link names", "Readonly link association with separate Copy buttons", "Edit/save/cancel focus", "Cancellation and host-confirmation focus", "Public pending/canceled headings");
    report.passed = true;
  } catch (error) {
    report.passed = false; report.failedStage = stage; report.failure = error.message;
    if (page && output) { await mkdir(output, { recursive: true }); await page.screenshot({ path: path.join(output, "failure.png"), fullPage: true, timeout: 5000 }).catch(() => {}); }
    throw error;
  } finally { report.apiCounts = apiCounts; }
});
