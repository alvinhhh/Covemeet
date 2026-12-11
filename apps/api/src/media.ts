import {
  completeMediaFence,
  fenceParticipantMedia,
  gatewayPresenceExpired,
  GATEWAY_PRESENCE_MS,
  mediaIdentity,
  ownsGatewayConnection,
  retiredMediaIdentity,
} from "./media-identity.js";
import {
  endMeeting,
  refreshHostPresence,
  meetingAllowed,
  participantMediaAllowed,
  meetingDeadline,
  requireMeetingAccess,
} from "./meeting-limits.js";
import {
  AccessToken,
  RoomServiceClient,
  ServerError,
  TokenVerifier,
  TrackSource,
  DataPacket_Kind,
} from "livekit-server-sdk";
import { WebSocket, WebSocketServer } from "ws";
import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { Config } from "./config.js";
import type { Meeting, Participant, Store } from "./store.js";
import { canShareScreen, participantRoom } from "./store.js";
import {
  authenticatedRateLimit,
  digest,
  safeEqual,
  HttpError,
} from "./security.js";
import { reactionDelivery, REACTION_TOPIC } from "./reactions.js";

export interface Media {
  available: boolean;
  ready?(signal: AbortSignal): Promise<void>;
  token(m: Meeting, p: Participant): Promise<string>;
  remove(m: Meeting, p: Participant): Promise<void>;
  sendReaction(code: string, reactionId: string): Promise<void>;
  end(m: Meeting): Promise<void>;
  close(): void;
}
export class LiveMedia implements Media {
  available: boolean;
  client: RoomServiceClient;
  verifier: TokenVerifier;
  sockets = new Map<string, Set<WebSocket>>();
  private closing = false;
  private pendingUpgrades = new Set<Duplex>();
  constructor(
    public config: Config,
    public store: Store,
  ) {
    this.available = !!config.livekitKey && !!config.livekitSecret;
    this.client = new RoomServiceClient(
      config.livekitUrl,
      config.livekitKey,
      config.livekitSecret,
    );
    this.verifier = new TokenVerifier(config.livekitKey, config.livekitSecret);
  }
  async ready(signal?: AbortSignal) {
    if (!this.available || this.closing)
      throw new Error("Meeting server unavailable");
    const timeout = AbortSignal.timeout(1500);
    const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const token = new AccessToken(
      this.config.livekitKey, this.config.livekitSecret, { ttl: 30 },
    );
    token.addGrant({ roomList: true });
    // Exercise authenticated room service without enumerating meeting names.
    // Read only a bounded response and never log upstream error bodies.
    const response = await fetch(
      new URL(
        "/twirp/livekit.RoomService/ListRooms",
        this.config.livekitUrl.replace(/^ws/, "http"),
      ),
      {
        method: "POST",
        signal: bounded,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${await token.toJwt()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ names: ["covemeet-readiness-probe"] }),
      },
    );
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Meeting server unavailable");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 16384) throw new Error("Invalid readiness response");
        chunks.push(value);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (
        !body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "rooms") ||
        (body.rooms !== undefined && !Array.isArray(body.rooms))
      )
        throw new Error("Invalid readiness response");
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  async token(m: Meeting, p: Participant) {
    requireMeetingAccess(m);
    if (!participantMediaAllowed(m, p))
      throw new HttpError(403, "Media is unavailable in this room");
    if (!this.available)
      throw new HttpError(503, "Media server is not configured");
    const token = new AccessToken(
      this.config.livekitKey,
      this.config.livekitSecret,
      {
        identity: mediaIdentity(p),
        name: p.name,
        ttl: 120,
        metadata: JSON.stringify({ v: p.mediaVersion, code: m.code }),
      },
    );
    const sources: TrackSource[] = [];
    const audioAllowed =
      p.role !== "viewer" && p.audioAllowed && (!p.phone || !p.phone.muted);
    const videoAllowed =
      p.transport !== "phone" && p.role !== "viewer" && p.videoAllowed;
    const screenShareAllowed = canShareScreen(p);
    if (audioAllowed) sources.push(TrackSource.MICROPHONE);
    if (videoAllowed) sources.push(TrackSource.CAMERA);
    if (screenShareAllowed) sources.push(TrackSource.SCREEN_SHARE);
    if (audioAllowed && screenShareAllowed)
      sources.push(TrackSource.SCREEN_SHARE_AUDIO);
    token.addGrant({
      room: participantRoom(m, p),
      roomJoin: true,
      canPublish: sources.length > 0,
      canPublishSources: sources,
      canSubscribe: true,
      canPublishData: false,
      canUpdateOwnMetadata: false,
      hidden: m.mode === "webinar" && p.role === "viewer",
    });
    return token.toJwt();
  }
  async sendReaction(code: string, reactionId: string) {
    if (!this.available) return;
    const meeting = await this.store.get(code);
    const delivery = meeting && reactionDelivery(meeting, reactionId);
    if (!delivery?.destinationIdentities.length) return;
    await this.client.sendData(
      delivery.room,
      new TextEncoder().encode(JSON.stringify(delivery.packet)),
      DataPacket_Kind.RELIABLE,
      {
        topic: REACTION_TOPIC,
        destinationIdentities: delivery.destinationIdentities,
      },
    );
  }
  async authorize(token: string) {
    const c = await this.verifier.verify(token);
    const room = c.video?.room;
    if (!room || !c.sub || !c.video?.roomJoin)
      throw new HttpError(403, "Media access denied");
    let data: { v?: number; code?: string } = {};
    try {
      data = JSON.parse(c.metadata ?? "{}");
    } catch {}
    const m = data.code ? await this.store.get(data.code) : null;
    const p = m?.participants.find((x) => mediaIdentity(x) === c.sub);
    if (
      !m ||
      !p ||
      !participantMediaAllowed(m, p) ||
      gatewayPresenceExpired(p) ||
      (p.meter &&
        (p.meter.phase === "closing" || p.meter.fundedUntil <= Date.now())) ||
      (p.transport === "phone" && !this.config.phoneEnabled) ||
      data.v !== p.mediaVersion ||
      room !== participantRoom(m, p)
    )
      throw new HttpError(403, "Media access denied");
    return { m, p };
  }
  async remove(m: Meeting, p: Participant) {
    const identity = retiredMediaIdentity(p);
    for (const ws of this.sockets.get(identity) ?? [])
      ws.close(4003, "Session changed");
    this.sockets.delete(identity);
    if (!this.available)
      throw new HttpError(503, "Media cleanup is unavailable");
    try {
      await this.client.removeParticipant(
        p.previousRoom ?? participantRoom(m, p),
        identity,
      );
    } catch (e) {
      if (!(e instanceof ServerError && e.code === "not_found")) throw e;
    }
  }
  async end(m: Meeting) {
    for (const p of m.participants)
      for (const identity of new Set([
        mediaIdentity(p),
        retiredMediaIdentity(p),
      ]))
        for (const ws of this.sockets.get(identity) ?? [])
          ws.close(4003, "Meeting ended");
    if (this.available)
      for (const room of [
        m.room,
        ...(m.webinar ? [m.webinar.backstageRoom] : []),
        ...m.breakouts.map((b) => b.room),
      ])
        try {
          await this.client.deleteRoom(room);
        } catch (e) {
          if (!(e instanceof ServerError && e.code === "not_found")) throw e;
        }
  }
  attach(app: FastifyInstance) {
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: 1024 * 1024,
    });
    app.server.on("upgrade", async (req, socket, head) => {
      if (this.closing) {
        socket.destroy();
        return;
      }
      const url = new URL(req.url ?? "/", this.config.origin);
      if (!/^\/rtc(?:\/v1)?$/.test(url.pathname)) {
        socket.destroy();
        return;
      }
      if (req.headers.origin && req.headers.origin !== this.config.origin) {
        socket.destroy();
        return;
      }
      const token = url.searchParams.get("access_token") ?? "";
      this.pendingUpgrades.add(socket);
      const forgetUpgrade = () => this.pendingUpgrades.delete(socket);
      socket.once("close", forgetUpgrade);
      try {
        let { m, p } = await this.authorize(token);
        if (this.closing || socket.destroyed) return;
        const cookie =
          app.parseCookie(req.headers.cookie ?? "")[`mp_${m.code}`] ?? "";
        if (!safeEqual(p.tokenHash, digest(cookie)))
          throw new HttpError(403, "Media session required");
        const metered = !!m.hosted?.billingOwnerId;
        const connectionId = randomUUID();
        const meterInput = {
          participantId: p.id,
          mediaVersion: p.mediaVersion,
          connectionId,
        };
        if (metered) {
          const claimed = await this.store.updateParticipantMeter(m.code, {
            ...meterInput,
            action: "claim",
          });
          m = claimed.meeting;
          p = claimed.participant;
        } else {
          const expected = p;
          const claimed = await this.store.change(m.code, (state) => {
            if (this.closing || socket.destroyed)
              throw new HttpError(503, "Media gateway is closing");
            const member = state.participants.find((x) => x.id === expected.id);
            if (
              !member ||
              !participantMediaAllowed(state, member) ||
              gatewayPresenceExpired(member) ||
              member.mediaVersion !== expected.mediaVersion ||
              mediaIdentity(member) !== mediaIdentity(expected) ||
              !safeEqual(member.tokenHash, digest(cookie))
            )
              throw new HttpError(403, "Media session changed");
            member.gatewayConnectionId = connectionId;
            member.gatewayPresenceUntil = Date.now() + GATEWAY_PRESENCE_MS;
            return {
              meeting: structuredClone(state),
              participant: structuredClone(member),
            };
          });
          m = claimed.meeting;
          p = claimed.participant;
        }
        if (this.closing || socket.destroyed) return;
        wss.handleUpgrade(req, socket, head, (client) => {
          let closed = false;
          let draining = false;
          let drainUntil = Infinity;
          let drainTimer: ReturnType<typeof setTimeout> | undefined;
          let forwarding = Promise.resolve();
          const pending: { data: Buffer; binary: boolean }[] = [];
          const deadline = (state: Meeting, member: Participant) =>
            Math.min(
              member.expiresAt,
              meetingDeadline(state),
              member.phone?.leaseExpiresAt ?? Infinity,
              metered ? (member.meter?.fundedUntil ?? 0) : Infinity,
              metered
                ? (member.meter?.presenceUntil ?? 0)
                : (member.gatewayPresenceUntil ?? 0),
            );
          let authorityDeadline = deadline(m, p);
          let expiryTimer: ReturnType<typeof setTimeout> | undefined;
          const target = new URL(this.config.livekitUrl);
          target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
          target.pathname = url.pathname;
          target.search = url.search;
          const upstream = new WebSocket(target, {
            maxPayload: 1024 * 1024,
            handshakeTimeout: 4000,
          });
          const identity = mediaIdentity(p);
          const set = this.sockets.get(identity) ?? new Set<WebSocket>();
          set.add(client);
          this.sockets.set(identity, set);
          let authorized = false;
          let clientPongAt = Date.now(),
            upstreamPongAt = Date.now();
          client.on("pong", () => {
            clientPongAt = Date.now();
          });
          upstream.on("pong", () => {
            upstreamPongAt = Date.now();
          });
          const stop = () => {
            if (closed) return;
            closed = true;
            if (expiryTimer) clearTimeout(expiryTimer);
            if (drainTimer) clearTimeout(drainTimer);
            pending.length = 0;
            upstream.terminate();
            client.terminate();
            set.delete(client);
            if (!set.size && this.sockets.get(identity) === set)
              this.sockets.delete(identity);
            // The durable last-pong deadline survives socket/process loss.
          };
          const limitDrain = () => {
            if (closed || !draining) return;
            drainUntil = Math.min(drainUntil, authorityDeadline);
            if (drainTimer) clearTimeout(drainTimer);
            drainTimer = setTimeout(stop, Math.max(0, drainUntil - Date.now()));
            drainTimer.unref();
          };
          const rememberDeadline = (state: Meeting, member: Participant) => {
            const next = deadline(state, member);
            authorityDeadline = draining
              ? Math.min(authorityDeadline, next)
              : next;
            limitDrain();
          };
          const retireUnmetered = async () => {
            // Persist a new physical identity before sending the destructive RPC.
            // Ownership loss or a DB failure must never remove a same-identity successor.
            const retired = await this.store.change(m.code, (state) => {
              const current = state.participants.find((x) => x.id === p.id);
              if (!current || !ownsGatewayConnection(current, p, connectionId))
                return null;
              if (!meetingAllowed(state)) endMeeting(state);
              else fenceParticipantMedia(state, current);
              return {
                meeting: structuredClone(state),
                participant: structuredClone(current),
              };
            });
            if (!retired) return;
            await this.remove(retired.meeting, retired.participant);
            await this.store.change(m.code, (state) => {
              const current = state.participants.find((x) => x.id === p.id);
              if (current) completeMediaFence(current, retired.participant);
            });
          };
          const checkExpiry = async () => {
            if (closed || draining || client.readyState !== WebSocket.OPEN)
              return;
            try {
              if (metered) {
                if (
                  Date.now() - Math.min(clientPongAt, upstreamPongAt) >=
                  15000
                )
                  return stop();
                if (authorized) {
                  await this.store.updateParticipantMeter(m.code, {
                    ...meterInput,
                    action: "heartbeat",
                  });
                  if (
                    closed ||
                    draining ||
                    client.readyState !== WebSocket.OPEN
                  )
                    return;
                }
                if (client.readyState === WebSocket.OPEN) client.ping();
                if (upstream.readyState === WebSocket.OPEN) upstream.ping();
                const current = await this.store.get(m.code);
                if (closed || draining || client.readyState !== WebSocket.OPEN)
                  return;
                const member = current?.participants.find((x) => x.id === p.id);
                if (
                  !current ||
                  !member ||
                  !participantMediaAllowed(current, member) ||
                  member.meter?.connectionId !== connectionId ||
                  member.meter.phase === "closing"
                )
                  return stop();
                rememberDeadline(current, member);
                expiryTimer = setTimeout(
                  () => void checkExpiry(),
                  Math.max(
                    1,
                    Math.min(
                      5000,
                      member.meter.fundedUntil - Date.now(),
                      member.meter.presenceUntil - Date.now(),
                    ),
                  ),
                );
                expiryTimer.unref();
                return;
              }
              const state = await this.store.get(m.code);
              if (closed || draining || client.readyState !== WebSocket.OPEN)
                return;
              const member = state?.participants.find((x) => x.id === p.id);
              if (
                !state ||
                !member ||
                !ownsGatewayConnection(member, p, connectionId)
              )
                return stop();
              const deadline = Math.min(
                member.expiresAt,
                meetingDeadline(state),
                member.phone?.leaseExpiresAt ?? Infinity,
                member.gatewayPresenceUntil ?? 0,
              );
              if (
                !participantMediaAllowed(state, member) ||
                deadline <= Date.now() ||
                Date.now() - Math.min(clientPongAt, upstreamPongAt) >=
                  GATEWAY_PRESENCE_MS
              ) {
                stop();
                await retireUnmetered();
                return;
              }
              rememberDeadline(state, member);
              if (authorized) {
                await this.store.change(m.code, (current) => {
                  if (
                    closed ||
                    draining ||
                    client.readyState !== WebSocket.OPEN
                  )
                    return;
                  const live = current.participants.find((x) => x.id === p.id);
                  if (
                    !live ||
                    !ownsGatewayConnection(live, p, connectionId) ||
                    gatewayPresenceExpired(live) ||
                    !participantMediaAllowed(current, live)
                  )
                    throw new HttpError(403, "Media session changed");
                  live.gatewayPresenceUntil = Date.now() + GATEWAY_PRESENCE_MS;
                  refreshHostPresence(current, live);
                });
                if (closed || draining || client.readyState !== WebSocket.OPEN)
                  return;
              }
              if (client.readyState === WebSocket.OPEN) client.ping();
              if (upstream.readyState === WebSocket.OPEN) upstream.ping();
              expiryTimer = setTimeout(
                () => void checkExpiry(),
                Math.max(1, Math.min(5000, deadline - Date.now())),
              );
              expiryTimer.unref();
            } catch {
              if (closed || draining || client.readyState !== WebSocket.OPEN)
                return;
              stop();
              if (!metered) await retireUnmetered().catch(() => {});
              // Persisted presence survives a DB/gateway failure for worker cleanup.
            }
          };
          void checkExpiry();
          client.on("close", stop);
          client.on("error", stop);
          upstream.on("close", (code) => {
            if (closed) return;
            if (code !== 1000 || client.readyState !== WebSocket.OPEN)
              return stop();
            draining = true;
            pending.length = 0;
            if (expiryTimer) clearTimeout(expiryTimer);
            drainUntil = Date.now() + 1000;
            limitDrain();
            // Freeze the accepted queue; ws enqueues its close after these sends.
            void forwarding
              .then(() => {
                if (closed) return;
                if (
                  Date.now() >= drainUntil ||
                  client.readyState !== WebSocket.OPEN
                )
                  return stop();
                client.close(1000, "Media connection closed");
              })
              .catch(stop);
          });
          upstream.on("error", stop);
          let opening = Promise.resolve();
          client.on("message", (data, binary) => {
            if (closed || draining || upstream.readyState >= WebSocket.CLOSING)
              return;
            if (!authorized || upstream.readyState !== WebSocket.OPEN) {
              if (pending.length > 32) return stop();
              pending.push({ data: Buffer.from(data as Buffer), binary });
              return;
            }
            upstream.send(data, { binary });
          });
          upstream.on("open", () => {
            opening = (async () => {
              try {
                const fresh = await this.authorize(token);
                if (draining && Date.now() >= drainUntil) return stop();
                if (closed || client.readyState !== WebSocket.OPEN) return;
                if (
                  !metered &&
                  !ownsGatewayConnection(fresh.p, p, connectionId)
                )
                  throw new HttpError(403, "Media session changed");
                if (metered)
                  await this.store.updateParticipantMeter(m.code, {
                    ...meterInput,
                    action: "connected",
                  });
                if (closed || client.readyState !== WebSocket.OPEN) return;
                if (draining && Date.now() >= drainUntil) return stop();
                authorized = true;
                rememberDeadline(fresh.m, fresh.p);
                if (!draining && upstream.readyState === WebSocket.OPEN)
                  for (const item of pending)
                    upstream.send(item.data, { binary: item.binary });
                pending.length = 0;
              } catch {
                if (closed || client.readyState !== WebSocket.OPEN) return;
                stop();
                if (!metered) await retireUnmetered().catch(() => {});
              }
            })();
          });
          upstream.on("message", (data, binary) => {
            if (closed || draining || client.readyState !== WebSocket.OPEN)
              return;
            forwarding = forwarding.then(async () => {
              try {
                await opening;
                if (draining && Date.now() >= drainUntil) return stop();
                if (
                  closed ||
                  !authorized ||
                  client.readyState !== WebSocket.OPEN
                )
                  return;
                const fresh = await this.store.get(m.code);
                if (draining && Date.now() >= drainUntil) return stop();
                if (closed || client.readyState !== WebSocket.OPEN) return;
                const current = fresh?.participants.find((x) => x.id === p.id);
                if (
                  !fresh ||
                  !current ||
                  !participantMediaAllowed(fresh, current) ||
                  (metered &&
                    (current.meter?.connectionId !== connectionId ||
                      current.meter.phase !== "active" ||
                      current.meter.fundedUntil <= Date.now())) ||
                  (!metered &&
                    !ownsGatewayConnection(current, p, connectionId)) ||
                  deadline(fresh, current) <= Date.now() ||
                  current.mediaVersion !== p.mediaVersion ||
                  mediaIdentity(current) !== identity
                ) {
                  stop();
                  if (!metered) await retireUnmetered().catch(() => {});
                  return;
                }
                rememberDeadline(fresh, current);
                if (draining && Date.now() >= drainUntil) return stop();
                if (closed || client.readyState !== WebSocket.OPEN) return;
                client.send(data, { binary }, (error) => {
                  if (error) stop();
                });
              } catch {
                stop();
              }
            });
          });
        });
      } catch {
        if (!socket.destroyed) {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
        }
      } finally {
        this.pendingUpgrades.delete(socket);
        socket.off("close", forgetUpgrade);
      }
    });
    app.get(
      "/rtc/validate",
      {
        config: { rateLimit: false },
        onRequest: authenticatedRateLimit(app, async (req) => {
          try {
            const { m, p } = await this.authorize(
              (req.query as any).access_token ?? "",
            );
            return `${m.id}:${p.id}`;
          } catch {
            return undefined;
          }
        }),
      },
      async (req, reply) => {
        try {
          await this.authorize((req.query as any).access_token ?? "");
          return { ok: true };
        } catch {
          return reply.code(403).send({ error: "Media access denied" });
        }
      },
    );
  }
  close() {
    this.closing = true;
    for (const socket of this.pendingUpgrades) socket.destroy();
    this.pendingUpgrades.clear();
    for (const set of this.sockets.values())
      for (const ws of set) ws.terminate();
    this.sockets.clear();
  }
}
