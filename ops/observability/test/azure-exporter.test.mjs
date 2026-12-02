import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { provenance, writeEvidence } from './evidence.mjs';

test(
  'OBS345-03: real Azure exporter over controlled HTTPS, sanitization and safe exporter failure',
  { timeout: 90000 },
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'g6-azure-exporter-'));
    const cert = join(directory, 'local.crt'),
      key = join(directory, 'local.key');
    const envelopes = [],
      statuses = [],
      checks = [],
      children = [];
    let server,
      status = 200;
    const origin = provenance();
    const wait = async (p, event) => {
      let timer;
      try {
        return await Promise.race([
          once(p, event),
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    'H6_AZURE_CHILD_TIMEOUT ' +
                      event +
                      ' ' +
                      (p.phase ?? '') +
                      ' ' +
                      (p.output ?? ''),
                  ),
                ),
              20000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          key,
          '-out',
          cert,
          '-days',
          '1',
          '-subj',
          '/CN=H6-local-ingestion',
          '-addext',
          'subjectAltName=IP:127.0.0.1',
        ],
        { windowsHide: true, stdio: 'ignore' },
      );
      server = createServer(
        { cert: readFileSync(cert), key: readFileSync(key) },
        async (req, res) => {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const bytes = Buffer.concat(chunks);
          const raw = (
            req.headers['content-encoding'] === 'gzip'
              ? gunzipSync(bytes)
              : bytes
          ).toString('utf8');
          const payload = JSON.parse(raw);
          const items = Array.isArray(payload) ? payload : [payload];
          envelopes.push(...items);
          statuses.push(status);
          res.writeHead(status, {
            'content-type': 'application/json',
            'retry-after': '0',
          });
          res.end(
            JSON.stringify({
              itemsReceived: items.length,
              itemsAccepted: status === 200 ? items.length : 0,
              errors: [],
            }),
          );
        },
      );
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const connectionString = `InstrumentationKey=${randomUUID()};IngestionEndpoint=https://127.0.0.1:${server.address().port}/`;
      const sensitive = 'sensitive-payload-must-not-export';
      for (const responseStatus of [200, 503]) {
        status = responseStatus;
        const start = envelopes.length;
        const p = fork(
          fileURLToPath(new URL('process-fixture.mjs', import.meta.url)),
          [],
          {
            execArgv: [
              '--import',
              new URL('loopback-only.mjs', import.meta.url).href,
            ],
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            env: {
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
              NODE_ENV: 'test',
              H6_SERVICE: 'catalog-svc',
              G6_OTEL_ENABLED: 'true',
              G6_OTEL_EXPORTER: 'azure',
              G6_OTEL_SAMPLING_RATIO: '1',
              G6_OTEL_ENVIRONMENT: 'test',
              G6_SERVICE_VERSION: 'azure-isolated-test',
              G6_OTEL_SHUTDOWN_MS: '5000',
              APPLICATIONINSIGHTS_CONNECTION_STRING: connectionString,
              NODE_EXTRA_CA_CERTS: cert,
              OTEL_BSP_SCHEDULE_DELAY: '100',
              OTEL_BLRP_SCHEDULE_DELAY: '100',
              OTEL_METRIC_EXPORT_INTERVAL: '200',
            },
          },
        );
        children.push(p);
        p.phase = 'startup';
        p.output = '';
        let output = '';
        p.stdout.on('data', (d) => {
          output += d;
          p.output = output;
        });
        p.stderr.on('data', (d) => {
          output += d;
          p.output = output;
        });
        const ready = await Promise.race([
          wait(p, 'message'),
          wait(p, 'exit').then(() => {
            throw new Error('H6_AZURE_START_FAILED: ' + output);
          }),
        ]);
        const { port } = ready[0];
        assert.ok(port);
        assert.ok(!output.includes('OTEL_START_FAILED'));
        const written = await fetch(
          `http://127.0.0.1:${port}/write?password=${sensitive}`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${sensitive}` },
            body: sensitive,
          },
        );
        assert.equal(written.status, 200);
        assert.equal((await written.json()).writes, 1);
        const failed = await fetch(`http://127.0.0.1:${port}/exception`);
        assert.equal(failed.status, 503);
        await failed.arrayBuffer();
        const writtenAgain = await fetch(`http://127.0.0.1:${port}/write`, {
          method: 'POST',
          body: sensitive,
        });
        assert.equal(writtenAgain.status, 200);
        assert.equal((await writtenAgain.json()).writes, 2);
        p.phase = 'shutdown HTTP ' + responseStatus;
        const stopped = wait(p, 'message'),
          exited = wait(p, 'exit');
        p.send('stop');
        const [shutdownReport] = await stopped;
        assert.equal((await exited)[0], 0, output);
        assert.ok(
          envelopes.length > start,
          'actual Azure wire-format envelopes reach the HTTPS receiver',
        );
        assert.ok(statuses.includes(responseStatus));
        const captured = JSON.stringify(envelopes.slice(start));
        assert.ok(!captured.includes(sensitive), captured.match(/.{0,100}sensitive-payload-must-not-export.{0,120}/g)?.join('\n') ?? 'sensitive payload leaked');
        assert.ok(!captured.includes(connectionString));
        assert.ok(!output.includes(sensitive));
        assert.ok(!output.includes('OTEL_START_FAILED'));
        checks.push({
          scenario:
            responseStatus === 200
              ? 'azure HTTPS initialization/export/sanitization'
              : 'azure receiver 503: business writes exactly once and bounded shutdown',
          result: 'PASS',
          ingestionStatus: responseStatus,
          envelopes: envelopes.length - start,
          blockedNonLocalConnections: shutdownReport.blockedNonLocalConnections,
        });
      }
      const types = new Set(envelopes.map((e) => e.data?.baseType));
      for (const type of [
        'RequestData',
        'MessageData',
        'ExceptionData',
        'MetricData',
      ])
        assert.ok(types.has(type), `Azure envelope ${type} exported`);
      assert.ok(
        envelopes.some((e) => e.tags?.['ai.cloud.role'] === 'catalog-svc'),
      );
      checks.push({
        scenario:
          'Azure request, exception, log and metric wire formats; service identity',
        result: 'PASS',
      });
    } catch (error) {
      checks.push({
        scenario: 'azure isolated test',
        result: 'FAIL',
        reason: error.code ?? error.name,
      });
      throw new Error(
        error.message +
          '\n' +
          children.map((p) => (p.phase ?? '') + ' ' + p.output).join('\n'),
        { cause: error },
      );
    } finally {
      for (const p of children) if (p.exitCode === null && !p.killed) p.kill();
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      assert.equal(resolve(dirname(directory)), resolve(tmpdir()));
      assert.ok(basename(directory).startsWith('g6-azure-exporter-'));
      rmSync(directory, { recursive: true, force: true });
      writeEvidence('azure-exporter.json', {
        provenance: origin,
        node: process.version,
        environment: 'loopback-https-no-Azure-resources',
        externalTcp: 'blocked-by-test-preload',
        realAzureIngestion: 'NOT_EXECUTED',
        checks,
      });
    }
  },
);
