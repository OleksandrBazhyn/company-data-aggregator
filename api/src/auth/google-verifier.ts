import { Logger } from '@nestjs/common';
import type { OAuth2Client } from 'google-auth-library';
import * as z from 'zod';

const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

/** Who Google says is signing in; the email is one Google has verified. */
export interface GoogleIdentity {
  sub: string;
  email: string;
  /** The organization of the account; a private account has none. */
  hostedDomain?: string;
  name?: string;
}

export abstract class GoogleTokenVerifier {
  /**
   * `undefined` for a token which must not be trusted. Rejects when Google
   * cannot be asked, which says nothing about the token.
   */
  abstract verify(
    idToken: string,
    clientId: string,
  ): Promise<GoogleIdentity | undefined>;
}

const claims = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  email_verified: z.literal(true),
  hd: z.string().optional(),
  name: z.string().optional(),
});

// Anything else in place of the keys, such as an empty body or a login page.
const keys = z
  .record(z.string(), z.string().startsWith('-----BEGIN'))
  .refine((certs) => Object.keys(certs).length > 0);

class UnusableKeys extends Error {
  override name = 'UnusableGoogleKeys';

  constructor() {
    super('Google gave no usable keys');
  }
}

// Why the library refused, told by the start of its message: the rest of the
// message quotes the token, so only these words reach the log.
const REFUSALS: readonly (readonly [string, string])[] = [
  ['Wrong recipient', 'audience'],
  ['Invalid issuer', 'issuer'],
  ['Token used too late', 'expired'],
  ['Token used too early', 'not yet valid'],
  ['Invalid token signature', 'signature'],
  ['No pem found', 'key'],
  ['Wrong number of segments', 'malformed'],
  ["Can't parse token", 'malformed'],
];

function refusal(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.some((issue) => issue.path[0] === 'email_verified')
      ? 'email not verified'
      : 'claims';
  }
  const message = error instanceof Error ? error.message : '';
  return REFUSALS.find(([start]) => message.startsWith(start))?.[1] ?? 'other';
}

export class GoogleIdTokenVerifier extends GoogleTokenVerifier {
  private readonly logger = new Logger(GoogleIdTokenVerifier.name);
  private client: OAuth2Client;
  private fetching?: ReturnType<GoogleIdTokenVerifier['fetchKeys']>;

  constructor(private readonly createClient: () => OAuth2Client) {
    super();
    this.client = createClient();
  }

  async verify(
    idToken: string,
    clientId: string,
  ): Promise<GoogleIdentity | undefined> {
    // Apart from the check, so that a network failure is not taken for a bad
    // token.
    const certs = await this.keys();
    try {
      // Signature, audience, issuer and expiry. Its errors quote the token.
      const ticket = await this.client.verifySignedJwtWithCertsAsync(
        idToken,
        certs,
        clientId,
        ISSUERS,
      );
      const { sub, email, hd, name } = claims.parse(ticket.getPayload());
      return { sub, email, hostedDomain: hd, name };
    } catch (error) {
      this.logger.warn(`Google ID token refused: ${refusal(error)}`);
      return undefined;
    }
  }

  /** One request for all who wait, so that an outage is not asked about by each. */
  private keys() {
    this.fetching ??= this.fetchKeys().finally(() => {
      this.fetching = undefined;
    });
    return this.fetching;
  }

  /** The library caches the keys for as long as Google allows. */
  private async fetchKeys() {
    const { certs } = await this.client.getFederatedSignonCerts();
    if (!keys.safeParse(certs).success) {
      // The library has cached the answer too: only a new client asks again.
      this.client = this.createClient();
      throw new UnusableKeys();
    }
    return certs;
  }
}
