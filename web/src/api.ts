export interface User {
  id: string;
  email: string;
  name: string | null;
  role: string;
}

export interface Session {
  accessToken: string;
  user: User;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterSec?: number,
  ) {
    super(`The API answered ${status}`);
  }
}

// Longer than the 10 s the API itself gives a request (D-30).
export const TIMEOUT_MS = 15_000;
// The first requests of a visit may find a free host asleep (D-52).
const WAKE_TIMEOUT_MS = 90_000;

export async function request<T>(
  path: string,
  init?: RequestInit,
  timeoutMs = TIMEOUT_MS,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...init,
    // The URL may hold a tax number, the answer personal data: not for the disk.
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const retryAfter = Number(response.headers.get('Retry-After'));
    throw new ApiError(response.status, retryAfter || undefined);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

/** A success with another body must not pass for a user. */
export function asUser(value: unknown): User {
  const user = value as Partial<User> | null | undefined;
  if (
    typeof user?.id !== 'string' ||
    !user.email ||
    (user.name !== null && typeof user.name !== 'string') ||
    !user.role
  ) {
    throw new Error('The API gave no user');
  }
  return user as User;
}

// The API takes a request with the cookie only with a header which a form of
// another page of the site cannot add.
const COOKIE_REQUEST = {
  method: 'POST',
  headers: { 'X-Requested-With': 'web' },
};

async function session(
  path: string,
  init: RequestInit,
  timeoutMs?: number,
): Promise<Session> {
  const answer = await request<Partial<Session>>(path, init, timeoutMs);
  if (!answer.accessToken) throw new Error('The API gave no session');
  return { accessToken: answer.accessToken, user: asUser(answer.user) };
}

export const signInWithGoogle = (idToken: string) =>
  session('/auth/google', {
    ...COOKIE_REQUEST,
    headers: {
      ...COOKIE_REQUEST.headers,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ idToken }),
  });

export const signInDemo = () =>
  session('/auth/demo', COOKIE_REQUEST, WAKE_TIMEOUT_MS);

export async function signInOptions() {
  const { demo, maxBulkCodes } = await request<{
    demo?: unknown;
    maxBulkCodes?: unknown;
  }>('/auth/methods', undefined, WAKE_TIMEOUT_MS);
  return {
    demo: demo === true,
    maxBulkCodes:
      typeof maxBulkCodes === 'number' ? maxBulkCodes : undefined,
  };
}

// A reload must not cancel these before the answer has set or cleared the cookie.
const OUTLIVES_PAGE = { ...COOKIE_REQUEST, keepalive: true };

/** Trades the refresh cookie for a new access token. */
export const refreshSession = (timeoutMs = WAKE_TIMEOUT_MS) =>
  session('/auth/refresh', OUTLIVES_PAGE, timeoutMs);

export const logout = () => request<void>('/auth/logout', OUTLIVES_PAGE);
