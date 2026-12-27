import { createHash, randomBytes } from 'node:crypto';
import type { CookieOptions } from 'express';

/** `__Host-`: the browser takes it only with `Secure`, `Path=/` and no domain. */
export const REFRESH_COOKIE = '__Host-refresh';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Renewed by every rotation, up to `SESSION_TTL_MS`. */
export const REFRESH_TTL_MS = 7 * DAY_MS;

/**
 * From the sign-in. A refresh does not ask Google, so this is how long somebody
 * removed there, but not disabled here, can stay signed in.
 */
export const SESSION_TTL_MS = 30 * DAY_MS;

/**
 * For this long a used token is answered again while nothing that followed it
 * has been used: the answer with its successor may never have arrived.
 */
export const REUSE_GRACE_MS = 60 * 1000;

export const REFRESH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'strict',
  path: '/',
} satisfies CookieOptions;

// 32 bytes in base64url.
const TOKEN = /^[\w-]{43}$/;

export const newRefreshToken = () => randomBytes(32).toString('base64url');

/** What is stored: a stolen table gives no token. */
export const hashRefreshToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');

/** The refresh token of a `Cookie` header, if there is one of the right form. */
export function refreshTokenOf(header = ''): string | undefined {
  const prefix = `${REFRESH_COOKIE}=`;
  const value = header
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);
  return value && TOKEN.test(value) ? value : undefined;
}
