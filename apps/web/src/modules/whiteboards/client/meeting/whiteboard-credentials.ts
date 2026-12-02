import { buildWhiteboardConnectUrl } from "@orbmeet/whiteboard-core/protocol";
import { decodeUnverifiedWhiteboardJwtPayload } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import type { WhiteboardConnectAttempt } from "@orbmeet/whiteboard-client/react";

/** A document credential is replaced this long before it expires. */
const WHITEBOARD_TOKEN_REFRESH_BUFFER_MS = 60 * 1000;

/** What the client reads from a whiteboard token. The server verifies it; this only reads it. */
interface WhiteboardAccessState {
  token: string | null;
  whiteboardUrl: string | null;
  /** When it expires, on this browser's clock. */
  expiresAt: number | null;
  connectionId: string | null;
  participantBound: boolean;
  canEditWhiteboard: boolean;
  canManageWhiteboard: boolean;
}

/**
 * A socket that keeps failing without ever coming online reuses its token for
 * this long before minting another: a sync-server outage costs each client
 * one mint per window, not one per reconnect attempt.
 */
export const REMINT_WHILE_OFFLINE_MS = 30_000;

/**
 * How long one mint may stay unanswered. Concurrent callers share the request,
 * and the socket waits on it, so a mint that never answers must end as a
 * failure for anything to retry or report it. A late answer is discarded.
 */
export const MINT_TIMEOUT_MS = 10_000;

function withinMintDeadline<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Whiteboard access request timed out")), MINT_TIMEOUT_MS);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface MintedWhiteboardAccess {
  token: string;
  whiteboardUrl: string;
  documentId: string;
  documentTitle: string;
}

/** One document credential, and what it was minted against. */
export interface WhiteboardCredential {
  access: WhiteboardAccessState;
  documentId: string;
  documentTitle: string | null;
  /**
   * The surface revision current when it was requested. The server mints for
   * the board it presents at that moment, so a credential minted at or after
   * a revision is the truth for it even when room metadata still lags.
   */
  revision: number;
  mintedAt: number;
}

export interface WhiteboardCredentialsOptions {
  connectionId: string;
  /**
   * The document credential the join handed over, if the surface was open,
   * and when the join response arrived: the token has been ageing since then,
   * however much later this is built.
   */
  initial: {
    token: string | null;
    url: string | null;
    documentId: string | null;
    documentTitle: string | null;
    receivedAt: number;
  };
  mint: () => Promise<MintedWhiteboardAccess>;
  onChange: () => void;
  now?: () => number;
}

/**
 * The credential half of a whiteboard session: which document token this
 * participant holds, and whether it is still good for what the meeting shows.
 *
 * There is no fencing: a mint answers for the revision it was requested at,
 * and whether that is good enough is decided by comparing, never by
 * remembering which request came last.
 */
export class WhiteboardCredentials {
  private currentValue: WhiteboardCredential | null;
  private inFlight: Promise<WhiteboardCredential> | null = null;
  /** A healthy socket dropped since the last mint; its authority may have changed. */
  private droppedSinceMint = false;
  private wasOnline = false;
  private minted = false;
  private readonly now: () => number;

  constructor(private readonly options: WhiteboardCredentialsOptions) {
    this.now = options.now ?? Date.now;
    const { token, url, documentId, documentTitle, receivedAt } = options.initial;
    this.currentValue = token && url && documentId
      ? { access: accessFromToken(token, url, receivedAt), documentId, documentTitle, revision: -1, mintedAt: receivedAt }
      : null;
  }

  get current(): WhiteboardCredential | null {
    return this.currentValue;
  }

  /** Minted successfully at least once: the whiteboard service is reachable. */
  get recovered(): boolean {
    return this.minted;
  }

  get minting(): boolean {
    return this.inFlight !== null;
  }

  /**
   * Whether the held credential is bound to this connection and serves the
   * board at `surface` (regardless of whether the token has since expired).
   */
  hasCredentialFor(surface: { whiteboardId: string | null; revision: number }): boolean {
    const credential = this.currentValue;
    if (!credential) return false;
    const { access } = credential;
    if (!access.participantBound || access.connectionId !== this.options.connectionId) return false;
    return credential.documentId === surface.whiteboardId || credential.revision >= surface.revision;
  }

  /** Whether the held credential's JWT is still unexpired for new connections/HTTP. */
  isUnexpired(): boolean {
    const expiresAt = this.currentValue?.access.expiresAt;
    return Boolean(expiresAt && this.now() < expiresAt);
  }

  /**
   * Whether the held credential serves the surface at `revision` showing
   * `whiteboardId`: bound to this connection, unexpired, and for that board.
   */
  isUsableFor(surface: { whiteboardId: string | null; revision: number }): boolean {
    return this.hasCredentialFor(surface) && this.isUnexpired();
  }

  /** When the held credential should be replaced ahead of its expiry, if it expires. */
  get refreshAt(): number | null {
    const expiresAt = this.currentValue?.access.expiresAt;
    return expiresAt ? expiresAt - WHITEBOARD_TOKEN_REFRESH_BUFFER_MS : null;
  }

  /**
   * Take a credential the server issued alongside opening the surface at
   * `revision`, sparing the separate mint. Only a newer answer replaces the
   * held one, as with a mint.
   */
  accept(minted: MintedWhiteboardAccess, revision: number): void {
    if (this.currentValue && this.currentValue.revision > revision) return;
    this.currentValue = {
      access: accessFromToken(minted.token, minted.whiteboardUrl, this.now()),
      documentId: minted.documentId,
      documentTitle: minted.documentTitle,
      revision,
      mintedAt: this.now(),
    };
    this.minted = true;
    this.droppedSinceMint = false;
  }

  /** Mint for the surface at `revision`. Concurrent callers share one request. */
  mint(revision: number): Promise<WhiteboardCredential> {
    if (this.inFlight) return this.inFlight;
    const settle = () => {
      if (this.inFlight === request) this.inFlight = null;
    };
    const request: Promise<WhiteboardCredential> = withinMintDeadline(this.options.mint())
      .then((minted) => {
        const credential: WhiteboardCredential = {
          access: accessFromToken(minted.token, minted.whiteboardUrl, this.now()),
          documentId: minted.documentId,
          documentTitle: minted.documentTitle,
          revision,
          mintedAt: this.now(),
        };
        // Only a newer answer replaces the held one.
        if (!this.currentValue || this.currentValue.revision <= revision) this.currentValue = credential;
        this.minted = true;
        this.droppedSinceMint = false;
        // Settled before telling anyone: the surface may have moved on while
        // this was in flight, and the listener must be free to mint again.
        settle();
        this.options.onChange();
        return credential;
      })
      .finally(settle);
    this.inFlight = request;
    return request;
  }

  /**
   * The URI for one sync-adapter connection attempt. The held token is reused
   * unless it no longer serves the surface, the socket it was used on was
   * closed after coming online (a capability change closes sockets), the
   * sync server just rejected it as stale, or it has kept failing to come
   * online for a while.
   */
  async webSocketUri(
    surface: { whiteboardId: string | null; revision: number },
    attempt?: WhiteboardConnectAttempt,
    expectedDocumentId?: string | null,
  ): Promise<string> {
    const held = this.currentValue;
    // Only treat room metadata as "switched away" when it is actually newer
    // than the held credential. A credential minted or received at a newer
    // revision is allowed to mount and connect while LiveKit room metadata
    // still lags behind on the previous board.
    if (
      expectedDocumentId &&
      surface.whiteboardId &&
      surface.whiteboardId !== expectedDocumentId &&
      surface.revision > (held?.revision ?? -1)
    ) {
      throw new Error(
        `Whiteboard surface switched away from ${expectedDocumentId} to ${surface.whiteboardId}`,
      );
    }
    const stale = !held
      || !this.isUsableFor(surface)
      || (expectedDocumentId != null && held.documentId !== expectedDocumentId)
      || this.now() >= (this.refreshAt ?? 0)
      || this.droppedSinceMint
      // The server read these claims against D1 and found them out of date. A
      // rejected socket may never report "online", so the drop above cannot be
      // relied on to catch it; resending the token only earns the same answer.
      || attempt?.tokenRejected === true
      || (!this.wasOnline && this.now() - held.mintedAt >= REMINT_WHILE_OFFLINE_MS);
    const credential = stale ? await this.mint(surface.revision) : held;
    if (expectedDocumentId && credential.documentId !== expectedDocumentId) {
      throw new Error(
        `Whiteboard token document mismatch (expected ${expectedDocumentId}, got ${credential.documentId})`,
      );
    }
    const { token, whiteboardUrl } = credential.access;
    if (!token || !whiteboardUrl) throw new Error("Whiteboard connection is unavailable");
    return buildWhiteboardConnectUrl(whiteboardUrl, token);
  }

  /** The canvas reports its socket. Returns whether the session should re-render. */
  connectionStatusChanged(status: "online" | "offline"): boolean {
    if (status === "online") {
      const changed = !this.wasOnline;
      this.wasOnline = true;
      return changed;
    }
    // "Offline" before the first connection is only the board still loading.
    if (!this.wasOnline) return false;
    this.wasOnline = false;
    this.droppedSinceMint = true;
    return true;
  }

  get online(): boolean {
    return this.wasOnline;
  }
}

/**
 * `receivedAt` is this browser's clock when the token arrived. The token's
 * `exp` is on the server's clock, which a browser set to the wrong hour can be
 * far from, so expiry is its lifetime (`exp - iat`, one clock) counted from
 * receipt rather than `exp` compared with `Date.now()`.
 */
function accessFromToken(token: string, whiteboardUrl: string, receivedAt: number): WhiteboardAccessState {
  const claims = readTokenClaims(token);
  return {
    token,
    whiteboardUrl,
    expiresAt: claims?.lifetimeMs == null ? null : receivedAt + claims.lifetimeMs,
    connectionId: claims?.connectionId ?? null,
    participantBound: !!claims?.connectionId || claims?.service === "recorder",
    canEditWhiteboard: claims?.canEditWhiteboard ?? false,
    canManageWhiteboard: claims?.canManageWhiteboard ?? false,
  };
}

/** The claims the client acts on. The server verifies the token; this only reads it. */
function readTokenClaims(token: string): {
  lifetimeMs: number | null;
  connectionId: string | null;
  service: string | null;
  canEditWhiteboard: boolean;
  canManageWhiteboard: boolean;
} | null {
  const decoded = decodeUnverifiedWhiteboardJwtPayload(token);
  if (!decoded) return null;
  const capabilities =
    decoded.capabilities && typeof decoded.capabilities === "object"
      ? (decoded.capabilities as { canEditWhiteboard?: unknown; canManageWhiteboard?: unknown })
      : null;
  return {
    lifetimeMs: typeof decoded.exp === "number" && typeof decoded.iat === "number"
      ? (decoded.exp - decoded.iat) * 1000
      : null,
    connectionId: typeof decoded.connectionId === "string" ? decoded.connectionId : null,
    service: typeof decoded.service === "string" ? decoded.service : null,
    canEditWhiteboard: capabilities?.canEditWhiteboard === true,
    canManageWhiteboard: capabilities?.canManageWhiteboard === true,
  };
}
