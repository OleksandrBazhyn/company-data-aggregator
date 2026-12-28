import {
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { Prisma, type User } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { accessTokenKey, signAccessToken } from './access-token.js';
import { DEMO_EMAIL_DOMAIN, DEMO_NAME, isDemoEmail } from './demo.js';
import { type GoogleIdentity, GoogleTokenVerifier } from './google-verifier.js';
import { SESSION_TTL_MS } from './refresh-cookie.js';
import { type RefreshToken, Sessions } from './sessions.js';

/** What a signed-in caller is told about itself. */
export type Profile = Pick<User, 'id' | 'email' | 'name' | 'role'>;

const profile = ({ id, email, name, role }: User): Profile => ({
  id,
  email,
  name,
  role,
});

export interface SignedIn {
  accessToken: string;
  refresh: RefreshToken;
  user: Profile;
}

// Errors are logged by name and code only: their text may quote an email.
const describe = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError
    ? `${error.name} ${error.code}`
    : error instanceof Error
      ? error.name
      : typeof error;

const isTaken = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';

@Injectable()
export class SignInService {
  private readonly logger = new Logger(SignInService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly verifier: GoogleTokenVerifier,
    private readonly config: ConfigService<Env, true>,
    private readonly sessions: Sessions,
  ) {}

  /** `previous`: the refresh token the browser still holds. */
  async signInWithGoogle(
    idToken: string,
    previous?: string,
  ): Promise<SignedIn> {
    const clientId = this.config.get('GOOGLE_CLIENT_ID', { infer: true });
    const domain = this.config.get('GOOGLE_ALLOWED_DOMAIN', { infer: true });
    const secret = this.config.get('JWT_SECRET', { infer: true });
    if (!clientId || !domain || !secret) {
      throw new ServiceUnavailableException('Google sign-in is not configured');
    }

    const identity = await this.identify(idToken, clientId);
    if (
      identity.hostedDomain?.toLowerCase() !== domain ||
      isDemoEmail(identity.email)
    ) {
      throw new ForbiddenException('This account may not sign in');
    }

    const { user, refresh } = await this.withDatabase(async () => {
      const user = await this.userOf(identity);
      // Its cookie is about to be replaced. First, as reuse ends every session.
      if (previous) await this.endSession(previous);
      return { user, refresh: await this.sessions.start(user.id) };
    });
    return this.signedIn(secret, user, refresh);
  }

  /**
   * A new user for every visitor: a shared one would show each the bulk jobs of
   * the others, and end their sessions on reuse of a token.
   */
  async signInToDemo(previous?: string): Promise<SignedIn> {
    const secret = this.config.get('JWT_SECRET', { infer: true });
    if (!secret) {
      throw new ServiceUnavailableException('Sign-in is not configured');
    }

    const { user, refresh } = await this.withDatabase(async () => {
      await this.dropOldDemoUsers();
      if (previous) await this.endSession(previous);
      const user = await this.prisma.user.create({
        data: {
          email: `${randomUUID()}${DEMO_EMAIL_DOMAIN}`,
          name: DEMO_NAME,
        },
      });
      return { user, refresh: await this.sessions.start(user.id) };
    });
    return this.signedIn(secret, user, refresh);
  }

  /** Those whose sessions have all expired by now; their rows go with them. */
  private async dropOldDemoUsers(): Promise<void> {
    await this.prisma.user.deleteMany({
      where: {
        email: { endsWith: DEMO_EMAIL_DOMAIN },
        createdAt: { lt: new Date(Date.now() - SESSION_TTL_MS) },
      },
    });
  }

  /** With the user as stored now, so a changed role takes effect. */
  async refresh(token: string | undefined): Promise<SignedIn> {
    const secret = this.config.get('JWT_SECRET', { infer: true });
    if (!secret) {
      throw new ServiceUnavailableException('Sign-in is not configured');
    }
    if (!token) throw new UnauthorizedException();

    const rotation = await this.withDatabase(() =>
      this.sessions.rotate(token, (user) => this.admits(user)),
    );
    if (rotation.outcome === 'rotated') {
      return this.signedIn(secret, rotation.user, rotation.refresh);
    }
    if (rotation.outcome === 'disabled') {
      throw new ForbiddenException('This account may not sign in');
    }
    if (rotation.outcome === 'reused') this.reportReuse(rotation.userId);
    throw new UnauthorizedException();
  }

  async signOut(token: string | undefined): Promise<void> {
    if (token) await this.withDatabase(() => this.endSession(token));
  }

  private async endSession(token: string): Promise<void> {
    const reused = await this.sessions.end(token);
    if (reused) this.reportReuse(reused);
  }

  /** A demo user is nobody once the demo is off. */
  private admits({ email }: User): boolean {
    return (
      this.config.get('AUTH_DEMO_LOGIN', { infer: true }) || !isDemoEmail(email)
    );
  }

  /** As stored now, unlike the access token, which is up to 15 minutes old. */
  async currentUser(id: string): Promise<Profile> {
    const user = await this.withDatabase(async () => {
      const user = await this.prisma.user.findUnique({ where: { id } });
      if (!user || this.admits(user)) return user;
      await this.sessions.endAllOf(id);
      return null;
    });
    if (!user?.isActive) {
      throw new ForbiddenException('This account may not sign in');
    }
    return profile(user);
  }

  private signedIn(
    secret: string,
    user: User,
    refresh: RefreshToken,
  ): SignedIn {
    const demo = this.config.get('AUTH_DEMO_LOGIN', { infer: true });
    return {
      accessToken: signAccessToken(accessTokenKey(secret, demo), user),
      refresh,
      user: profile(user),
    };
  }

  private reportReuse(userId: string): void {
    this.logger.warn(
      `A used refresh token came back: every session of user ${userId} is ended`,
    );
  }

  private async identify(
    idToken: string,
    clientId: string,
  ): Promise<GoogleIdentity> {
    let identity: GoogleIdentity | undefined;
    try {
      identity = await this.verifier.verify(idToken, clientId);
    } catch (error) {
      this.logger.error(`Google could not be asked: ${describe(error)}`);
      throw new ServiceUnavailableException('Google sign-in is unavailable');
    }
    if (!identity) throw new UnauthorizedException();
    return identity;
  }

  /**
   * The user of the Google account, which `sub` names: an email changes and is
   * given to other people. Made or linked at the first sign-in.
   */
  private async userOf(identity: GoogleIdentity, retries = 1): Promise<User> {
    try {
      return await this.findOrCreate(identity);
    } catch (error) {
      // A parallel sign-in wrote the same row first: it can be read now.
      if (retries > 0 && isTaken(error)) {
        return this.userOf(identity, retries - 1);
      }
      throw error;
    }
  }

  private async findOrCreate({ sub, name, ...identity }: GoogleIdentity) {
    const email = identity.email.toLowerCase();
    const google = { provider: 'GOOGLE', providerAccountId: sub } as const;

    const account = await this.prisma.account.findUnique({
      where: { provider_providerAccountId: google },
      include: { user: true },
    });
    if (account) {
      this.refuseDisabled(account.user);
      return this.followEmail(account.user, email);
    }

    const user = await this.prisma.user.findUnique({
      where: { email },
      include: { accounts: { where: { provider: 'GOOGLE' } } },
    });
    if (!user) {
      return this.prisma.user.create({
        data: {
          email,
          name,
          emailVerifiedAt: new Date(),
          accounts: { create: google },
        },
      });
    }

    this.refuseDisabled(user);
    const linked = user.accounts[0];
    if (linked) {
      // Linked by a parallel sign-in since the account was looked for.
      if (linked.providerAccountId === sub) return user;
      // The address now belongs to somebody else: not the user's data for them.
      this.logger.warn(
        `Sign-in refused: the email is of user ${user.id}, linked to another Google account`,
      );
      throw new ForbiddenException('This account may not sign in');
    }
    // Made by an administrator. Linking is safe: Google manages the addresses of
    // the organization, and nobody can register an account here on their own.
    return this.prisma.user.update({
      where: { id: user.id },
      data: {
        name: user.name ?? name,
        emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
        accounts: { create: google },
      },
    });
  }

  private async followEmail(user: User, email: string): Promise<User> {
    if (user.email === email) return user;
    try {
      return await this.prisma.user.update({
        where: { id: user.id },
        data: { email, emailVerifiedAt: new Date() },
      });
    } catch (error) {
      if (!isTaken(error)) throw error;
      this.logger.warn(
        `User ${user.id} keeps the old email: the new one is of another user`,
      );
      return user;
    }
  }

  private refuseDisabled(user: User): void {
    if (!user.isActive) {
      throw new ForbiddenException('This account may not sign in');
    }
  }

  private async withDatabase<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`Sign-in failed in the database: ${describe(error)}`);
      throw new ServiceUnavailableException('Sign-in is unavailable');
    }
  }
}
