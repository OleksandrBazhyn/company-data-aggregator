import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ServiceStart } from '../src/alerts/service-start.js';
import { SourceStateService } from '../src/alerts/source-state.service.js';
import { AppModule } from '../src/app.module.js';
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { memorySourceState } from './memory-source-state.js';

// A moment no real start has, so that the row of this test can be told apart.
const AT = new Date('2001-02-03T04:05:06.000Z');
const where = { type: 'service.started', occurredAt: AT };

describe('Start of the service (e2e)', () => {
  let app: INestApplication | undefined;

  async function start(announces: boolean) {
    const builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SourceStateService)
      .useFactory(memorySourceState)
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: () => undefined })
      .overrideProvider(ServiceStart);
    const moduleRef = await (
      announces
        ? builder.useFactory({
            inject: [PrismaService],
            factory: (prisma: PrismaService) =>
              new ServiceStart(prisma, () => AT),
          })
        : builder.useValue({})
    ).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    return app.get(PrismaService).outboxEvent;
  }

  async function stop() {
    await app?.close();
    app = undefined;
  }

  afterEach(async () => {
    await stop();
    await (await start(false)).deleteMany({ where });
    await stop();
  });

  it('is in the outbox, also after the application is gone', async () => {
    await (await start(false)).deleteMany({ where });
    await stop();

    await start(true);
    await stop();

    const outbox = await start(false);
    expect(await outbox.findMany({ where })).toMatchObject([
      { severity: 'info', source: null, message: 'service started' },
    ]);
  });
});
