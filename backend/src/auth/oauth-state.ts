import * as crypto from 'crypto';
import type { Request } from 'express';
import type { OAuthProvider } from './oauth.service';

/**
 * OAuth `state` lives in a signed, httpOnly cookie instead of process memory,
 * so a login survives a backend restart or lands on a different replica
 * (NSB-89). The cookie also binds `state` to the browser that started the
 * flow, which closes login CSRF.
 */

export const OAUTH_STATE_COOKIE = 'oauth_state';
export const OAUTH_STATE_COOKIE_PATH = '/api/auth/oauth';
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/** Domain separator for key derivation. Bump the suffix to invalidate all in-flight states. */
const KEY_CONTEXT = 'nsbe-oauth-state-v1';

export interface OAuthStatePayload {
  state: string;
  provider: OAuthProvider;
  codeVerifier?: string;
  /** `login` refuses new Member creation; `signup` / omitted allow create. */
  mode?: 'login' | 'signup';
  /** Expiry, epoch milliseconds. */
  exp: number;
}

/**
 * Derive the HMAC key from the Supabase JWT secret. Never sign state with the
 * raw secret: anything signed with it could be mistaken for an access token.
 */
export function deriveOAuthStateKey(supabaseJwtSecret: string): Buffer {
  return crypto
    .createHmac('sha256', supabaseJwtSecret)
    .update(KEY_CONTEXT)
    .digest();
}

function mac(body: string, key: Buffer): string {
  return crypto.createHmac('sha256', key).update(body).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function signOAuthState(
  payload: OAuthStatePayload,
  key: Buffer,
): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${mac(body, key)}`;
}

/**
 * Returns the payload only if the cookie is authentic, unexpired, for this
 * provider, and carries the same `state` the provider echoed back.
 */
export function verifyOAuthState(
  cookieValue: string | undefined,
  queryState: string | undefined,
  provider: OAuthProvider,
  key: Buffer,
  now: number = Date.now(),
): OAuthStatePayload | null {
  if (!cookieValue || !queryState) return null;

  const parts = cookieValue.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!safeEqual(sig, mac(body, key))) return null;

  let payload: OAuthStatePayload;
  try {
    payload = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as OAuthStatePayload;
  } catch {
    return null;
  }

  if (
    !payload ||
    typeof payload.state !== 'string' ||
    typeof payload.exp !== 'number'
  ) {
    return null;
  }
  if (payload.exp <= now) return null;
  if (payload.provider !== provider) return null;
  if (!safeEqual(payload.state, queryState)) return null;

  return payload;
}

/** Read one cookie from the raw header (no cookie-parser dependency). */
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers?.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() !== name) continue;
    const raw = part.slice(idx + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}
