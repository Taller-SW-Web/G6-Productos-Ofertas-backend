import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function provenance() {
  const git = (args) =>
    execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
  return {
    checkoutSha: git(['rev-parse', 'HEAD']),
    sourceHead: process.env.H6_SOURCE_HEAD ?? git(['rev-parse', 'HEAD']),
    hasUncommittedChanges: git(['status', '--porcelain']).length > 0,
    runId: process.env.GITHUB_RUN_ID ?? null,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
    event: process.env.GITHUB_EVENT_NAME ?? 'local',
    timestamp: new Date().toISOString(),
  };
}

export function writeEvidence(name, report) {
  const directory = resolve(
    process.env.H6_EVIDENCE_DIR ?? 'ops/observability/evidence/generated',
  );
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    resolve(directory, name),
    JSON.stringify(report, null, 2) + '\n',
  );
}
