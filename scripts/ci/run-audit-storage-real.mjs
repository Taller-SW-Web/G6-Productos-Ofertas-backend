import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify, parseEnv } from 'node:util';
const exec = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), 'h6-audit-storage-'));
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
async function cli(args) {
  return exec(npx, ['--yes', 'supabase@3.4.0', ...args, '--workdir', directory], {
    windowsHide: true, shell: process.platform === 'win32', timeout: 600000, maxBuffer: 16 * 1024 * 1024,
  });
}
try {
  await cli(['init']);
  const freePort = () => new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
  const ports = new Set();
  while (ports.size < 3) ports.add(await freePort());
  const configPath = join(directory, 'supabase', 'config.jsonc');
  let config = await readFile(configPath, 'utf8');
  for (const [index, port] of [...ports].entries()) config = config.replaceAll(String(54320 + index), String(port));
  await writeFile(configPath, config);
  await cli(['start', '--exclude', 'studio,edge-runtime,logflare,vector,mailpit,imgproxy,supavisor,realtime,postgres-meta']);
  const { stdout } = await cli(['status', '-o', 'env']);
  const env = parseEnv(stdout);
  const storageUrl = env.API_URL;
  if (!storageUrl || new URL(storageUrl).hostname !== '127.0.0.1') throw new Error('Supabase aislado debe usar loopback.');
  const keys = [env.SERVICE_ROLE_KEY, env.SECRET_KEY ?? env.SUPABASE_SECRET_KEY].filter(Boolean);
  if (!keys.length) throw new Error('CLI no entregó credenciales de servidor locales.');
  for (const key of new Set(keys)) {
    process.stdout.write(`Certificando Storage real con ${key.startsWith('sb_secret_') ? 'sb_secret' : 'service_role JWT'} local\n`);
    await exec(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.config.e2e.ts',
      'apps/price-audit-svc/test/storage.supabase.e2e-spec.ts'], {
      env: { ...process.env, AUDIT_REAL_STORAGE_TESTS: '1', AUDIT_REAL_STORAGE_URL: storageUrl, AUDIT_REAL_STORAGE_KEY: key },
      windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024,
    });
    process.stdout.write('Supabase real: CSV/PDF, privacidad, reinicio y permisos PASS\n');
  }
} catch (error) {
  // CLI status can contain credentials; never forward stdout/stderr on failure.
  await writeFile(join(directory, 'failure.txt'), `exitCode=${typeof error === 'object' && error && 'code' in error ? error.code : 'unknown'}\n`);
  process.stderr.write('Certificación real de Storage falló; sin credenciales en la salida.\n');
  process.exitCode = 1;
} finally {
  await cli(['stop', '--no-backup']).catch(() => { process.stderr.write('Limpieza de Supabase local pendiente.\n'); process.exitCode = 1; });
}
