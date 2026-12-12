import assert from "node:assert/strict";
import test from "node:test";
import { GatewayPresence } from "../src/gateway-presence.js";
import { GATEWAY_PRESENCE_MS } from "../src/media-identity.js";
import { MemoryStore, type Meeting, type Participant } from "../src/store.js";

function roster(size: number): Meeting {
  return {
    id: "test",
    code: "PRESENCE",
    room: "test",
    title: "Presence",
    mode: "webinar",
    locked: false,
    ended: false,
    recordingAllowed: false,
    createdAt: Date.now(),
    revision: 1,
    passwordHash: "",
    hostTokenExpiresAt: 0,
    bans: { ip: [], device: [] },
    breakouts: [],
    messages: [],
    recordings: [],
    participants: Array.from(
      { length: size },
      (_, i): Participant => ({
        id: String(i),
        name: "Member",
        role: i ? "viewer" : "host",
        status: "admitted",
        audioAllowed: false,
        videoAllowed: false,
        mediaVersion: 1,
        tokenHash: String(i),
        expiresAt: Date.now() + 60_000,
        ipHash: "",
        deviceHash: "",
        breakoutId: null,
        gatewayConnectionId: "ws-" + i,
        gatewayPresenceUntil: Date.now() + 5_000,
      }),
    ),
  };
}

function renewAll(
  gateway: GatewayPresence,
  m: Meeting,
  active = (_: Participant) => true,
) {
  return m.participants.map((p) =>
    gateway.renew(
      m.code,
      p,
      p.gatewayConnectionId!,
      p.gatewayPresenceUntil!,
      () => active(p),
    ),
  );
}

test("a presenter and 1,000 viewers share one write with independent expiry", async () => {
  const store = new MemoryStore(),
    m = roster(1001);
  m.participants[1].expiresAt = Date.now() + 3000;
  await store.create(m);
  const gateway = new GatewayPresence(store);
  const before = Date.now();
  const leases = await Promise.all(renewAll(gateway, m));
  const saved = (await store.get(m.code))!;
  assert.equal(saved.revision, 2);
  assert.equal(leases[1], m.participants[1].expiresAt);
  for (const p of saved.participants) {
    assert.ok(p.gatewayPresenceUntil! >= before + GATEWAY_PRESENCE_MS);
    assert.equal(
      leases[Number(p.id)],
      Math.min(p.expiresAt, p.gatewayPresenceUntil!),
    );
  }
});

test("queued renewals cannot revive stale connections or disrupt healthy peers", async () => {
  const store = new MemoryStore(),
    m = roster(8);
  await store.create(m);
  const gateway = new GatewayPresence(store);
  let disposed = false;
  const pending = renewAll(gateway, m, (p) => p.id !== "6" || !disposed);
  await store.change(m.code, (state) => {
    const p = state.participants;
    p[1].gatewayConnectionId = "replacement";
    p[2].mediaVersion++;
    p[3].status = "kicked";
    p[4].gatewayPresenceUntil = Date.now() - 1;
    p[5].enforcementPending = true;
    p[7].mediaIdentity = "rejoined";
  });
  disposed = true;
  const leases = await Promise.all(pending);
  assert.ok(leases[0]! > Date.now());
  assert.deepEqual(leases.slice(1), Array(7).fill(null));
  const saved = (await store.get(m.code))!;
  assert.equal(saved.participants[1].gatewayConnectionId, "replacement");
  for (const p of saved.participants.slice(1))
    assert.ok(
      p.gatewayPresenceUntil! <=
        m.participants[Number(p.id)].gatewayPresenceUntil!,
    );
});

test("a transaction failure rejects the entire batch, then allows later renewals", async () => {
  const m = roster(2);
  let fail = true;
  const gateway = new GatewayPresence({
    async change(code, fn) {
      assert.equal(code, m.code);
      const result = await fn(structuredClone(m));
      if (fail) throw new Error("commit failed");
      return result;
    },
  });
  await Promise.all(
    renewAll(gateway, m).map((p) => assert.rejects(p, /commit failed/)),
  );
  fail = false;
  assert.ok((await Promise.all(renewAll(gateway, m))).every(Boolean));
});

test("closing cancels pending renewals without a write, including new requests", async () => {
  const gateway = new GatewayPresence({
    async change() {
      assert.fail("closed gateway wrote presence");
    },
  });
  const m = roster(2);
  const pending = renewAll(gateway, m);
  gateway.close();
  assert.deepEqual(
    await Promise.all([...pending, ...renewAll(gateway, m)]),
    Array(4).fill(null),
  );
});

test("leases are checked again after the meeting lock becomes available", async () => {
  const m = roster(1);
  const gateway = new GatewayPresence({
    async change(_code, fn) {
      m.participants[0].gatewayPresenceUntil = Date.now();
      return fn(m);
    },
  });
  const [p] = m.participants;
  assert.equal(
    await gateway.renew(
      m.code,
      p,
      p.gatewayConnectionId!,
      Date.now() + 1,
      () => true,
    ),
    null,
  );
  assert.ok(p.gatewayPresenceUntil! <= Date.now());
});
