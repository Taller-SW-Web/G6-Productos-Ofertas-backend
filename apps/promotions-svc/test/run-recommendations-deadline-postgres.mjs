// Own disposable container only. No production config, shared volumes or prune.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

function isDockerNotFoundError(err) {
  const msg = String(err?.stderr ?? err?.message ?? err ?? '');
  return /No such (object|container)/i.test(msg);
}

export function cleanupDisposablePostgres({
  docker,
  name,
  id,
  log = (msg) => console.info(msg),
  error = (msg) => console.error(msg),
}) {
  try {
    const label = docker([
      'inspect',
      '--format',
      '{{index .Config.Labels "g6.promotions.rec.fixture"}}',
      name,
    ]);
    if (label !== id) {
      error('DISPOSABLE_POSTGRES_OWNERSHIP_MISMATCH');
      return { status: 'ownership_mismatch', exitCode: 1 };
    }
    try {
      docker(['rm', '-f', name]);
    } catch {
      error('DISPOSABLE_POSTGRES_REMOVE_FAILED');
      return { status: 'remove_failed', exitCode: 1 };
    }
  } catch (err) {
    if (!isDockerNotFoundError(err)) {
      error('DISPOSABLE_POSTGRES_INSPECT_FAILED');
      return { status: 'inspect_failed', exitCode: 1 };
    }
  }
  try {
    const remaining = docker([
      'ps',
      '-aq',
      '--filter',
      'label=g6.promotions.rec.fixture=' + id,
    ]);
    if (remaining !== '') {
      error('DISPOSABLE_POSTGRES_CLEANUP_FAILED');
      return { status: 'cleanup_failed', exitCode: 1 };
    }
    log('DISPOSABLE_POSTGRES_CLEANUP_CONFIRMED');
    return { status: 'confirmed', exitCode: 0 };
  } catch {
    error('DISPOSABLE_POSTGRES_CLEANUP_FAILED');
    return { status: 'cleanup_failed', exitCode: 1 };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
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
    const cleanup = cleanupDisposablePostgres({ docker, name, id });
    if (cleanup.exitCode !== 0) process.exitCode = cleanup.exitCode;
  }
}
}
