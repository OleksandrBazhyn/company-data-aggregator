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
const TIMEOUT_MS = 15_000;

export async function request<T>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...init,
    // The URL may hold a tax number, the answer personal data: not for the disk.
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const retryAfter = Number(response.headers.get('Retry-After'));
    throw new ApiError(response.status, retryAfter || undefined);
  }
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

export async function signInWithGoogle(idToken: string): Promise<Session> {
  const session = await request<Partial<Session>>('/auth/google', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
  if (!session.accessToken) throw new Error('The API gave no session');
  return { accessToken: session.accessToken, user: asUser(session.user) };
}
