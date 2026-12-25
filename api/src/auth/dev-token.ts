// For a local run without a Google client: a token of no stored user.
import { randomUUID } from 'node:crypto';
import { signAccessToken } from './access-token.js';

const secret = process.env['JWT_SECRET'];

if (secret) {
  console.log(signAccessToken(secret, { id: randomUUID(), role: 'USER' }));
} else {
  console.error('JWT_SECRET is not set');
  process.exitCode = 1;
}
