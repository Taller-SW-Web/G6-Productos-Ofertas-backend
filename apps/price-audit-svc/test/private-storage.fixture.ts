import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Isolated Storage REST double: exercises HTTP, auth, immutable uploads and restart. */
export class PrivateStorageFixture {
  private server?: Server;
  readonly objects = new Map<string, { data: Buffer; updated_at: string }>();
  readonly key = 'isolated-server-key';
  url = '';
  publicBucket = false;
  failUpload = false;
  async start() {
    this.server = createServer(async (req, res) => {
      if (
        req.headers.apikey !== this.key ||
        req.headers.authorization !== `Bearer ${this.key}`
      ) {
        res.writeHead(403).end();
        return;
      }
      const path = req.url ?? '';
      if (path === '/storage/v1/bucket/price-audit-exports') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'price-audit-exports',
            public: this.publicBucket,
          }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const data = Buffer.concat(chunks);
      const match =
        /^\/storage\/v1\/object\/(?:authenticated\/)?price-audit-exports\/(.+)$/.exec(
          path,
        );
      if (req.method === 'GET' && match) {
        const object = this.objects.get(match[1]!);
        if (!object) {
          res.writeHead(404).end();
          return;
        }
        res.end(object.data);
        return;
      }
      if (req.method === 'POST' && match && !path.includes('/list/')) {
        if (this.failUpload) {
          res.writeHead(503).end();
          return;
        }
        if (
          req.headers['x-upsert'] !== 'false' ||
          this.objects.has(match[1]!)
        ) {
          res.writeHead(409).end();
          return;
        }
        this.objects.set(match[1]!, {
          data,
          updated_at: new Date().toISOString(),
        });
        res.end('{}');
        return;
      }
      if (
        req.method === 'POST' &&
        path === '/storage/v1/object/list/price-audit-exports'
      ) {
        const page = JSON.parse(data.toString());
        res.end(
          JSON.stringify(
            [...this.objects]
              .map(([name, value]) => ({ name, updated_at: value.updated_at }))
              .slice(page.offset, page.offset + page.limit),
          ),
        );
        return;
      }
      if (
        req.method === 'DELETE' &&
        path === '/storage/v1/object/price-audit-exports'
      ) {
        for (const key of JSON.parse(data.toString()).prefixes)
          this.objects.delete(key);
        res.end('{}');
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(0, '127.0.0.1', resolve),
    );
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop() {
    this.server?.closeAllConnections();
    if (this.server)
      await new Promise<void>((resolve, reject) =>
        this.server!.close((error) => (error ? reject(error) : resolve())),
      );
  }
}
