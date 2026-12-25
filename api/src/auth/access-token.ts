import { JwtService } from '@nestjs/jwt';
import * as z from 'zod';
import { Role } from '../generated/prisma/enums.js';

const ALGORITHM = 'HS256';
/** Short: a request does not ask the database about its user (D-19). */
const TTL_SEC = 15 * 60;

/** Who makes the request. */
export interface AuthUser {
  id: string;
  role: Role;
}

const claims = z.object({
  sub: z.string().min(1),
  role: z.enum(Role),
  // The library checks `exp` only when there is one.
  exp: z.number(),
});

const jwt = new JwtService();

export function signAccessToken(secret: string, user: AuthUser): string {
  return jwt.sign(
    { sub: user.id, role: user.role },
    { secret, algorithm: ALGORITHM, expiresIn: TTL_SEC },
  );
}

/** `undefined` for anything but a token this service could have issued. */
export function verifyAccessToken(
  secret: string,
  token: string,
): AuthUser | undefined {
  try {
    const payload = jwt.verify<object>(token, {
      secret,
      algorithms: [ALGORITHM],
      maxAge: TTL_SEC,
    });
    const { sub, role } = claims.parse(payload);
    return { id: sub, role };
  } catch {
    return undefined;
  }
}
