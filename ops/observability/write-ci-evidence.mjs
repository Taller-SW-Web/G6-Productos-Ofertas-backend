import { provenance, writeEvidence } from './test/evidence.mjs';
const steps = JSON.parse(process.env.H6_STEP_RESULTS);
const checks = Object.entries(steps).map(([name, step]) => ({
  name,
  outcome: step.outcome,
  conclusion: step.conclusion,
}));
const passed =
  checks.length > 0 && checks.every((s) => s.conclusion === 'success');
writeEvidence('quality.json', {
  provenance: provenance(),
  scope:
    'observability-workflow-only; other mandatory workflows have independent conclusions',
  result: passed ? 'PASS' : 'FAIL',
  workflowUrl: `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
  artifactName: `observabilidad-${process.env.H6_SOURCE_HEAD}`,
  checks,
  azureDeployment: 'NOT_EXECUTED',
  realAzureIngestion: 'NOT_EXECUTED',
  azureAlertNotifications: 'NOT_EXECUTED',
});
if (!passed) process.exitCode = 1;
