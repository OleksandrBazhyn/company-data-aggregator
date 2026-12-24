import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Delivery {
  method: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A receiver of webhooks on this machine; `status` is what it answers next. */
export async function startReceiver() {
  const deliveries: Delivery[] = [];
  const answer: { status: number; headers: Record<string, string> } = {
    status: 200,
    headers: {},
  };
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      deliveries.push({
        method: request.method!,
        headers: request.headers,
        body,
      });
      // Status 0 stands for a receiver which never answers.
      if (answer.status) {
        response.writeHead(answer.status, answer.headers).end();
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/hook`,
    deliveries,
    answer,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
