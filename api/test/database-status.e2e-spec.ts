import type { ConfigService } from '@nestjs/config';
import 'dotenv/config';
import type { Env } from '../src/config/env.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

// What the heartbeat goes by, against a real database; it writes nothing.
describe('State of the last database operation (e2e)', () => {
  const prisma = new PrismaService({
    get: () => process.env['DATABASE_URL'],
  } as unknown as ConfigService<Env, true>);

  afterAll(() => prisma.$disconnect());

  it.each([
    ['a query', () => prisma.$queryRaw`SELECT 1 / 0`],
    [
      'a query of a transaction',
      () => prisma.$transaction((tx) => tx.$executeRaw`SELECT 1 / 0`),
    ],
  ])('follows %s which fails, then one which does not', async (_, failing) => {
    await expect(failing()).rejects.toThrow();
    expect(prisma.lastOperationFailed).toBe(true);

    await prisma.$transaction((tx) => tx.$queryRaw`SELECT 1`);

    expect(prisma.lastOperationFailed).toBe(false);
  });
});
