import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'crypto';
import {
  AGENT_LINK_MAX_LIFETIME_S,
  AGENT_TOKEN_TTL_MS,
  AgentAuthService,
} from './agent-auth.service';

const JWT_SECRET = 'unit-test-secret-0123456789abcdef';
const PORTAL_KEY = 'portal-shared-key-0123456789abcdefghijkl';
const NOW = Date.UTC(2026, 0, 1);
const NOW_S = Math.floor(NOW / 1000);

function service(settings: Record<string, string>) {
  return new AgentAuthService(new ConfigService({ JWT_SECRET, ...settings }));
}

/** What the portal does, per docs/agent-portal-links.md. */
function portalSign(qu: string, userid: string, exp: number, key = PORTAL_KEY) {
  return createHmac('sha256', key).update(`${qu}|${userid}|${exp}`).digest('hex');
}

describe('AgentAuthService', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  describe('without AGENT_PORTAL_API_KEY', () => {
    const auth = () => service({});

    it('is not enforced and lets everyone through, as before', () => {
      expect(auth().enforced).toBe(false);
      expect(auth().access({})).toEqual({ kind: 'open' });
      expect(auth().mayOpenServiceCall({}, { qu: 'Q1', userid: 'U1' })).toBe(true);
    });

    it('warns at startup', () => {
      auth();
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('AGENT_PORTAL_API_KEY'));
    });
  });

  it('refuses to start with a weak key', () => {
    expect(() => service({ AGENT_PORTAL_API_KEY: 'too-short' })).toThrow(/AGENT_PORTAL_API_KEY/);
    expect(() => service({ AGENT_PORTAL_API_KEY: 'replace-with-a-long-random-value-0123456789' })).toThrow(
      /AGENT_PORTAL_API_KEY/,
    );
  });

  describe('with AGENT_PORTAL_API_KEY', () => {
    let auth: AgentAuthService;
    beforeEach(() => {
      auth = service({ AGENT_PORTAL_API_KEY: PORTAL_KEY });
    });

    it('lets nobody in without the key or a token', () => {
      expect(auth.enforced).toBe(true);
      expect(auth.access({}, NOW)).toBeNull();
      expect(auth.access({ 'x-api-key': 'wrong' }, NOW)).toBeNull();
      expect(auth.access({ 'x-agent-token': 'junk' }, NOW)).toBeNull();
    });

    it('lets the portal server in with the key', () => {
      expect(auth.access({ 'x-api-key': PORTAL_KEY }, NOW)).toEqual({ kind: 'server' });
    });

    describe('signed links', () => {
      const exp = NOW_S + 600;

      it('accepts a link signed as the docs describe', () => {
        expect(auth.isSignedLink('Q1', 'U1', String(exp), portalSign('Q1', 'U1', exp), NOW)).toBe(true);
        expect(
          auth.isSignedLink('Q1', 'U1', exp, portalSign('Q1', 'U1', exp).toUpperCase(), NOW),
        ).toBe(true);
      });

      it('rejects another call, another agent, a moved expiry or another key', () => {
        const sig = portalSign('Q1', 'U1', exp);
        expect(auth.isSignedLink('Q2', 'U1', exp, sig, NOW)).toBe(false);
        expect(auth.isSignedLink('Q1', 'U2', exp, sig, NOW)).toBe(false);
        expect(auth.isSignedLink('Q1', 'U1', exp + 1, sig, NOW)).toBe(false);
        expect(
          auth.isSignedLink('Q1', 'U1', exp, portalSign('Q1', 'U1', exp, 'some-other-key'), NOW),
        ).toBe(false);
      });

      it('rejects an expired link, and one set to expire too far ahead', () => {
        const old = NOW_S - 3600;
        expect(auth.isSignedLink('Q1', 'U1', old, portalSign('Q1', 'U1', old), NOW)).toBe(false);
        const far = NOW_S + AGENT_LINK_MAX_LIFETIME_S + 3600;
        expect(auth.isSignedLink('Q1', 'U1', far, portalSign('Q1', 'U1', far), NOW)).toBe(false);
      });

      it('rejects junk', () => {
        for (const [e, s] of [
          [undefined, undefined],
          ['', ''],
          ['soon', portalSign('Q1', 'U1', exp)],
          [String(exp), 42],
        ] as const) {
          expect(auth.isSignedLink('Q1', 'U1', e, s, NOW)).toBe(false);
        }
        expect(auth.isSignedLink('', 'U1', exp, portalSign('', 'U1', exp), NOW)).toBe(false);
      });
    });

    describe('agent tokens', () => {
      it('round-trip their claims until they expire', () => {
        const token = auth.issueToken({ q: 'Q1', u: 'U1', t: 'TKT-1' }, NOW);
        expect(auth.readToken(token, NOW + 1000)).toEqual({
          q: 'Q1',
          u: 'U1',
          t: 'TKT-1',
          exp: NOW + AGENT_TOKEN_TTL_MS,
        });
        expect(auth.readToken(token, NOW + AGENT_TOKEN_TTL_MS + 1)).toBeNull();
      });

      it('cannot be edited to cover another ticket', () => {
        const token = auth.issueToken({ q: 'Q1', u: 'U1', t: 'TKT-1' }, NOW);
        const [, sig] = token.split('.');
        const forged = Buffer.from(
          JSON.stringify({ q: 'Q1', u: 'U1', t: 'TKT-2', exp: NOW + AGENT_TOKEN_TTL_MS }),
        ).toString('base64url');
        expect(auth.readToken(`${forged}.${sig}`, NOW)).toBeNull();
      });

      it('are signed with the server secret, not the portal key', () => {
        const token = auth.issueToken({ q: 'Q1', u: 'U1', t: 'TKT-1' }, NOW);
        const otherServer = new AgentAuthService(
          new ConfigService({ JWT_SECRET: 'another-server-secret-0123456789', AGENT_PORTAL_API_KEY: PORTAL_KEY }),
        );
        expect(otherServer.readToken(token, NOW)).toBeNull();
      });

      it('identify the agent on later requests', () => {
        const token = auth.issueToken({ q: 'Q1', u: 'U1', t: 'TKT-1' }, NOW);
        expect(auth.access({ 'x-agent-token': token }, NOW)).toEqual({
          kind: 'agent',
          claims: expect.objectContaining({ q: 'Q1', t: 'TKT-1' }),
        });
      });
    });

    describe('opening a service call', () => {
      const exp = NOW_S + 600;

      it('needs a signed link, the key, or a token for the same call', () => {
        const token = auth.issueToken({ q: 'Q1', u: 'U1', t: 'TKT-1' }, NOW);
        const call = { qu: 'Q1', userid: 'U1' };

        expect(auth.mayOpenServiceCall({}, call, NOW)).toBe(false);
        expect(
          auth.mayOpenServiceCall({}, { ...call, exp, sig: portalSign('Q1', 'U1', exp) }, NOW),
        ).toBe(true);
        expect(auth.mayOpenServiceCall({ 'x-api-key': PORTAL_KEY }, call, NOW)).toBe(true);
        expect(auth.mayOpenServiceCall({ 'x-agent-token': token }, call, NOW)).toBe(true);
        expect(
          auth.mayOpenServiceCall({ 'x-agent-token': token }, { qu: 'Q2', userid: 'U1' }, NOW),
        ).toBe(false);
      });
    });

    describe('scope checks', () => {
      const agent = {
        kind: 'agent' as const,
        claims: { q: 'Q1', u: 'U1', t: 'TKT-1', exp: NOW + 1 },
      };

      it("allow the agent's own ticket and service call", () => {
        expect(() => auth.assertTicket(agent, 'TKT-1')).not.toThrow();
        expect(() => auth.assertTicket(agent, ' tkt-1 ')).not.toThrow();
        expect(() => auth.assertServiceCall(agent, 'Q1')).not.toThrow();
      });

      it('refuse any other', () => {
        expect(() => auth.assertTicket(agent, 'TKT-2')).toThrow(ForbiddenException);
        expect(() => auth.assertTicket(agent, '')).toThrow(ForbiddenException);
        expect(() => auth.assertServiceCall(agent, 'Q2')).toThrow(ForbiddenException);
      });

      it('do not limit the portal server or the open mode', () => {
        expect(() => auth.assertTicket({ kind: 'server' }, 'TKT-2')).not.toThrow();
        expect(() => auth.assertTicket({ kind: 'open' }, 'TKT-2')).not.toThrow();
      });
    });
  });
});
