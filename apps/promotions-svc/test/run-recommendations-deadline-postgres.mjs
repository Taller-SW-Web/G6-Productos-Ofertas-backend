// Own disposable container only. No production config, shared volumes or prune.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const id = randomUUID().replaceAll('-', '').slice(0, 12);
const name = 'g6-promotions-rec-' + id;
const database = 'g6_promotions_rec_test_' + id;
const docker = (args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
  }).trim();

let created = false;
try {
  docker([
    'run',
    '--detach',
    '--rm',
    '--name',
    name,
    '--label',
    'g6.promotions.rec.fixture=' + id,
    '--publish',
    '127.0.0.1::5432',
    '--env',
    'POSTGRES_USER=postgres',
    '--env',
    'POSTGRES_PASSWORD=synthetic-rec-local-only',
    '--env',
    'POSTGRES_HOST_AUTH_METHOD=trust',
    '--env',
    'POSTGRES_DB=' + database,
    'postgres:17.11',
  ]);
  created = true;
  let ready = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      docker(['exec', name, 'pg_isready', '-U', 'postgres', '-d', database]);
      ready = true;
      break;
    } catch {
      await delay(250);
    }
  }
  if (!ready) throw new Error('DISPOSABLE_POSTGRES_START_FAILED');
  const port = docker(['port', name, '5432/tcp']);
  if (!/^127\.0\.0\.1:\d+$/.test(port))
    throw new Error('DISPOSABLE_POSTGRES_BINDING_INVALID');
  const testUrl =
    'postgresql://postgres:synthetic-rec-local-only@' + port + '/' + database;
  if (!testUrl.startsWith('postgresql://postgres:synthetic-rec-local-only@127.0.0.1:'))
    throw new Error('DISPOSABLE_POSTGRES_URL_INVALID');
  const result = spawnSync(
    process.execPath,
    [
      resolve('node_modules/vitest/vitest.mjs'),
      'run',
      '--config',
      'vitest.config.e2e.ts',
      '--exclude',
      'dist/**',
      '--exclude',
      'node_modules/**',
      'apps/promotions-svc/test/recommendations-deadline.postgres.e2e-spec.ts',
      '--maxWorkers=1',
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        PROMOTIONS_REC_POSTGRES_TESTS: '1',
        PROMOTIONS_REC_TEST_DATABASE_URL: testUrl,
      },
      timeout: 120000,
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (created) {
    let ownershipMismatch = false;
    try {
      const label = docker([
        'inspect',
        '--format',
        '{{index .Config.Labels "g6.promotions.rec.fixture"}}',
        name,
      ]);
      if (label === id) {
        docker(['rm', '-f', name]);
      } else {
        ownershipMismatch = true;
        process.exitCode = 1;
        console.error('DISPOSABLE_POSTGRES_OWNERSHIP_MISMATCH');
      }
    } catch {
      // Container may already be removed by --rm.
    }
    if (!ownershipMismatch) {
      const remaining = docker([
        'ps',
        '-aq',
        '--filter',
        'label=g6.promotions.rec.fixture=' + id,
      ]);
      if (remaining !== '') {
        process.exitCode = 1;
        console.error('DISPOSABLE_POSTGRES_CLEANUP_FAILED');
      } else {
        console.info('DISPOSABLE_POSTGRES_CLEANUP_CONFIRMED');
      }
    }
  }
}
