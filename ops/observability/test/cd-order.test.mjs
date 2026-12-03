import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Chile CD validates source after Environment approval and OIDC, before any observability write', () => {
  const workflow = readFileSync(
    '.github/workflows/cd-services-azure.yml',
    'utf8',
  );
  const deployStart = workflow.indexOf('\n  deploy:');
  const deployEnd = workflow.indexOf('\n  smoke:', deployStart);
  assert.ok(deployStart >= 0 && deployEnd > deployStart);
  const deploy = workflow.slice(deployStart, deployEnd);
  const approvedEnvironment = deploy.indexOf('environment: ${{ needs.prepare.outputs.environment }}');
  const protectedWindow = deploy.indexOf('Exigir ventana Chile abierta después de la aprobación');
  const login = deploy.indexOf('Autenticar en Azure mediante OIDC');
  const sourceRevalidation = deploy.indexOf(
    'Revalidar SHA, HEAD de master, CI y servicio antes de cualquier escritura Azure',
  );
  const observabilityApply = deploy.indexOf(
    'Preparar Workbook y centralización ACA con preflight, what-if y recuperación',
  );
  const imageDeployment = deploy.indexOf('Actualizar solo la imagen y verificar revisión/rollback');

  assert.ok(approvedEnvironment >= 0, 'GitHub Environment approval must gate deploy job');
  assert.ok(protectedWindow >= 0 && login >= 0);
  assert.ok(
    protectedWindow < login &&
      login < sourceRevalidation &&
      sourceRevalidation < observabilityApply &&
      observabilityApply < imageDeployment,
    'invalid SHA/source must fail before apply-azure.sh or image deployment can execute',
  );
  const finalRevalidation = deploy.indexOf(
    'Revalidar SHA y CI inmediatamente antes del despliegue',
  );
  assert.ok(finalRevalidation > observabilityApply && finalRevalidation < imageDeployment);
});

test('certification revalidates the selected authorized service, not a hard-coded service', () => {
  const workflow = readFileSync(
    '.github/workflows/cd-services-azure.yml',
    'utf8',
  );
  const certifyStart = workflow.indexOf('\n  certify_observability:');
  assert.ok(certifyStart >= 0);
  const certification = workflow.slice(certifyStart);
  assert.match(certification, /REQUESTED_SERVICE: \$\{\{ inputs\.service \}\}/);
  assert.match(certification, /validate-source\.sh "\$SOURCE_MODE" "\$REQUESTED_SERVICE" "\$SOURCE_SHA"/);
});
