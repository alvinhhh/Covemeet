import assert from "node:assert/strict";
import { isAbsolute } from "node:path";

// Playwright protocol logs can include session cookies and invitation links.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
const { chromium, firefox, webkit } = await import("playwright-core");
const engines = { chromium, firefox, webkit };
export const engine = process.env.BROWSER_ENGINE || "chromium";
assert(Object.hasOwn(engines, engine), "Choose chromium, firefox or webkit");
export const executable =
  process.env.BROWSER_EXECUTABLE || engines[engine].executablePath();
assert(isAbsolute(executable), "Use an absolute browser executable path");

export function launchBrowser() {
  return engines[engine].launch({
    executablePath: executable,
    headless: true,
    ...(engine === "chromium"
      ? {
          chromiumSandbox: true,
          args: [
            "--mute-audio",
            "--disable-background-networking",
            "--disable-component-update",
          ],
        }
      : {}),
    ...(engine === "firefox"
      ? { firefoxUserPrefs: { "media.volume_scale": "0.0" } }
      : {}),
    env: Object.fromEntries(
      ["PATH", "HOME", "LANG", "TMPDIR", "XDG_RUNTIME_DIR"]
        .filter((key) => process.env[key])
        .map((key) => [key, process.env[key]]),
    ),
  });
}

export async function blockCapture(context, onCapture) {
  await context.exposeBinding("captureAttempt", onCapture);
  await context.addInitScript(() => {
    if (navigator.mediaDevices) {
      // The WebKit adapter wraps getUserMedia on load. Let it wrap the
      // rejecting stub while keeping the native method out of the chain.
      const deny = async () => {
        await window.captureAttempt();
        throw new DOMException("Capture disabled for this test", "NotAllowedError");
      };
      for (const name of ["getUserMedia", "getDisplayMedia"]) {
        Object.defineProperty(navigator.mediaDevices, name, {
          value: deny,
          writable: true,
        });
      }
    }
    HTMLMediaElement.prototype.play = async function () { this.muted = true; };
  });
}
