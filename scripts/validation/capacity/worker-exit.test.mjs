import test from "node:test";
import assert from "node:assert/strict";
import { workerExitDiagnostics } from "./worker-exit.mjs";

test("classifies split Go crashes without serializing stderr or credentials", () => {
  const diagnostic = workerExitDiagnostics();
  diagnostic.drain(Buffer.from("token=secret\nfatal error: concurrent "));
  diagnostic.drain(
    Buffer.from("map writes\nprivate path /room/secret.go:11\n"),
  );
  assert.deepEqual(diagnostic.describe(2, null), {
    code: 2,
    signal: null,
    classification: "go-concurrent-map",
  });
});

test("keeps a bounded first and last window while draining large logs", () => {
  const diagnostic = workerExitDiagnostics();
  diagnostic.drain(Buffer.from("panic: runtime error: index out of range\n"));
  for (let i = 0; i < 100; i++) diagnostic.drain(Buffer.alloc(65536, 120));
  assert.equal(diagnostic.describe(2, null).classification, "go-panic-index");
  diagnostic.drain(
    Buffer.from("\nfatal error: concurrent map read and map write\n"),
  );
  assert.equal(
    diagnostic.describe(2, null).classification,
    "go-concurrent-map",
  );
});

test("resource and signal categories do not claim an OOM without evidence", () => {
  const diagnostic = workerExitDiagnostics();
  assert.deepEqual(diagnostic.describe(null, "SIGKILL"), {
    code: null,
    signal: "SIGKILL",
    classification: "killed-unknown-cause",
  });
  diagnostic.drain("runtime: failed to create new OS thread\nsecret");
  assert.equal(
    diagnostic.describe(2, null).classification,
    "resource-exhaustion",
  );
  assert.equal(diagnostic.describe(null, "secret").signal, null);
});

test("arbitrary panic text and unknown errors stay private", () => {
  for (const [text, classification] of [
    ["panic: jwt-secret", "go-panic"],
    ["fatal error: private", "go-fatal"],
    ["unclassified secret", "unknown"],
  ]) {
    const diagnostic = workerExitDiagnostics();
    diagnostic.drain(text);
    assert.deepEqual(diagnostic.describe(1, null), {
      code: 1,
      signal: null,
      classification,
    });
  }
});
