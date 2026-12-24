import { createHmac } from 'node:crypto';
import { startReceiver } from '../../test/receiver.js';
import { postWebhook } from './webhook.js';

const SECRET = 'not-a-real-secret-of-the-test';
const AT = new Date('2026-01-01T10:15:30.500Z');
const event = {
  id: 'event-1',
  type: 'source.down',
  severity: 'critical',
  source: 'demo',
  occurredAt: new Date('2026-01-01T10:15:00.000Z'),
  message: 'demo: down after transient/timeout, 5 in a row',
  details: { reason: 'timeout', failures: 5 },
  // A column of the outbox, which is not part of the contract.
  attempts: 3,
};

describe('postWebhook', () => {
  let receiver: Awaited<ReturnType<typeof startReceiver>>;

  beforeEach(async () => {
    receiver = await startReceiver();
  });
  afterEach(() => receiver.close());

  const post = (url = receiver.url, timeoutMs?: number) =>
    postWebhook({ url, secret: SECRET, timeoutMs }, event, AT);

  it('posts the body and the headers of the contract', async () => {
    await expect(post()).resolves.toBeNull();

    const [{ method, headers, body }] = receiver.deliveries as [
      (typeof receiver.deliveries)[number],
    ];
    expect(method).toBe('POST');
    expect(headers['content-type']).toBe('application/json');
    expect(headers['x-event-id']).toBe('event-1');
    expect(headers['x-timestamp']).toBe('1767262530');
    expect(headers['x-signature']).toBe(
      `sha256=${createHmac('sha256', SECRET).update(`1767262530.${body}`).digest('hex')}`,
    );
    expect(JSON.parse(body)).toEqual({
      id: 'event-1',
      type: 'source.down',
      severity: 'critical',
      source: 'demo',
      occurredAt: '2026-01-01T10:15:00.000Z',
      message: 'demo: down after transient/timeout, 5 in a row',
      details: { reason: 'timeout', failures: 5 },
    });
  });

  it.each([400, 500])('reports the status %i', async (status) => {
    receiver.answer.status = status;

    await expect(post()).resolves.toBe(`HTTP ${status}`);
  });

  it('does not follow a redirect with the signed body', async () => {
    const other = await startReceiver();
    receiver.answer.status = 307;
    receiver.answer.headers = { location: other.url };

    await expect(post()).resolves.toBe('HTTP 307');
    expect(other.deliveries).toHaveLength(0);
    await other.close();
  });

  it('gives up on a silent receiver', async () => {
    receiver.answer.status = 0;

    await expect(post(receiver.url, 50)).resolves.toBe('TimeoutError');
  });

  it('reports a network error without the address', async () => {
    const { url } = receiver;
    await receiver.close();

    await expect(post(url)).resolves.toBe('ECONNREFUSED');
  });
});
