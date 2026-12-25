import { signAccessToken } from '../src/auth/access-token.js';

export const TEST_JWT_SECRET = 'invented-jwt-secret-of-the-e2e-tests';

/** The header of a signed-in caller. */
export const authorization = () =>
  `Bearer ${signAccessToken(TEST_JWT_SECRET, { id: 'e2e-user', role: 'USER' })}`;
