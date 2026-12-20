export type Branding = {
  brandName: string;
  headline: string;
  description: string;
  accentColor: string;
  backgroundColor: string;
  font: "sans" | "serif" | "system";
  borderRadius: "square" | "rounded" | "pill";
  logoUrl?: string;
  backgroundUrl?: string;
  supportUrl?: string;
  supportLabel?: string;
  footerText?: string;
  showHostButton: boolean;
};

export type Config = {
  edition: "hosted" | "self-hosted";
  brandName: string;
  recordingAvailable: boolean;
  mediaAvailable: boolean;
  phoneAvailable: boolean;
  creationRequiresKey: boolean;
  branding?: Branding;
  portalOrigin?: string;
  meetingOrigin?: string;
};

export type Participant = {
  id: string;
  name: string;
  role: "host" | "participant" | "viewer";
  moderator?: boolean;
  moderatorRevision?: number;
  status: "waiting" | "admitted" | "kicked" | "banned" | "left";
  audioAllowed: boolean;
  videoAllowed: boolean;
  screenShareAllowed: boolean;
  mediaVersion: number;
  cameraConsentVersion?: number;
  mediaIdentity?: string;
  breakoutId: string | null;
  webinarLocation?: "backstage" | "stage";
  webinarBackstage?: boolean;
  mediaAllowed?: boolean;
  enforcementPending?: boolean;
  handRaised?: boolean;
  transport: "browser" | "phone";
  phone?: {
    muted: boolean;
    handRaised: boolean;
    canBanCallerId: boolean;
  };
};

export function participantMediaIdentity(
  participant: Pick<Participant, "id" | "mediaIdentity">,
): string {
  return participant.mediaIdentity ?? participant.id;
}

export type PhoneAccess = {
  enabled: boolean;
  locator?: string;
  dialInNumber?: string;
  sipAddress?: string;
};

export type ChatMode = "everyone" | "host-only" | "disabled";

export type ReactionKind =
  | "like"
  | "applause"
  | "love"
  | "laugh"
  | "surprised"
  | "celebrate";
export type Reaction = {
  id: string;
  participantId: string;
  mediaIdentity: string;
  mediaVersion: number;
  scope: string;
  kind: ReactionKind;
  createdAt: number;
  expiresAt: number;
};

export type MeetingState = {
  reactions?: { serverTime: number; items: Reaction[] };
  meeting: {
    code: string;
    title: string;
    mode: "meeting" | "webinar";
    spotlightParticipantId?: string | null;
    webinar?: {
      presenters: number;
      viewers: number;
      presenterLimit: number;
      viewerLimit: number;
      phase: "backstage" | "live" | "ended";
      revision: number;
      canManage: boolean;
    };
    locked: boolean;
    ended: boolean;
    cleanupPending?: boolean;
    controllerId?: string;
    controlRevision?: number;
    hostAbsentSince?: number;
    canEnd?: boolean;
    participantLimit?: number;
    attendeeCount: number;
    startedAt?: number;
    deadlineAt?: number;
    usage?: null | {
      window: { start: number; end: number };
      participantSeconds: {
        limit: number | null;
        used: number;
        reserved: number;
        available: number | null;
      };
      recordingSeconds?: {
        limit: number;
        used: number;
        reserved: number;
        available: number;
      };
      blocked: boolean;
    };
    recordingAllowed: boolean;
    chatMode?: ChatMode;
    recordingAvailable?: boolean;
    recordingActive?: boolean;
    createdAt: string;
    hostEmailVerified?: boolean;
    breakouts?: { id: string; name: string }[];
  };
  me: Participant;
  participants: Participant[];
  messages: {
    id: string;
    sequence?: number;
    senderId?: string;
    recipientId?: string;
    deleted?: boolean;
    name: string;
    text: string;
    createdAt: string;
  }[];
  recordings: {
    id: string;
    status: string;
    createdAt: string;
    expiresAt?: string;
    error?: string;
  }[];
  revision: number;
};

export type RecordingArchive = {
  title: string;
  recordings: {
    id: string;
    status: string;
    createdAt: number;
    expiresAt?: number;
    error?: string;
  }[];
};

export class ApiTransportError extends Error {}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
}

export function retryAfterMs(
  value: string | null,
  now = Date.now(),
): number | undefined {
  if (!value?.trim()) return undefined;
  const text = value.trim();
  const delay = /^\d+$/.test(text)
    ? Number(text) * 1000
    : Date.parse(text) - now;
  return Number.isFinite(delay) && delay >= 0 ? delay : undefined;
}

export async function api<T>(
  path: string,
  body?: unknown,
  method?: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<T> {
  // A pending fetch blocks the next poll and can leave meeting controls busy.
  // Bound the body read too. A timed-out write may already have committed.
  const verb = method ?? (body === undefined ? "GET" : "POST");
  const deadline = AbortSignal.timeout(timeoutMs ?? (verb === "GET" ? 10000 : 30000));
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const response = await fetch(`/api${path}`, {
      method: verb,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: requestSignal,
      headers:
        body === undefined
          ? {}
          : {
              "Content-Type": "application/json",
              "X-Requested-With": "MeetingPlatform",
            },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      // A stalled error body must not turn a known denial into a retry.
      signal?.throwIfAborted();
      throw new ApiError(
        data?.error ?? `Request failed (${response.status}).`,
        response.status,
        retryAfterMs(response.headers.get("Retry-After")),
      );
    }
    return await response.json().catch(() => {
      throw new ApiTransportError("The server response was incomplete.");
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ApiError) throw error;
    if (deadline.aborted)
      throw new ApiTransportError(verb === "GET"
        ? "The request timed out."
        : "The request timed out. Check whether the change took effect before retrying.");
    throw error;
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "The request failed. Please try again.";
}

export function meetingPath(code: string, suffix = ""): string {
  return `/meetings/${encodeURIComponent(code)}${suffix}`;
}
