#!/usr/bin/env node
/*
 * Parche local opt-in (SIN commits, pushes, PRs ni escrituras GitHub).
 * Solo modifica un worktree LIMPIO en rama no principal; valida archivos de G6.
 * Conserva codigo y credenciales de Azure si el modo local no esta activado.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

export const targets = [
 'apps/catalog-svc/src/catalog-service-bus.ts',
 'apps/bulk-svc/src/messaging/bulk-service-bus.ts',
 'apps/pricing-svc/src/messaging/service-bus-relay.ts',
 'apps/pricing-svc/src/messaging/service-bus-consumer.ts',
 'apps/inventory-svc/src/messaging/service-bus-relay.ts',
 'apps/inventory-svc/src/messaging/service-bus-consumer.ts',
 'apps/price-audit-svc/src/messaging/service-bus-consumer.ts',
 'apps/promotions-svc/src/coupons/coupon-h5-runtime.ts',
 'apps/promotions-svc/src/coupons/service-bus-events.ts',
 'apps/combos-svc/src/messaging/combos-service-bus.ts',
 'apps/taxonomy-svc/src/domain/taxonomy-service-bus.runtime.ts',
];
export const apps = [...new Set(targets.map((x) => x.split('/')[1]))];
export function makeChanges(repo, adapter) {
  const output = new Map();
  const helper = readFileSync(adapter, 'utf8');
  for (const app of apps) {
    const dest = `apps/${app}/src/g6-local-service-bus-client.ts`;
    if (existsSync(join(repo, dest))) throw new Error(`Ya existe ${dest}. No se sobreescribe.`);
    output.set(dest, helper);
  }
  for (const rel of targets) {
    const full = join(repo, rel);
    if (!existsSync(full)) throw new Error(`Falta archivo esperado: ${rel}`);
    const txt = readFileSync(full, 'utf8');
    const occurrences = txt.split('new ServiceBusClient(').length - 1;
    if (occurrences !== 1 || txt.includes('createG6ServiceBusClient(')) {
      throw new Error(`${rel}: se esperaba exactamente una construccion SDK sin adaptar (detectadas ${occurrences}).`);
    }
    const modulePath = relative(dirname(rel), `apps/${rel.split('/')[1]}/src/g6-local-service-bus-client.js`).replace(/\\/g,'/');
    const importPath = modulePath.startsWith('.') ? modulePath : `./${modulePath}`;
    const line = `import { createG6ServiceBusClient } from '${importPath}';\n`;
    let patched = txt.replace('new ServiceBusClient(', 'createG6ServiceBusClient(');
    // Cuando el SDK ya no se usa ni como tipo, limpiar solamente su import.
    if ((patched.match(/\bServiceBusClient\b/g) || []).length === 1) {
      patched = patched
        .replace(/^import \{ ServiceBusClient \} from '@azure\/service-bus';\r?\n/m, '')
        .replace(/\{ ServiceBusClient, /, '{ ')
        .replace(/^  ServiceBusClient,\r?\n/m, '');
    }
    output.set(rel, line + patched);
  }
  return output;
}
function git(repo, args) { return execFileSync('git', ['-C', repo, ...args], {encoding:'utf8'}).trim(); }
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const idx = process.argv.indexOf('--repo');
  const repo = idx >= 0 ? resolve(process.argv[idx + 1] || '') : '';
  const apply = process.argv.includes('--aplicar');
  if (!repo || !existsSync(join(repo, 'package.json'))) {
    console.error('Uso: node backend/instalar-adaptador.mjs --repo RUTA_BACKEND [--aplicar]');
    process.exit(2);
  }
  const name = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).name;
  if (name !== 'g6-productos-ofertas-backend') throw new Error(`No es el repositorio G6 backend: ${name}`);
  const root = resolve(git(repo,['rev-parse','--show-toplevel']));
  if (root !== repo) throw new Error('La ruta debe ser la raiz exacta del worktree Git.');
  const branch = git(repo,['branch','--show-current']);
  if (!branch || ['master','main'].includes(branch)) throw new Error('Crea antes una rama local de trabajo; no parchear master/main.');
  const status = git(repo,['status','--porcelain','--untracked-files=normal']);
  if (status !== '') throw new Error('Worktree sucio; no se tocan cambios existentes. Usa una rama/worktree limpio.');
  const adapter = resolve(dirname(fileURLToPath(import.meta.url)),'g6-local-service-bus-client.ts');
  const output = makeChanges(repo, adapter);
  console.log(`Analisis OK: ${targets.length} puntos SDK en ${apps.length} microservicios; ${output.size} archivos planificados.`);
  for(const x of output.keys()) console.log(` - ${x}`);
  if (!apply) {
    console.log('DRY RUN. Usa --aplicar para modificar SOLAMENTE este worktree local (sin commit).');
    process.exit(0);
  }
  const old = new Map();
  const created = [];
  try {
    for (const [rel, contents] of output) {
      const full = join(repo, rel);
      if (existsSync(full)) old.set(full, readFileSync(full,'utf8'));
      else created.push(full);
      mkdirSync(dirname(full), {recursive:true});
      writeFileSync(full, contents, 'utf8');
    }
  } catch (err) {
    for(const [full, contents] of old) writeFileSync(full, contents, 'utf8');
    for(const full of created) if(existsSync(full)) rmSync(full);
    throw err;
  }
  console.log('Parche LOCAL aplicado. Verifica: npm run typecheck; npm test; git diff. No se hizo commit ni push.');
}
