import * as crypto from 'crypto';
import type { Request } from 'express';
import {
  OAuthStatePayload,
  OAUTH_STATE_TTL_MS,
  deriveOAuthStateKey,
  readCookie,
  signOAuthState,
  verifyOAuthState,
} from './oauth-state';

describe('oauth-state', () => {
  const SECRET = 'test-supabase-jwt-secret';
  const key = deriveOAuthStateKey(SECRET);
  const NOW = 1_800_000_000_000;

  const payload = (
    overrides: Partial<OAuthStatePayload> = {},
  ): OAuthStatePayload => ({
    state: 'abc123',
    provider: 'google',
    codeVerifier: 'verifier',
    mode: 'login',
    exp: NOW + OAUTH_STATE_TTL_MS,
    ...overrides,
  });

  describe('verifyOAuthState', () => {
    it('returns the payload for an authentic, unexpired, matching cookie', () => {
      const cookie = signOAuthState(payload(), key);
      expect(verifyOAuthState(cookie, 'abc123', 'google', key, NOW)).toEqual(
        payload(),
      );
    });

    it('accepts a cookie verified with a key re-derived from the same secret (restart)', () => {
      const cookie = signOAuthState(payload(), key);
      const keyAfterRestart = deriveOAuthStateKey(SECRET);
      expect(
        verifyOAuthState(cookie, 'abc123', 'google', keyAfterRestart, NOW),
      ).not.toBeNull();
    });

    it('rejects a tampered body', () => {
      const [, sig] = signOAuthState(payload(), key).split('.');
      const forgedBody = Buffer.from(
        JSON.stringify(payload({ mode: 'signup' })),
      ).toString('base64url');
      expect(
        verifyOAuthState(`${forgedBody}.${sig}`, 'abc123', 'google', key, NOW),
      ).toBeNull();
    });

    it('rejects a tampered signature', () => {
      const [body] = signOAuthState(payload(), key).split('.');
      expect(
        verifyOAuthState(`${body}.AAAA`, 'abc123', 'google', key, NOW),
      ).toBeNull();
    });

    it('rejects a cookie signed with a different secret', () => {
      const otherKey = deriveOAuthStateKey('some-other-secret');
      const cookie = signOAuthState(payload(), otherKey);
      expect(verifyOAuthState(cookie, 'abc123', 'google', key, NOW)).toBeNull();
    });

    it('rejects a cookie signed with the raw Supabase secret instead of the derived key', () => {
      const body = Buffer.from(JSON.stringify(payload())).toString('base64url');
      const sig = crypto
        .createHmac('sha256', SECRET)
        .update(body)
        .digest('base64url');
      expect(
        verifyOAuthState(`${body}.${sig}`, 'abc123', 'google', key, NOW),
      ).toBeNull();
    });

    it('rejects an expired cookie', () => {
      const cookie = signOAuthState(payload({ exp: NOW }), key);
      expect(verifyOAuthState(cookie, 'abc123', 'google', key, NOW)).toBeNull();
      expect(
        verifyOAuthState(cookie, 'abc123', 'google', key, NOW - 1),
      ).not.toBeNull();
    });

    it('rejects a cookie issued for another provider', () => {
      const cookie = signOAuthState(payload({ provider: 'google' }), key);
      expect(
        verifyOAuthState(cookie, 'abc123', 'discord', key, NOW),
      ).toBeNull();
    });

    it('rejects when the query state does not match the cookie', () => {
      const cookie = signOAuthState(payload(), key);
      expect(
        verifyOAuthState(cookie, 'someone-elses-state', 'google', key, NOW),
      ).toBeNull();
    });

    it.each([
      ['missing cookie', undefined, 'abc123'],
      ['missing query state', 'x.y', undefined],
      ['no separator', 'garbage', 'abc123'],
      ['too many parts', 'a.b.c', 'abc123'],
      ['empty string', '', 'abc123'],
    ])('rejects %s', (_label, cookie, queryState) => {
      expect(
        verifyOAuthState(cookie, queryState, 'google', key, NOW),
      ).toBeNull();
    });

    it('rejects a correctly signed body that is not valid JSON', () => {
      const body = Buffer.from('not json').toString('base64url');
      const sig = crypto
        .createHmac('sha256', key)
        .update(body)
        .digest('base64url');
      expect(
        verifyOAuthState(`${body}.${sig}`, 'abc123', 'google', key, NOW),
      ).toBeNull();
    });
  });

  describe('readCookie', () => {
    const req = (cookie?: string) =>
      ({ headers: cookie === undefined ? {} : { cookie } }) as Request;

    it('reads the named cookie among others', () => {
      expect(
        readCookie(req('a=1; oauth_state=xyz.sig; b=2'), 'oauth_state'),
      ).toBe('xyz.sig');
    });

    it('URL-decodes the value', () => {
      expect(readCookie(req('oauth_state=a%2Eb'), 'oauth_state')).toBe('a.b');
    });

    it('does not match a cookie whose name only ends with the target', () => {
      expect(
        readCookie(req('x_oauth_state=nope'), 'oauth_state'),
      ).toBeUndefined();
    });

    it('returns undefined when there is no cookie header', () => {
      expect(readCookie(req(), 'oauth_state')).toBeUndefined();
    });
  });
});
