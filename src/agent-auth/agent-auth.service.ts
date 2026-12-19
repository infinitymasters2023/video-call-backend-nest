import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { agentPortalKey, roomKeySecret } from 'src/config/secrets';

/** Furthest ahead a portal link's `exp` may be (seconds). */
export const AGENT_LINK_MAX_LIFETIME_S = 24 * 60 * 60;
/** Clock difference tolerated between the portal and this server (seconds). */
const CLOCK_SKEW_S = 5 * 60;
/** How long the token an agent gets in exchange for a signed link lasts. */
export const AGENT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

/** Header a portal server sends the shared key in (server-to-server only). */
export const API_KEY_HEADER = 'x-api-key';
/** Header the InfyMeet app sends the agent token in. */
export const AGENT_TOKEN_HEADER = 'x-agent-token';

/** What one agent token allows: the service call it was issued for. */
export type AgentClaims = {
  /** Service-call (QU) number. */
  q: string;
  /** Portal user id of the agent. */
  u: string;
  /** Ticket number the service call belongs to. */
  t: string;
  /** Expiry, ms since epoch. */
  exp: number;
};

/**
 * Who is calling an agent-portal endpoint.
 * - `open`: no key configured yet, so nothing is checked (the old behaviour).
 * - `server`: the portal's own server, holding the shared key.
 * - `agent`: an agent's browser, limited to one service call and ticket.
 */
export type AgentAccess =
  | { kind: 'open' }
  | { kind: 'server' }
  | { kind: 'agent'; claims: AgentClaims };

type Headers = Record<string, string | string[] | undefined>;

function header(headers: Headers, name: string): string {
  const value = headers?.[name];
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? '';
}

function sameTicket(a: unknown, b: unknown): boolean {
  const left = String(a ?? '').trim().toLowerCase();
  return !!left && left === String(b ?? '').trim().toLowerCase();
}

/**
 * Access to the agent-portal endpoints (customer records, technicians, ticket
 * documents, invites sent on a ticket's behalf).
 *
 * Agents have no InfyMeet login, and their calls come from the browser, so the
 * shared key itself can never be handed to them: anyone could read it out of
 * the page. Instead:
 *
 * 1. The portal signs the link it opens for the agent:
 *    `sig = hex(HMAC-SHA256(AGENT_PORTAL_API_KEY, "<qu>|<userid>|<exp>"))`,
 *    with `exp` in Unix seconds.
 * 2. The app sends `qu`, `userid`, `exp` and `sig` to `service_call_info`,
 *    which returns an agent token for that one service call and its ticket.
 * 3. The app presents the token (`X-Agent-Token`) on every other agent call,
 *    and each endpoint checks the ticket or service call it touches is that one.
 *
 * The portal's own server may instead send the key itself in `X-Api-Key`.
 * Until AGENT_PORTAL_API_KEY is set, all of this is skipped (see `enforced`).
 */
@Injectable()
export class AgentAuthService {
  private readonly portalKey: string;
  private readonly secret: string;

  constructor(config: ConfigService) {
    this.portalKey = agentPortalKey(config);
    this.secret = roomKeySecret(config);
    if (!this.portalKey) {
      console.warn(
        '⚠  AGENT_PORTAL_API_KEY is not set — agent-portal endpoints (customer info, ' +
          'technicians, documents, ticket invites) are open to anyone. Set it once the ' +
          'portal signs its links.',
      );
    }
  }

  /** False until AGENT_PORTAL_API_KEY is configured. */
  get enforced(): boolean {
    return !!this.portalKey;
  }

  /** Does this request come from the portal's server, holding the key? */
  isPortalKey(value: unknown): boolean {
    return !!this.portalKey && typeof value === 'string' && this.same(value.trim(), this.portalKey);
  }

  /** Did the portal sign a link for this service call and agent, still valid? */
  isSignedLink(
    qu: string,
    userid: string,
    exp: unknown,
    sig: unknown,
    now = Date.now(),
  ): boolean {
    if (!this.portalKey || !qu || !userid) return false;
    const expires = String(exp ?? '').trim();
    if (!/^\d{1,12}$/.test(expires) || typeof sig !== 'string') return false;

    const nowS = Math.floor(now / 1000);
    const expS = Number(expires);
    if (expS < nowS - CLOCK_SKEW_S || expS > nowS + AGENT_LINK_MAX_LIFETIME_S + CLOCK_SKEW_S) {
      return false;
    }

    const expected = createHmac('sha256', this.portalKey)
      .update(`${qu}|${userid}|${expires}`)
      .digest('hex');
    return this.same(sig.trim().toLowerCase(), expected);
  }

  /** A token letting an agent's browser act on one service call and ticket. */
  issueToken(claims: Omit<AgentClaims, 'exp'>, now = Date.now()): string {
    const body = Buffer.from(
      JSON.stringify({ q: claims.q, u: claims.u, t: claims.t, exp: now + AGENT_TOKEN_TTL_MS }),
      'utf8',
    ).toString('base64url');
    return `${body}.${this.sign(body)}`;
  }

  /** The claims of a genuine, unexpired agent token, or null. */
  readToken(token: unknown, now = Date.now()): AgentClaims | null {
    if (typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const body = token.slice(0, dot);
    if (!this.same(token.slice(dot + 1), this.sign(body))) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as AgentClaims;
      if (typeof claims?.exp !== 'number' || claims.exp < now) return null;
      if (typeof claims.q !== 'string' || typeof claims.u !== 'string' || typeof claims.t !== 'string') {
        return null;
      }
      return claims;
    } catch {
      return null;
    }
  }

  /** Who is calling, from the request headers; null when nobody allowed. */
  access(headers: Headers, now = Date.now()): AgentAccess | null {
    if (!this.enforced) return { kind: 'open' };
    if (this.isPortalKey(header(headers, API_KEY_HEADER))) return { kind: 'server' };
    const claims = this.readToken(header(headers, AGENT_TOKEN_HEADER), now);
    return claims ? { kind: 'agent', claims } : null;
  }

  /**
   * May this caller look up service call `qu` for `userid`? The one agent call
   * that needs no token yet: it is where a signed link is exchanged for one.
   */
  mayOpenServiceCall(
    headers: Headers,
    request: { qu: string; userid: string; exp?: unknown; sig?: unknown },
    now = Date.now(),
  ): boolean {
    const access = this.access(headers, now);
    if (access?.kind === 'open' || access?.kind === 'server') return true;
    if (this.isSignedLink(request.qu, request.userid, request.exp, request.sig, now)) return true;
    // An agent already holding a token for this same call (a page reload,
    // or moving from the start page into the meeting).
    return (
      access?.kind === 'agent' &&
      access.claims.q === request.qu &&
      access.claims.u === request.userid
    );
  }

  /** Refuse an agent whose token is for a different ticket. */
  assertTicket(access: AgentAccess | undefined, ticketNo: unknown): void {
    if (access?.kind === 'agent' && !sameTicket(access.claims.t, ticketNo)) {
      throw new ForbiddenException('This agent session is for a different ticket.');
    }
  }

  /** Refuse an agent whose token is for a different service call. */
  assertServiceCall(access: AgentAccess | undefined, qu: unknown): void {
    if (access?.kind === 'agent' && access.claims.q !== String(qu ?? '').trim()) {
      throw new ForbiddenException('This agent session is for a different service call.');
    }
  }

  private sign(message: string): string {
    return createHmac('sha256', this.secret).update(`agent:${message}`).digest('base64url');
  }

  private same(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  }
}
