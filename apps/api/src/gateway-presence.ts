import type { Meeting, Participant, Store } from "./store.js";
import {
  gatewayPresenceExpired,
  GATEWAY_PRESENCE_MS,
  ownsGatewayConnection,
} from "./media-identity.js";
import {
  meetingDeadline,
  participantMediaAllowed,
  refreshHostPresence,
} from "./meeting-limits.js";

export function gatewayDeadline(m: Meeting, p: Participant, now = Date.now()) {
  return Math.min(
    p.expiresAt,
    meetingDeadline(m, now),
    p.phone?.leaseExpiresAt ?? Infinity,
    p.gatewayPresenceUntil ?? 0,
  );
}

type Renewal = {
  member: Participant;
  connectionId: string;
  active: () => boolean;
  resolve: (deadline: number | null) => void;
  reject: (reason: unknown) => void;
};

type Batch = {
  timer: ReturnType<typeof setTimeout>;
  renewals: Renewal[];
};

// Meetings are stored as a single document. Renew nearby heartbeats under one
// row lock instead of rewriting the entire roster once per connected socket.
const WINDOW_MS = 200;

export class GatewayPresence {
  private pending = new Map<string, Batch>();
  private closed = false;

  constructor(private store: Pick<Store, "change">) {}

  renew(
    code: string,
    member: Participant,
    connectionId: string,
    deadline: number,
    active: () => boolean,
  ): Promise<number | null> {
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      let batch = this.pending.get(code);
      if (!batch) {
        const timer = setTimeout(() => this.flush(code), WINDOW_MS);
        batch = { timer, renewals: [] };
        this.pending.set(code, batch);
      }
      batch.renewals.push({ member, connectionId, active, resolve, reject });
      if (deadline <= Date.now() + WINDOW_MS) void this.flush(code);
    });
  }

  private async flush(code: string) {
    const batch = this.pending.get(code);
    if (!batch) return;
    clearTimeout(batch.timer);
    this.pending.delete(code);
    const { renewals } = batch;
    try {
      const deadlines = await this.store.change(code, (state) => {
        // The lock may have taken longer than the socket's remaining lease.
        const now = Date.now();
        const byId = new Map(state.participants.map((p) => [p.id, p]));
        return renewals.map(({ member, connectionId, active }) => {
          const live = byId.get(member.id);
          if (
            this.closed ||
            !active() ||
            !live ||
            !ownsGatewayConnection(live, member, connectionId) ||
            gatewayPresenceExpired(live, now) ||
            !participantMediaAllowed(state, live, now)
          )
            return null;
          live.gatewayPresenceUntil = now + GATEWAY_PRESENCE_MS;
          refreshHostPresence(state, live, now);
          return gatewayDeadline(state, live, now);
        });
      });
      // Never acknowledge a lease before commit.
      renewals.forEach((item, i) =>
        item.resolve(this.closed ? null : deadlines[i]),
      );
    } catch (error) {
      for (const item of renewals) item.reject(error);
    }
  }

  close() {
    this.closed = true;
    for (const { timer, renewals } of this.pending.values()) {
      clearTimeout(timer);
      for (const item of renewals) item.resolve(null);
    }
    this.pending.clear();
  }
}
