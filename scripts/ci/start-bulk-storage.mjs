import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { promisify, parseEnv } from 'node:util';

const exec = promisify(execFile);
const directory = resolve(process.env.RUNNER_TEMP ?? '.ci', 'mk001-supabase-storage');
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
async function cli(args) {
  return exec(npx, ['--yes', 'supabase@3.4.0', ...args, '--workdir', directory], {
    windowsHide: true, shell: process.platform === 'win32', timeout: 600000,
    maxBuffer: 16 * 1024 * 1024,
  });
}
async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}
function safeDiagnostic(error) {
  // Status/start can print local credentials. Never upload or print those lines.
  return `${error?.message ?? ''}\n${error?.stderr ?? ''}`
    .split(/\r?\n/)
    .filter(line => !/key|token|secret|authorization|bearer|password|eyJ|sb_secret_/i.test(line))
    .join('\n').slice(-12000);
}

try {
  if (!process.env.GITHUB_ENV) throw new Error('GITHUB_ENV requerido para publicar el entorno del fixture.');
  await mkdir(directory, { recursive: true });
  await cli(['init']);
  const ports = new Set();
  while (ports.size < 3) ports.add(await freePort());
  const configPath = join(directory, 'supabase', 'config.jsonc');
  let config = await readFile(configPath, 'utf8');
  for (const [index, port] of [...ports].entries()) config = config.replaceAll(String(54320 + index), String(port));
  await writeFile(configPath, config);
  // Storage, Auth, REST and Kong remain real and health-checked. UI, telemetry,
  // realtime and metadata are unrelated to the Bulk Storage contract.
  await cli(['start', '--exclude', 'studio,edge-runtime,logflare,vector,mailpit,imgproxy,supavisor,realtime,postgres-meta']);
  const { stdout } = await cli(['status', '-o', 'env']);
  const env = parseEnv(stdout);
  const url = env.API_URL;
  const key = env.SERVICE_ROLE_KEY;
  if (!url || new URL(url).hostname !== '127.0.0.1' || !key) throw new Error('Fixture local sin URL loopback o credencial de servicio.');
  process.stdout.write(`::add-mask::${key}\n`);
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  const request = (path, options = {}) => fetch(`${url}/storage/v1/${path}`, {
    ...options, headers, signal: AbortSignal.timeout(15000), redirect: 'error',
  });
  const created = await request('bucket', { method: 'POST', body: JSON.stringify({
    id: 'bulk-retry-integration', name: 'bulk-retry-integration', public: false,
  }) });
  if (!created.ok) throw new Error(`Creación del bucket local: HTTP ${created.status}`);
  const response = await request('bucket/bulk-retry-integration');
  if (!response.ok) throw new Error(`Consulta del bucket local: HTTP ${response.status}`);
  const bucket = await response.json();
  if (bucket.id !== 'bulk-retry-integration' || bucket.public !== false) throw new Error('Bucket local no coincide con el contrato privado.');
  await appendFile(process.env.GITHUB_ENV, `BULK_RETRY_INTEGRATION_STORAGE_URL=${url}\nBULK_RETRY_INTEGRATION_STORAGE_SERVICE_ROLE_KEY=${key}\n`);
  process.stdout.write('Supabase Storage aislado listo; bucket privado verificado.\n');
} catch (error) {
  const diagnostic = safeDiagnostic(error);
  await mkdir('.ci/evidence', { recursive: true });
  await writeFile('.ci/evidence/bulk-storage-start-failure.txt', diagnostic);
  process.stderr.write(`Arranque de Storage local falló:\n${diagnostic}\n`);
  await cli(['stop', '--no-backup']).catch(() => {});
  process.exitCode = 1;
}
