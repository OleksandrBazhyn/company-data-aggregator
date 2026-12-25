import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { generateKeyPairSync, sign } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { GoogleIdTokenVerifier } from './google-verifier.js';

// Every value here is invented; the keys stand in for those of Google.
const CLIENT_ID = 'invented-client.apps.googleusercontent.com';
const pair = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
const google = pair();
const stranger = pair();

const now = () => Math.floor(Date.now() / 1000);
const claims = () => ({
  iss: 'https://accounts.google.com',
  aud: CLIENT_ID,
  sub: 'invented-sub-1',
  email: 'Some.One@org.example',
  email_verified: true,
  hd: 'org.example',
  name: 'Some One',
  iat: now(),
  exp: now() + 3600,
});

const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

function token(
  changes: object = {},
  key = google.privateKey,
  kid = 'k1',
): string {
  const body = `${encode({ alg: 'RS256', kid })}.${encode({
    ...claims(),
    ...changes,
  })}`;
  return `${body}.${sign('sha256', Buffer.from(body), key).toString('base64url')}`;
}

describe('GoogleIdTokenVerifier', () => {
  const client = new OAuth2Client();
  const verifier = new GoogleIdTokenVerifier(() => client);
  const verify = (idToken: string) => verifier.verify(idToken, CLIENT_ID);

  beforeEach(() => {
    jest
      .spyOn(client, 'getFederatedSignonCerts')
      .mockImplementation(() =>
        Promise.resolve({ certs: { k1: google.publicKey }, format: 'PEM' }),
      );
  });

  afterEach(() => jest.restoreAllMocks());

  it('gives the identity of a token of Google', async () => {
    await expect(verify(token())).resolves.toEqual({
      sub: 'invented-sub-1',
      email: 'Some.One@org.example',
      hostedDomain: 'org.example',
      name: 'Some One',
    });
  });

  it('takes the short form of the issuer', async () => {
    await expect(
      verify(token({ iss: 'accounts.google.com' })),
    ).resolves.toBeDefined();
  });

  it('leaves the domain out when the token has none', async () => {
    const identity = await verify(token({ hd: undefined }));

    expect(identity?.hostedDomain).toBeUndefined();
  });

  it.each<[string, () => string, string]>([
    ['is for another client', () => token({ aud: 'another' }), 'audience'],
    [
      'is from another issuer',
      () => token({ iss: 'https://issuer.example' }),
      'issuer',
    ],
    [
      'has expired',
      () => token({ iat: now() - 7200, exp: now() - 3600 }),
      'expired',
    ],
    [
      'is from the future',
      () => token({ iat: now() + 3600, exp: now() + 7200 }),
      'not yet valid',
    ],
    ['has no expiry', () => token({ exp: undefined }), 'other'],
    [
      'is signed by another key',
      () => token({}, stranger.privateKey),
      'signature',
    ],
    ['has no signature', () => token().replace(/\.[^.]*$/, '.'), 'signature'],
    ['names an unknown key', () => token({}, google.privateKey, 'k2'), 'key'],
    ['is not a token', () => 'nonsense', 'malformed'],
    [
      'has an unverified email',
      () => token({ email_verified: false }),
      'email not verified',
    ],
    [
      'does not say that the email is verified',
      () => token({ email_verified: undefined }),
      'email not verified',
    ],
    ['names no email', () => token({ email: undefined }), 'claims'],
    ['names no subject', () => token({ sub: undefined }), 'claims'],
  ])('refuses a token which %s', async (_, idToken, category) => {
    const warn = jest.spyOn(Logger.prototype, 'warn');

    await expect(verify(idToken())).resolves.toBeUndefined();

    // Nothing of the token or of the message of the library, which quotes it.
    expect(warn.mock.calls).toEqual([[`Google ID token refused: ${category}`]]);
  });

  it('fails, and does not refuse, when the keys cannot be read', async () => {
    jest
      .spyOn(client, 'getFederatedSignonCerts')
      .mockImplementation(() => Promise.reject(new Error('offline')));

    await expect(verify(token())).rejects.toThrow('offline');
  });

  /** A client whose library is real and whose network answers `data`. */
  function answering(data: unknown) {
    const real = new OAuth2Client();
    const request = jest
      .spyOn(real.transporter, 'request')
      .mockImplementation(() =>
        Promise.resolve({
          data,
          headers: new Headers({ 'cache-control': 'max-age=3600' }),
        } as never),
      );
    return { real, request };
  }

  it.each<[string, unknown]>([
    ['nothing', ''],
    ['a page', '<html>Sign in to the network</html>'],
    ['null', null],
    ['a list', []],
    ['no key', {}],
    ['something else', { error: 'unavailable' }],
  ])(
    'takes %s in place of the keys for a failure, and asks again',
    async (_, data) => {
      jest.restoreAllMocks();
      const clients = [
        answering(data).real,
        answering({ k1: google.publicKey }).real,
      ];
      const recovering = new GoogleIdTokenVerifier(() => clients.shift()!);

      await expect(recovering.verify(token(), CLIENT_ID)).rejects.toThrow(
        'no usable keys',
      );
      await expect(
        recovering.verify(token(), CLIENT_ID),
      ).resolves.toBeDefined();
    },
  );

  it('asks for the keys once for sign-ins at the same time', async () => {
    const fetch = jest
      .spyOn(client, 'getFederatedSignonCerts')
      .mockImplementation(() => Promise.reject(new Error('offline')));

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => verify(token())),
    );

    expect(results.map((r) => r.status)).toEqual(Array(5).fill('rejected'));
    expect(fetch).toHaveBeenCalledTimes(1);

    await expect(verify(token())).rejects.toThrow('offline');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
