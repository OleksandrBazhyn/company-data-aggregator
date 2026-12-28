// For a local run without a Google client: a token of no stored user.
import { randomUUID } from 'node:crypto';
import { accessTokenKey, signAccessToken } from './access-token.js';

const secret = process.env['JWT_SECRET'];

if (secret) {
  const key = accessTokenKey(secret, process.env['AUTH_DEMO_LOGIN'] === 'true');
  console.log(signAccessToken(key, { id: randomUUID(), role: 'USER' }));
} else {
  console.error('JWT_SECRET is not set');
  process.exitCode = 1;
}
