import { Injectable } from '@nestjs/common';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  hashRefreshToken,
  newRefreshToken,
  REFRESH_TTL_MS,
  REUSE_GRACE_MS,
  SESSION_TTL_MS,
} from './refresh-cookie.js';

export interface RefreshToken {
  token: string;
  expiresAt: Date;
}

type StoredSession = Prisma.SessionGetPayload<{ include: { user: true } }>;

// Marks a token as used long ago, so that no grace window covers it.
const BEYOND_GRACE = new Date(0);

export type Rotation =
  | { outcome: 'rotated'; user: User; refresh: RefreshToken }
  | { outcome: 'reused' | 'disabled'; userId: string }
  | { outcome: 'unknown' };

/**
 * The refresh tokens of the users. A revoked row is a token which is not to
 * come back: used, or replaced by a retry. A session which is ended in any
 * other way is deleted. `createdAt` is when the user signed in and every
 * rotation hands it on, so the rows of one sign-in, its chain, share it.
 */
@Injectable()
export class Sessions {
  constructor(private readonly prisma: PrismaService) {}

  /** A token of a new session. */
  async start(userId: string): Promise<RefreshToken> {
    await this.dropExpired(this.prisma, userId);
    return this.create(this.prisma, userId, new Date());
  }

  /**
   * Trades a token for the next one; a used token ends every session, and so
   * does a user who is disabled or whom `admits` refuses.
   */
  async rotate(
    token: string,
    admits: (user: User) => boolean,
  ): Promise<Rotation> {
    const rotation = await this.withSession(
      token,
      async (tx, session): Promise<Rotation> => {
        const { userId, user } = session;
        if (!user.isActive || !admits(user)) {
          await this.endAll(tx, userId);
          return { outcome: 'disabled', userId };
        }
        if (!session.revokedAt) {
          await tx.session.update({
            where: { id: session.id },
            data: { revokedAt: new Date() },
          });
        } else if (await this.isRetry(tx, session)) {
          // The successor which did not arrive: whoever has it is not alone.
          await this.retireLive(tx, session);
        } else {
          await this.endAll(tx, userId);
          return { outcome: 'reused', userId };
        }
        await this.dropExpired(tx, userId);
        return {
          outcome: 'rotated',
          user,
          refresh: await this.create(tx, userId, session.createdAt),
        };
      },
    );
    return rotation ?? { outcome: 'unknown' };
  }

  async endAllOf(userId: string): Promise<void> {
    await this.endAll(this.prisma, userId);
  }

  /** Ends the sign-in of the token; answers the user if it was reuse. */
  end(token: string): Promise<string | undefined> {
    return this.withSession(token, async (tx, session) => {
      const { id, userId, createdAt, revokedAt } = session;
      if (!revokedAt) {
        await tx.session.delete({ where: { id } });
        // The token before it must not bring the session back.
        await tx.session.updateMany({
          where: { userId, createdAt },
          data: { revokedAt: BEYOND_GRACE },
        });
      } else if (await this.isRetry(tx, session)) {
        await tx.session.deleteMany({ where: { userId, createdAt } });
      } else {
        await this.endAll(tx, userId);
        return userId;
      }
      return undefined;
    });
  }

  /** Whether a used token may still come from the one it was given to. */
  private async isRetry(
    tx: Prisma.TransactionClient,
    { id, userId, createdAt, revokedAt }: StoredSession,
  ): Promise<boolean> {
    if (Date.now() - revokedAt!.getTime() > REUSE_GRACE_MS) return false;
    const usedSince = await tx.session.count({
      where: {
        userId,
        createdAt,
        id: { not: id },
        revokedAt: { gte: revokedAt! },
      },
    });
    return usedSince === 0;
  }

  private async retireLive(
    tx: Prisma.TransactionClient,
    { userId, createdAt }: StoredSession,
  ) {
    await tx.session.updateMany({
      where: { userId, createdAt, revokedAt: null },
      data: { revokedAt: BEYOND_GRACE },
    });
  }

  /**
   * Runs `work` on the unexpired session of the token while no other call
   * changes the sessions of its user: else a rotation under way would add a
   * session which `endAll` does not see.
   */
  private async withSession<T>(
    token: string,
    work: (tx: Prisma.TransactionClient, session: StoredSession) => Promise<T>,
  ): Promise<T | undefined> {
    const tokenHash = hashRefreshToken(token);
    const found = await this.prisma.session.findUnique({
      where: { tokenHash },
      select: { userId: true },
    });
    if (!found) return undefined;

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${found.userId} FOR UPDATE`;
      // Read again: it may have been used while waiting for the lock.
      const session = await tx.session.findUnique({
        where: { tokenHash },
        include: { user: true },
      });
      if (!session || session.expiresAt <= new Date()) return undefined;
      return work(tx, session);
    });
  }

  private async create(
    db: Prisma.TransactionClient,
    userId: string,
    signedInAt: Date,
  ): Promise<RefreshToken> {
    const token = newRefreshToken();
    const expiresAt = new Date(
      Math.min(
        Date.now() + REFRESH_TTL_MS,
        signedInAt.getTime() + SESSION_TTL_MS,
      ),
    );
    await db.session.create({
      data: {
        userId,
        tokenHash: hashRefreshToken(token),
        createdAt: signedInAt,
        expiresAt,
      },
    });
    return { token, expiresAt };
  }

  private async endAll(db: Prisma.TransactionClient, userId: string) {
    await db.session.deleteMany({ where: { userId } });
  }

  private async dropExpired(db: Prisma.TransactionClient, userId: string) {
    await db.session.deleteMany({
      where: { userId, expiresAt: { lte: new Date() } },
    });
  }
}
