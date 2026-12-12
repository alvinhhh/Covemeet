import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

delete process.env.DEBUG;
delete process.env.PWDEBUG;
const { chromium } = await import("playwright-core");
process.umask(0o077);
const root = fileURLToPath(new URL("../..", import.meta.url));
const configPath = process.env.BROWSER_TRANSPORT_FIXTURE;
assert.ok(
  configPath && path.isAbsolute(configPath),
  "Run scripts/browser-transport-test.mjs",
);
assert.equal(
  path.dirname(path.dirname(configPath)),
  path.join(root, "runtime"),
);
assert.equal((await stat(configPath)).mode & 0o777, 0o600);
assert.equal((await stat(path.dirname(configPath))).mode & 0o777, 0o700);
const fixture = JSON.parse(await readFile(configPath, "utf8"));
assert.match(fixture.project, /^covemeet-browser-transport-[a-f0-9]{12}$/);
assert.equal(
  fixture.output,
  path.join(root, "test-results/browser-transport", fixture.project),
);
const base = new URL(fixture.base);
assert.equal(base.hostname, "127.0.0.1");
assert.equal(base.protocol, "http:");
assert.ok(
  !base.username &&
    !base.password &&
    !base.search &&
    !base.hash &&
    base.pathname === "/",
);
const suffix = randomBytes(6).toString("hex"),
  password = randomBytes(18).toString("hex");
const hostName = "Transport host",
  guestName = "Transport guest",
  title = `Transport ${suffix}`;
const report = {
  passed: false,
  checks: [],
  samples: {},
  safety: {},
  cleanup: {},
  stage: "startup",
};
let browser, owned, hostCookie, host, guest, cleanupDeadline;
const secrets = [fixture.creationKey, password];
const clean = (value) => {
  let text = String(value?.message ?? value);
  for (const secret of secrets)
    if (secret) text = text.split(secret).join("[redacted]");
  return text
    .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/g, "[fixture URL]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted token]")
    .slice(0, 5000);
};
const save = () =>
  writeFile(
    `${fixture.output}/browser-result.json`,
    JSON.stringify(report, null, 2) + "\n",
    { mode: 0o600 },
  );
async function request(method, tail, body, cookie) {
  const r = await fetch(new URL(tail, base), {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(
      cleanupDeadline
        ? Math.max(1, Math.min(5000, cleanupDeadline - Date.now()))
        : 5000,
    ),
    headers: {
      Origin: base.origin,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body
        ? {
            "Content-Type": "application/json",
            "X-Requested-With": "MeetingPlatform",
          }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: r.status,
    data: await r.json(),
    cookie: r.headers
      .getSetCookie()
      .map((v) => v.split(";", 1)[0])
      .join("; "),
  };
}
const endpoint = (tail) => `/api/meetings/${owned.code}${tail}`;
async function waitFor(check, message, ms = 18000) {
  const end = Date.now() + ms;
  do {
    const value = await check();
    if (value) return value;
    await delay(200);
  } while (Date.now() < end);
  throw new Error(message);
}
async function context() {
  const context = await browser.newContext({
    permissions: [],
    serviceWorkers: "block",
    viewport: { width: 1440, height: 1000 },
  });
  await context.addInitScript(
    ({ turnPort }) => {
      const peers = new Set(),
        sources = [],
        state = {
          syntheticVideoRequests: 0,
          syntheticAudioRequests: 0,
          syntheticScreenRequests: 0,
          physicalDeviceCalls: 0,
          relayConfigurations: 0,
          issuedRelayUrls: 0,
        };
      const NativePeer = window.RTCPeerConnection;
      function relayOnly(config = {}) {
        const iceServers = (config.iceServers ?? [])
          .map((server) => ({
            ...server,
            urls: (Array.isArray(server.urls)
              ? server.urls
              : [server.urls]
            ).filter(
              (url) => url === `turn:127.0.0.1:${turnPort}?transport=udp`,
            ),
          }))
          .filter((server) => server.urls.length);
        state.relayConfigurations++;
        state.issuedRelayUrls += iceServers.reduce(
          (count, server) => count + server.urls.length,
          0,
        );
        return { ...config, iceTransportPolicy: "relay", iceServers };
      }
      // Reuse the existing browser-turn fixture's native-boundary relay restriction.
      window.RTCPeerConnection = class extends NativePeer {
        constructor(config, constraints) {
          super(relayOnly(config), constraints);
          peers.add(this);
        }
        setConfiguration(config) {
          super.setConfiguration(relayOnly(config));
        }
      };
      const media = navigator.mediaDevices;
      Object.defineProperty(media, "enumerateDevices", {
        value: async () => [
          {
            kind: "videoinput",
            deviceId: "synthetic-camera",
            groupId: "synthetic",
            label: "Synthetic camera",
            toJSON() {
              return { ...this };
            },
          },
          {
            kind: "audioinput",
            deviceId: "synthetic-microphone",
            groupId: "synthetic",
            label: "Synthetic microphone",
            toJSON() {
              return { ...this };
            },
          },
        ],
      });
      function canvasTrack(width, height) {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const draw = canvas.getContext("2d");
        let frame = 0;
        const render = () => {
          draw.fillStyle = `rgb(${++frame % 255},80,140)`;
          draw.fillRect(0, 0, width, height);
          draw.fillStyle = "white";
          draw.fillRect((frame * 7) % (width - 40), 50, 40, 60);
        };
        render();
        const timer = setInterval(render, 100);
        const track = canvas.captureStream(10).getVideoTracks()[0];
        sources.push(() => { clearInterval(timer); track.stop(); });
        return track;
      }
      Object.defineProperty(media, "getUserMedia", {
        writable: true,
        value: async (constraints) => {
          const tracks = [];
          if (constraints.video) {
            state.syntheticVideoRequests++;
            tracks.push(canvasTrack(320, 180));
          }
          if (constraints.audio) {
            state.syntheticAudioRequests++;
            const audio = new AudioContext(),
              oscillator = audio.createOscillator(),
              gain = audio.createGain();
            const destination = audio.createMediaStreamDestination();
            oscillator.frequency.value = 220;
            gain.gain.value = 0.15;
            // No connection to AudioContext.destination or any speaker output exists.
            oscillator.connect(gain).connect(destination);
            oscillator.start();
            await audio.resume();
            tracks.push(...destination.stream.getAudioTracks());
            sources.push(() => {
              oscillator.stop();
              destination.stream.getTracks().forEach((t) => t.stop());
              void audio.close();
            });
          }
          if (!tracks.length)
            throw new DOMException(
              "Only explicit synthetic tracks are available",
              "NotAllowedError",
            );
          return new MediaStream(tracks);
        },
      });
      Object.defineProperty(media, "getDisplayMedia", {
        value: async () => {
          state.syntheticScreenRequests++;
          return new MediaStream([canvasTrack(640, 360)]);
        },
      });
      const muted = Object.getOwnPropertyDescriptor(
        HTMLMediaElement.prototype,
        "muted",
      );
      const volume = Object.getOwnPropertyDescriptor(
        HTMLMediaElement.prototype,
        "volume",
      );
      Object.defineProperty(HTMLMediaElement.prototype, "muted", {
        configurable: true,
        get() {
          return true;
        },
        set() {
          muted.set.call(this, true);
        },
      });
      Object.defineProperty(HTMLMediaElement.prototype, "volume", {
        configurable: true,
        get() {
          return 0;
        },
        set() {
          volume.set.call(this, 0);
        },
      });
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        muted.set.call(this, true);
        volume.set.call(this, 0);
        return play.call(this);
      };
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (destination, ...args) {
        if (destination instanceof AudioDestinationNode) return destination;
        return connect.call(this, destination, ...args);
      };
      window.syntheticTransport = {
        state,
        stop() {
          for (const stop of sources) stop();
          for (const peer of peers) peer.close();
        },
        async sample() {
          const result = {
            outVideoBytes: 0,
            inVideoBytes: 0,
            framesEncoded: 0,
            framesDecoded: 0,
            outAudioBytes: 0,
            inAudioBytes: 0,
            routes: [],
            renderedVideos: 0,
          };
          for (const peer of peers) {
            if (peer.connectionState === "closed") continue;
            const stats = await peer.getStats();
            for (const row of stats.values()) {
              const kind = row.kind ?? row.mediaType;
              if (row.type === "outbound-rtp" && kind === "video") {
                result.outVideoBytes += row.bytesSent ?? 0;
                result.framesEncoded += row.framesEncoded ?? 0;
              }
              if (row.type === "inbound-rtp" && kind === "video") {
                result.inVideoBytes += row.bytesReceived ?? 0;
                result.framesDecoded += row.framesDecoded ?? 0;
              }
              if (row.type === "outbound-rtp" && kind === "audio")
                result.outAudioBytes += row.bytesSent ?? 0;
              if (row.type === "inbound-rtp" && kind === "audio")
                result.inAudioBytes += row.bytesReceived ?? 0;
              if (row.type === "transport" && row.dtlsState === "connected") {
                const pair = stats.get(row.selectedCandidatePairId),
                  candidate = stats.get(pair?.localCandidateId);
                if (candidate)
                  result.routes.push({
                    candidateType: candidate.candidateType,
                    relayProtocol: candidate.relayProtocol,
                    dtlsState: row.dtlsState,
                    dtlsCipher: row.dtlsCipher ?? null,
                    srtpCipher: row.srtpCipher ?? null,
                  });
              }
            }
          }
          result.renderedVideos = [
            ...document.querySelectorAll("video"),
          ].filter(
            (video) => video.videoWidth > 0 && video.readyState >= 2,
          ).length;
          return result;
        },
      };
    },
    { turnPort: fixture.turnPort },
  );
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.origin === base.origin && !url.username && !url.password
      ? route.continue()
      : route.abort();
  });
  await context.routeWebSocket(/.*/, (route) => {
    const url = new URL(route.url());
    return url.origin === base.origin.replace(/^http/, "ws") &&
      !url.username &&
      !url.password
      ? route.connectToServer()
      : route.close({ code: 1008, reason: "Outside fixture" });
  });
  context.setDefaultTimeout(12000);
  return context;
}
async function screenshot(page, name) {
  await page.screenshot({
    path: path.join(fixture.output, name),
    fullPage: false,
    mask: [
      page.locator('input[type="password"]'),
      page.locator("input[readonly]"),
    ],
    timeout: 5000,
  });
}
async function connected(page, role) {
  const started = Date.now();
  try {
    await page
      .locator(".connection-label span.connected")
      .waitFor({ timeout: 45000 });
    (report.readiness ??= []).push({
      role,
      milliseconds: Date.now() - started,
      label: clean(
        (await page.locator(".connection-label").allTextContents()).join(" "),
      ),
    });
  } catch (error) {
    (report.readinessFailures ??= []).push({
      role,
      milliseconds: Date.now() - started,
      label: clean(
        (await page.locator(".connection-label").allTextContents()).join(" "),
      ),
      sample: await page
        .evaluate(() => window.syntheticTransport?.sample())
        .catch(() => null),
      error: clean(error),
    });
    throw new Error(
      `${role} did not show the Connected indicator over loopback TURN: ${clean(error)}`,
    );
  }
}
const sample = (page) =>
  page.evaluate(() => window.syntheticTransport.sample());
async function mediaProof(label) {
  const pages = [host, guest];
  await waitFor(
    async () =>
      (await Promise.all(pages.map(sample))).every(
        (s) => s.outVideoBytes > 0 && s.inVideoBytes > 0 && s.framesDecoded > 0,
      ),
    `${label}: bidirectional video did not arrive`,
  );
  const before = await Promise.all(pages.map(sample)),
    start = Date.now();
  await delay(3000);
  const after = await Promise.all(pages.map(sample)),
    seconds = (Date.now() - start) / 1000;
  for (const [index, value] of after.entries()) {
    assert.ok(
      value.outVideoBytes > before[index].outVideoBytes,
      `${label}: outbound bytes did not grow`,
    );
    assert.ok(
      value.inVideoBytes > before[index].inVideoBytes,
      `${label}: inbound bytes did not grow`,
    );
    assert.ok(
      value.framesDecoded > before[index].framesDecoded,
      `${label}: decoded frames did not grow`,
    );
    assert.ok(value.renderedVideos >= 1, `${label}: UI rendered no video`);
    assert.ok(
      value.routes.length &&
        value.routes.every(
          (r) =>
            r.candidateType === "relay" &&
            r.relayProtocol === "udp" &&
            r.dtlsState === "connected",
        ),
    );
    value.measuredDecodedFps =
      (value.framesDecoded - before[index].framesDecoded) / seconds;
  }
  report.samples[label] = {
    intervalSeconds: seconds,
    host: after[0],
    guest: after[1],
  };
  report.checks.push(
    `${label}: both browsers exchange increasing video RTP bytes and decoded frames over selected TURN/UDP relay with connected DTLS`,
  );
}
async function camera(page) {
  const on = page.getByRole("button", {
    name: /^(Turn camera on|Start video)$/,
  });
  if (await on.count()) await on.click();
}
async function menu(page, label) {
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("button", { name: label, exact: true }).click();
  const group = page.getByRole("group", { name: "Meeting tools" });
  if (await group.isVisible()) await page.keyboard.press("Escape");
}

async function checkWhiteboard() {
  const pages = [host, guest];
  for (const page of pages) {
    await page.getByRole("button", { name: "Close panel", exact: true }).click();
    await menu(page, "Open whiteboard");
    await page.getByRole("region", { name: "Whiteboard" }).waitFor();
  }
  const label = "Board " + suffix;
  const add = guest.getByRole("button", { name: "Add text", exact: true });
  await add.click();
  const entry = guest.getByLabel("Whiteboard text", { exact: true });
  await entry.fill(label);
  await entry.press("Enter");
  const item = host.locator(".whiteboard svg text").filter({ hasText: label });
  await item.waitFor();
  assert.equal(await item.count(), 1);
  await host.getByRole("button", { name: "Host only", exact: true }).click();
  await waitFor(() => add.isDisabled(), "Guest whiteboard controls stayed enabled");
  await host.getByRole("button", { name: "Allow editing", exact: true }).click();
  await waitFor(() => add.isEnabled(), "Guest whiteboard controls stayed disabled");
  for (const page of pages) await menu(page, "Close whiteboard");
  report.checks.push("a guest edit reaches the host and changes to whiteboard permissions reach the guest");
}
async function checkPresentation() {
  const share = guest.getByRole("region", { name: "Shared screen" });
  const zoom = guest.getByRole("group", { name: "Shared screen zoom" });
  await host.getByRole("button", { name: "Share screen", exact: true }).click();
  await share.waitFor();
  const video = share.locator("video");
  await waitFor(() => video.evaluate((element) =>
    element.readyState >= 2 && element.videoWidth > 0 && element.currentTime > 0,
  ), "Guest did not render the shared screen");
  const start = await video.evaluate((element) => element.currentTime);
  await zoom.getByRole("button", { name: "Zoom in" }).click();
  await zoom.getByText("125%", { exact: true }).waitFor();
  await zoom.getByRole("button", { name: "Fit" }).click();
  await zoom.getByText("100%", { exact: true }).waitFor();
  await waitFor(() => video.evaluate((element, t) => element.currentTime > t + 1, start), "Screen share stalled");
  await host.getByRole("button", { name: "Stop sharing", exact: true }).click();
  await share.waitFor({ state: "detached" });
  report.checks.push("guest receives a moving shared canvas, zooms and fits it, and sees sharing stop");
}
async function checkBreakout() {
  const room = "Review " + suffix;
  await menu(host, "Breakout rooms");
  await host.getByLabel("New room name", { exact: true }).fill(room);
  await host.getByRole("button", { name: "Create", exact: true }).click();
  const assign = host.getByRole("combobox", { name: "Room for " + guestName });
  await assign.selectOption({ label: room });
  const caption = guest.locator(".meeting-caption");
  await caption.filter({ hasText: room }).waitFor();
  await connected(guest, "guest in breakout");
  await guest.getByRole("button", { name: "Return to main" }).click();
  await caption.filter({ hasText: "Main room" }).waitFor();
  await connected(guest, "guest returned to main room");
  await waitFor(async () => (await assign.inputValue()) === "", "Host roster did not show the return");
  const close = host.getByRole("button", { name: "Close all breakout rooms" });
  host.once("dialog", (dialog) => void dialog.accept());
  await close.click();
  await close.waitFor({ state: "detached" });
  await host.getByRole("button", { name: "Close panel", exact: true }).click();
  await camera(guest);
  await mediaProof("afterBreakout");
  report.checks.push("host assigns the guest to a breakout, the guest returns and both cameras resume");
}
try {
  browser = await chromium.launch({
    executablePath: fixture.browser,
    headless: true,
    chromiumSandbox: true,
    args: ["--mute-audio", "--autoplay-policy=no-user-gesture-required"],
    env: Object.fromEntries(
      ["PATH", "HOME", "LANG", "TMPDIR"]
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    ),
  });
  report.browser = browser.version();
  const hostContext = await context(),
    guestContext = await context();
  host = await hostContext.newPage();
  guest = await guestContext.newPage();
  report.stage = "create isolated self-hosted meeting";
  const config = await request("GET", "/api/config");
  assert.equal(config.data.edition, "self-hosted");
  const created = await request("POST", "/api/meetings", {
    title,
    hostName,
    password,
    mode: "meeting",
    creationKey: fixture.creationKey,
  });
  assert.equal(created.status, 200);
  owned = created.data;
  assert.match(owned.code, /^[A-Z0-9]{6,48}$/);
  secrets.push(owned.code, owned.hostToken);
  assert.equal(owned.guestUrl, new URL(`/join/${owned.code}`, base).href);
  const session = await request("POST", endpoint("/host"), {
    token: owned.hostToken,
  });
  assert.equal(session.status, 200);
  hostCookie = session.cookie;
  secrets.push(hostCookie);
  await hostContext.addCookies(
    hostCookie.split("; ").map((cookie) => {
      const i = cookie.indexOf("=");
      return {
        name: cookie.slice(0, i),
        value: cookie.slice(i + 1),
        url: base.origin,
        httpOnly: true,
        sameSite: "Strict",
      };
    }),
  );
  await host.goto(new URL(`/meet/${owned.code}`, base).href);
  await host
    .getByRole("button", { name: "Leave meeting", exact: true })
    .waitFor();
  report.stage = "ordinary guest lobby and admission";
  await guest.goto(owned.guestUrl);
  await guest.getByLabel("Display name", { exact: true }).fill(guestName);
  await guest.getByLabel("Meeting password", { exact: true }).fill(password);
  await guest
    .getByRole("button", { name: "Request to join", exact: true })
    .click();
  await guest
    .getByText("The host will admit you when the meeting is ready.", {
      exact: true,
    })
    .waitFor();
  await host.getByRole("button", { name: "More", exact: true }).click();
  await host.getByRole("button", { name: "Participants", exact: true }).click();
  await host
    .locator(".participant-row")
    .filter({ hasText: guestName })
    .getByRole("button", { name: "Admit", exact: true })
    .click();
  await guest
    .getByRole("button", { name: "Leave meeting", exact: true })
    .waitFor();
  const guestState = await guest.evaluate(async (endpoint) => {
    const response = await fetch(endpoint);
    const value = await response.json();
    return {
      status: response.status,
      role: value.me?.role,
      moderator: value.me?.moderator,
      admitted: value.me?.status,
    };
  }, endpoint("/state"));
  assert.equal(guestState.status, 200);
  assert.equal(guestState.role, "participant");
  assert.equal(guestState.moderator, false);
  assert.equal(guestState.admitted, "admitted");
  report.checks.push(
    "ordinary guest waits in lobby and enters only after host admits; participant role without moderation",
  );
  report.stage = "connected relay transport and synthetic cameras";
  await Promise.all([connected(host, "host"), connected(guest, "guest")]);
  report.samples.afterConnected = {
    host: await sample(host),
    guest: await sample(guest),
  };
  await Promise.all([camera(host), camera(guest)]);
  await mediaProof("initial");
  report.stage = "public UI chat";
  await menu(host, "Chat");
  const draft = host.getByLabel("Message this room", { exact: true });
  const first = `Host transport message ${suffix}`;
  await draft.fill(first);
  await draft.press("Shift+Enter");
  assert.equal(await draft.inputValue(), first + "\n");
  await draft.press("Enter");
  const alert = guest.getByRole("button", { name: /1 new message Open chat/ });
  await alert.click();
  await guest.getByLabel("Message this room", { exact: true }).fill(`Guest transport message ${suffix}`);
  await guest.getByRole("button", { name: "Send", exact: true }).click();
  await Promise.all(
    [host, guest].map((page) =>
      page
        .getByText(`Guest transport message ${suffix}`, { exact: true })
        .waitFor(),
    ),
  );
  await Promise.all(
    [host, guest].map((page) =>
      page
        .getByText(`Host transport message ${suffix}`, { exact: true })
        .waitFor(),
    ),
  );
  report.checks.push(
    "Shift+Enter inserts a line, Enter sends, the unread alert opens chat and the reply arrives",
  );
  await screenshot(guest, "connected-chat.png");
  report.stage = "silent synthetic audio and speaking indicator";
  await host
    .getByRole("button", { name: /^(Unmute microphone|Unmute)$/ })
    .click();
  await guest
    .getByRole("img", { name: `${hostName}: Speaking`, exact: true })
    .first()
    .waitFor({ timeout: 10000 });
  report.speakingIndicator = true;
  await screenshot(guest, "speaking.png");
  report.samples.audio = {
    host: await sample(host),
    guest: await sample(guest),
  };
  assert.ok(
    report.samples.audio.host.outAudioBytes > 0 &&
      report.samples.audio.guest.inAudioBytes > 0,
  );
  report.checks.push(
    "synthetic audio reaches the guest and its Speaking indicator without speaker output",
  );
  await host.getByRole("button", { name: /^(Mute microphone|Mute)$/ }).click();
  report.stage = "shared whiteboard and editing permissions";
  await checkWhiteboard();
  report.stage = "shared canvas and guest zoom";
  await checkPresentation();
  report.stage = "breakout assignment, return and media recovery";
  await checkBreakout();
  report.stage = "guest document disconnect and reconnect";
  await guest.reload();
  await connected(guest, "reloaded guest");
  await connected(host, "host after guest reload");
  report.guestCameraRestored =
    (await guest
      .getByRole("button", { name: /^(Turn camera off|Stop video)$/ })
      .count()) > 0;
  await camera(guest);
  await mediaProof("afterReload");
  report.checks.push(
    "guest reload tears down old document transport and reconnects with its admitted session",
  );
  await screenshot(guest, "reconnected.png");
  report.stage = "explicit guest leave";
  await guest
    .getByRole("button", { name: "Leave meeting", exact: true })
    .click();
  await guest
    .getByRole("heading", { name: "You left the meeting", exact: true })
    .waitFor();
  report.checks.push("guest explicitly leaves through ordinary meeting UI");
  report.safety = {
    chromeMuted: true,
    mediaElementsForcedMuted: true,
    audioDestinationConnectionsBlocked: true,
    host: await host.evaluate(() => ({ ...window.syntheticTransport.state })),
    guest: await guest.evaluate(() => ({ ...window.syntheticTransport.state })),
  };
  assert.equal(report.safety.host.physicalDeviceCalls, 0);
  assert.equal(report.safety.guest.physicalDeviceCalls, 0);
  assert.equal(report.safety.host.syntheticScreenRequests, 1);
  assert.equal(report.safety.guest.syntheticScreenRequests, 0);
  assert.ok(
    report.safety.host.issuedRelayUrls > 0 &&
      report.safety.guest.issuedRelayUrls > 0,
  );
  report.passed = true;
  report.stage = "completed";
} catch (error) {
  report.failure = clean(error);
  report.safety = {
    chromeMuted: true,
    mediaElementsForcedMuted: true,
    audioDestinationConnectionsBlocked: true,
    host: await host
      ?.evaluate(() => ({ ...window.syntheticTransport?.state }))
      .catch(() => null),
    guest: await guest
      ?.evaluate(() => ({ ...window.syntheticTransport?.state }))
      .catch(() => null),
  };
  for (const [name, page] of [
    ["host", host],
    ["guest", guest],
  ])
    if (page && !page.isClosed())
      await page
        .screenshot({
          path: `${fixture.output}/failure-${name}.png`,
          fullPage: false,
          mask: [
            page.locator('input[type="password"]'),
            page.locator("input[readonly]"),
          ],
          timeout: 3000,
        })
        .catch(() => {});
} finally {
  cleanupDeadline = Date.now() + 25000;
  if (owned && hostCookie) {
    try {
      const state = await request(
        "GET",
        endpoint("/state"),
        undefined,
        hostCookie,
      );
      assert.equal(state.status, 200);
      assert.equal(state.data.meeting.code, owned.code);
      assert.equal(state.data.meeting.title, title);
      assert.equal(state.data.me.role, "host");
      const ended = await request("POST", endpoint("/end"), {}, hostCookie);
      assert.ok([200, 202].includes(ended.status));
      await waitFor(
        async () => {
          const state = await request(
            "GET",
            endpoint("/state"),
            undefined,
            hostCookie,
          );
          return (
            state.status === 200 &&
            state.data.meeting.ended &&
            !state.data.meeting.cleanupPending
          );
        },
        "owned meeting cleanup did not settle",
        10000,
      );
      report.cleanup.meetingEnded = true;
    } catch (error) {
      report.cleanup.meetingEnded = false;
      report.cleanup.meetingError = clean(error);
      report.passed = false;
    }
  }
  if (browser) {
    try {
      const pages = browser.contexts().flatMap((context) => context.pages());
      report.cleanup.pageErrors = [];
      const pagesClosed = await Promise.race([
        Promise.all(
          pages.map(async (page) => {
            await page
              .evaluate(() => window.syntheticTransport?.stop())
              .catch(() => {});
            await page
              .close({ runBeforeUnload: false })
              .catch((error) => report.cleanup.pageErrors.push(clean(error)));
          }),
        ).then(() => true),
        delay(5000, false, { ref: false }),
      ]);
      report.cleanup.pageCloseTimedOut = !pagesClosed;
      const closeStarted = Date.now();
      const closed = await Promise.race([
        browser.close().then(() => true),
        delay(35000, false, { ref: false }),
      ]);
      report.cleanup.browserCloseMs = Date.now() - closeStarted;
      report.cleanup.browserClosed = closed;
      if (!closed) {
        report.cleanup.browserError = "Browser close exceeded 35 seconds";
        report.passed = false;
      }
    } catch (error) {
      report.cleanup.browserClosed = false;
      report.cleanup.browserError = clean(error);
      report.passed = false;
    }
  }
  await save();
}
console.log(
  JSON.stringify({
    passed: report.passed,
    stage: report.stage,
    checks: report.checks,
    failure: report.failure,
    cleanup: report.cleanup,
  }),
);
if (!report.passed) process.exitCode = 1;
