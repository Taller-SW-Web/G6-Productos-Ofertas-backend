#!/usr/bin/env node
/**
 * Prueba AMQP sobre el emulador local. No envia eventos del negocio.
 * No usar mientras hay consumidores G6 activos; compiten por mensajes.
 */
import { randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ServiceBusClient } from '@azure/service-bus';

const dir = dirname(fileURLToPath(import.meta.url));
const root = resolve(dir, '..');
const manifest = JSON.parse(await readFile(resolve(root, 'manifest/g6-colas-19.json'), 'utf8'));
const allowed = manifest.queues.map((q) => q.name);
const defaultQueue = 'g6.price-audit.from.pricing';
const args = process.argv.slice(2);
const all = args.includes('--todas');
const queueAt = args.indexOf('--cola');
if (args.some((a) => !['--todas', '--cola', ...(queueAt >= 0 && args[queueAt+1] ? [args[queueAt+1]] : [])].includes(a)) || (all && queueAt >= 0) || (queueAt >= 0 && !args[queueAt+1])) {
  console.error('Uso: node smoke/probar-colas.mjs [--todas | --cola nombre]');
  process.exit(2);
}
const chosen = all ? allowed : [queueAt >= 0 ? args[queueAt + 1] : defaultQueue];
if (chosen.some((q) => !allowed.includes(q))) {
  console.error('Cola no permitida. Solo se aceptan los 19 destinos del manifest G6.');
  process.exit(2);
}
const connection = process.env.G6_SERVICE_BUS_EMULATOR_CONNECTION_STRING ||
  'Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;';
if (!/^Endpoint=sb:\/\/(?:localhost|127\.0\.0\.1);SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;$/.test(connection)) {
  console.error('BLOQUEADO: solo acepta la cadena local oficial de desarrollo; nunca un namespace Azure.');
  process.exit(2);
}
try {
  const res = await fetch('http://127.0.0.1:5300/health', { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
} catch (error) {
  console.error(`El emulador no esta listo: ${error.message}. Usa scripts/Iniciar-G6Bus.ps1.`);
  process.exit(1);
}
const report = {
  executedAt: new Date().toISOString(),
  mode: all ? '19-colas' : 'cola-individual',
  transporter: 'official-service-bus-emulator-amqp',
  source: manifest.source,
  results: [],
};
console.log(`Probandose ${chosen.length} cola(s) del emulador local.`);
const client = new ServiceBusClient(connection, {
  retryOptions: { maxRetries: 1, retryDelayInMs: 500, timeoutInMs: 5000 },
});
try {
  for (const queue of chosen) {
    const sender = client.createSender(queue);
    const receiver = client.createReceiver(queue, { receiveMode: 'peekLock' });
    const messageId = `g6-local-smoke-${randomUUID()}`;
    const correlationId = `g6-local-corr-${randomUUID()}`;
    const started = performance.now();
    let ok = false;
    let reason = null;
    try {
      await sender.sendMessages({
        messageId, correlationId,
        subject: 'g6.local.smoke',
        contentType: 'application/json',
        timeToLive: 60_000,
        body: { name: 'g6.local.smoke', messageId, correlationId, testFixture: true },
      });
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        const messages = await receiver.receiveMessages(1, { maxWaitTimeInMs: 8_000 });
        for (const message of messages) {
          if (message.messageId === messageId) {
            await receiver.completeMessage(message);
            ok = true;
          } else {
            await receiver.abandonMessage(message);
            reason = 'Existe otro mensaje en la cola; no iniciar consumidores simultaneamente.';
          }
        }
      }
      if (!ok) reason ??= 'No se recupero el mensaje de prueba (¿otro consumidor activo?).';
    } catch (e) {
      reason = String(e?.message || e);
    } finally {
      await Promise.allSettled([sender.close(), receiver.close()]);
    }
    const durationMs = Math.round(performance.now() - started);
    const result = { queue, ok, durationMs, ...(reason ? { reason } : {}) };
    report.results.push(result);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${queue} (${durationMs} ms)${reason ? ` : ${reason}` : ''}`);
  }
} finally {
  await client.close();
}
report.summary = {
  total: report.results.length,
  passed: report.results.filter((r) => r.ok).length,
  failed: report.results.filter((r) => !r.ok).length,
};
const folder = resolve(root, 'resultados');
await mkdir(folder, { recursive: true });
const out = resolve(folder, `smoke-${new Date().toISOString().replace(/[:.]/g,'-')}.json`);
await writeFile(out, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(`Reporte: ${out}`);
console.log(`Resultado: ${report.summary.passed}/${report.summary.total} PASS`);
if (report.summary.failed) process.exitCode = 1;
