import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startFixtureServer } from './fixture-server.mjs';

const BASELINE_SHA = 'b97fa0949fffe53c0435e624ec3bc48a7c4607fa';
const headRoot = process.cwd();
const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();
const baselineDir = join(tmpdir(), 'g6-h6-baseline-' + Date.now());

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function summarize(samples, reqsByCorr) {
  const durations = samples.map((s) => s.durationMs).sort((a, b) => a - b);
  const errors = samples.filter((s) => s.outcome !== 'success').length;
  const calls = {
    catalog: 0,
    inventory: 0,
    pricing_single: 0,
    pricing_batch: 0,
    aborted: 0,
  };
  for (const s of samples) {
    for (const r of reqsByCorr.get(s.correlationId) ?? []) {
      if (r.dep in calls) calls[r.dep]++;
      if (r.aborted) calls.aborted++;
    }
  }
  const totalMs = durations.reduce((a, b) => a + b, 0);
  return {
    samples: samples.length,
    p50Ms: Number(percentile(durations, 50).toFixed(2)),
    p95Ms: Number(percentile(durations, 95).toFixed(2)),
    p99Ms: Number(percentile(durations, 99).toFixed(2)),
    maxMs: Number((durations.at(-1) ?? 0).toFixed(2)),
    throughputRps:
      totalMs > 0 ? Number(((samples.length / totalMs) * 1000).toFixed(2)) : 0,
    errors,
    errorRate: Number((errors / Math.max(1, samples.length)).toFixed(4)),
    httpCalls: calls,
  };
}

function runVitestAsync(cwd, env) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [
        resolve(cwd, 'node_modules/vitest/vitest.mjs'),
        'run',
        'scripts/h6/recommendations/candidate-runner.spec.ts',
      ],
      { cwd, env: { ...process.env, ...env }, stdio: 'pipe' },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code !== 0) {
        rejectPromise(
          new Error(`Vitest failed (code=${code}): ${err || out}`),
        );
        return;
      }
      resolvePromise({ out, err });
    });
  });
}

const server = await startFixtureServer();
const tempFiles = [];
let baselineCreated = false;

try {
  execFileSync('git', ['worktree', 'add', '--detach', baselineDir, BASELINE_SHA], {
    stdio: 'pipe',
  });
  baselineCreated = true;
  if (!existsSync(join(baselineDir, 'node_modules'))) {
    symlinkSync(
      join(headRoot, 'node_modules'),
      join(baselineDir, 'node_modules'),
      'junction',
    );
  }
  mkdirSync(join(baselineDir, 'scripts/h6/recommendations'), {
    recursive: true,
  });
  copyFileSync(
    resolve(headRoot, 'scripts/h6/recommendations/candidate-runner.spec.ts'),
    join(baselineDir, 'scripts/h6/recommendations/candidate-runner.spec.ts'),
  );

  const runs = [
    {
      candidate: 'A',
      cwd: baselineDir,
      ctxMs: 4000,
      reqMs: 4000,
    },
    {
      candidate: 'B',
      cwd: headRoot,
      ctxMs: 4000,
      reqMs: 6500,
    },
    {
      candidate: 'C',
      cwd: headRoot,
      ctxMs: 5500,
      reqMs: 6500,
    },
  ];

  const results = {};
  for (const r of runs) {
    const outFile = join(tmpdir(), `h6-cand-${r.candidate}-${Date.now()}.json`);
    tempFiles.push(outFile);
    await runVitestAsync(r.cwd, {
      H6_CANDIDATE: r.candidate,
      H6_FIXTURE_URL: server.origin,
      H6_OUT_FILE: outFile,
      H6_CONTEXT_TIMEOUT_MS: String(r.ctxMs),
      H6_REQUEST_TIMEOUT_MS: String(r.reqMs),
    });
    const parsed = JSON.parse(readFileSync(outFile, 'utf8'));
    const reqsByCorr = new Map();
    for (const req of server.requests) {
      const list = reqsByCorr.get(req.correlationId) ?? [];
      list.push(req);
      reqsByCorr.set(req.correlationId, list);
    }
    const byScenario = (name) =>
      summarize(
        parsed.samples.filter((s) => s.scenario === name),
        reqsByCorr,
      );
    results[r.candidate] = {
      recreated_context: byScenario('recreated_context'),
      warm: byScenario('warm'),
      concurrent_4: byScenario('concurrent_4'),
      sampleCount: parsed.samples.length,
    };
    server.requests.length = 0;
  }

  const report = {
    baselineSha: BASELINE_SHA,
    headSha,
    note: 'Controlled local HTTP fixture benchmark (not Azure certification). p99 with n=10..20 has low statistical resolution. Persistence is fixture (does not measure real PgPool).',
    results,
  };
  writeFileSync(
    resolve(headRoot, 'scripts/h6/recommendations/benchmark-results.json'),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(results));
} finally {
  await server.close();
  for (const f of tempFiles) {
    try {
      rmSync(f, { force: true });
    } catch {
      // ignore
    }
  }
  if (baselineCreated) {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', baselineDir], {
        stdio: 'pipe',
      });
    } catch {
      // ignore
    }
  }
}
