import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeChanges, targets, apps } from '../backend/instalar-adaptador.mjs';

const base = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(readFileSync(join(base,'config/Config.json'),'utf8'));
const m = JSON.parse(readFileSync(join(base,'manifest/g6-colas-19.json'),'utf8'));

test('19 destinos exactos sin duplicados e incluye auditoria piloto', () => {
 const names = m.queues.map(q=>q.name);
 const configured = cfg.UserConfig.Namespaces[0].Queues.map(q=>q.Name);
 assert.equal(names.length,19);
 assert.equal(new Set(names).size,19);
 assert.equal(new Set(configured).size,19);
 assert.deepEqual(configured,names);
 assert.equal(configured[0], 'g6.price-audit.from.pricing');
});
test('config del emulador bajo cuotas sin cambiar contratos cloud', () => {
 assert.equal(cfg.UserConfig.Namespaces.length,1);
 assert.equal(cfg.UserConfig.Namespaces[0].Name,'sbemulatorns');
 assert.deepEqual(cfg.UserConfig.Namespaces[0].Topics,[]);
 for(const q of cfg.UserConfig.Namespaces[0].Queues) {
  assert.equal(q.Properties.DefaultMessageTimeToLive,'PT1H');
  assert.equal(q.Properties.MaxDeliveryCount,10);
  assert.equal(q.Properties.DeadLetteringOnMessageExpiration,true);
  assert.equal(q.Properties.LockDuration,'PT1M');
  assert.equal(q.Properties.RequiresSession,false);
 }
});
test('unico origen G6 por cola y productores/consumidores presentes', () => {
 assert.ok(m.source.endsWith('ops/azure/service-bus/main.bicep'));
 assert.ok(m.queues.every(x=>x.name && x.producer && x.consumer));
 assert.equal(m.queues.filter(q=>q.name==='g6.promotions.commands').length,1);
});
test('11 fabricas del SDK en 8 servicios; generador valida y genera imports', () => {
 assert.equal(targets.length,11);
 assert.equal(apps.length,8);
 const fixture=mkdtempSync(join(tmpdir(),'g6bus-test-'));
 try {
  for(const path of targets) {
    const full=join(fixture,path);
    mkdirSync(dirname(full),{recursive:true});
    writeFileSync(full, `import { ServiceBusClient } from '@azure/service-bus';\nconst client = new ServiceBusClient('namespace', credential);\n`, 'utf8');
  }
  const plan=makeChanges(fixture, join(base,'backend/g6-local-service-bus-client.ts'));
  assert.equal(plan.size,targets.length+apps.length);
  assert.match(plan.get(targets[0]),/createG6ServiceBusClient\('namespace', credential\)/);
  assert.match(plan.get(targets[2]),/from '\.\.\/g6-local-service-bus-client\.js';/);
  assert.match(plan.get('apps/catalog-svc/src/g6-local-service-bus-client.ts'),/NODE_ENV !== 'development'/);
 } finally {rmSync(fixture,{recursive:true,force:true})}
});
test('permite instalar el adaptador solo para un grupo de servicios validado', () => {
 const fixture=mkdtempSync(join(tmpdir(),'g6bus-selected-test-'));
 try {
  for(const path of targets) {
    const full=join(fixture,path);
    mkdirSync(dirname(full),{recursive:true});
    writeFileSync(full, `import { ServiceBusClient } from '@azure/service-bus';\nconst client = new ServiceBusClient('namespace', credential);\n`, 'utf8');
  }
  const selected=['pricing-svc','price-audit-svc'];
  const plan=makeChanges(fixture, join(base,'backend/g6-local-service-bus-client.ts'), selected);
  assert.equal(plan.size,5);
  assert.ok([...plan.keys()].every(path => /apps\/(pricing-svc|price-audit-svc)\//.test(path)));
  assert.equal([...plan.keys()].filter(path => targets.includes(path)).length,3);
  assert.throws(
   () => makeChanges(fixture, join(base,'backend/g6-local-service-bus-client.ts'), ['api-gateway']),
   /Servicios no válidos/,
  );
 } finally {rmSync(fixture,{recursive:true,force:true})}
});
test('no imagenes ni claves reales, puertos solo loopback y SQL no expuesto',()=>{
 const compose=readFileSync(join(base,'docker-compose.yml'),'utf8');
 assert.match(compose,/127\.0\.0\.1:5672:5672/);
 assert.match(compose,/127\.0\.0\.1:5300:5300/);
 assert.match(compose,/mcr\.microsoft\.com\/azure-sql-edge:latest/);
 assert.ok(!/\n\s+- "1433:1433"/.test(compose));
 const demo=readFileSync(join(base,'backend/.env.emulador.example'),'utf8');
 assert.match(demo,/UseDevelopmentEmulator=true/);
 assert.match(demo,/NODE_ENV=development/);
});
