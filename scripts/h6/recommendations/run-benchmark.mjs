import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
const baselineDir = mkdtempSync(join(tmpdir(), 'g6-h6-baseline-'));

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function summarize(samples, wallMs, reqsByCorr) {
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
  return {
    samples: samples.length,
    wallMs: Number(wallMs.toFixed(2)),
    p50Ms: Number(percentile(durations, 50).toFixed(2)),
    p95Ms: Number(percentile(durations, 95).toFixed(2)),
    p99Ms: Number(percentile(durations, 99).toFixed(2)),
    maxMs: Number((durations.at(-1) ?? 0).toFixed(2)),
    throughputRps:
      wallMs > 0 ? Number(((samples.length / wallMs) * 1000).toFixed(2)) : 0,
    successfulThroughputRps:
      wallMs > 0
        ? Number((((samples.length - errors) / wallMs) * 1000).toFixed(2))
        : 0,
    errors,
    errorRate: Number((errors / Math.max(1, samples.length)).toFixed(4)),
    httpCalls: calls,
  };
}

function spawnAsync(cmd, args, cwd, env = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: 'pipe',
      shell: process.platform === 'win32' && cmd.endsWith('.cmd'),
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`${cmd} failed (code=${code}): ${err || out}`));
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

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  await spawnAsync(npmCmd, ['ci'], baselineDir);

  mkdirSync(join(baselineDir, 'scripts/h6/recommendations'), {
    recursive: true,
  });
  copyFileSync(
    resolve(headRoot, 'scripts/h6/recommendations/candidate-runner.spec.ts'),
    join(baselineDir, 'scripts/h6/recommendations/candidate-runner.spec.ts'),
  );

  const runs = [
    { candidate: 'A', cwd: baselineDir, ctxMs: 4000, reqMs: 4000 },
    { candidate: 'B', cwd: headRoot, ctxMs: 4000, reqMs: 6500 },
    { candidate: 'C', cwd: headRoot, ctxMs: 5500, reqMs: 6500 },
  ];

  const results = {};
  const allSamples = {};
  const firstSuccessByCandidate = {};

  for (const r of runs) {
    const outFile = join(tmpdir(), `h6-cand-${r.candidate}-${Date.now()}.json`);
    tempFiles.push(outFile);
    await spawnAsync(
      process.execPath,
      [
        resolve(r.cwd, 'node_modules/vitest/vitest.mjs'),
        'run',
        'scripts/h6/recommendations/candidate-runner.spec.ts',
      ],
      r.cwd,
      {
        H6_RECOMMENDATIONS_BENCHMARK: '1',
        H6_CANDIDATE: r.candidate,
        H6_FIXTURE_URL: server.origin,
        H6_OUT_FILE: outFile,
        H6_CONTEXT_TIMEOUT_MS: String(r.ctxMs),
        H6_REQUEST_TIMEOUT_MS: String(r.reqMs),
      },
    );
    const parsed = JSON.parse(readFileSync(outFile, 'utf8'));
    allSamples[r.candidate] = parsed.samples;
    const firstOk = parsed.samples.find((s) => s.outcome === 'success');
    if (firstOk) firstSuccessByCandidate[r.candidate] = firstOk.recommendations;

    const reqsByCorr = new Map();
    for (const req of server.requests) {
      const list = reqsByCorr.get(req.correlationId) ?? [];
      list.push(req);
      reqsByCorr.set(req.correlationId, list);
    }
    const byScenario = (name) =>
      summarize(
        parsed.samples.filter((s) => s.scenario === name),
        parsed.wallMsByScenario[name] ?? 0,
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

  let equivalenceVerified = false;
  if (
    allSamples.A?.length &&
    allSamples.B?.length &&
    allSamples.C?.length
  ) {
    const okA = allSamples.A.filter((s) => s.outcome === 'success');
    const okB = allSamples.B.filter((s) => s.outcome === 'success');
    const okC = allSamples.C.filter((s) => s.outcome === 'success');
    if (okA.length > 0 && okB.length > 0 && okC.length > 0) {
      const expected = okA[0].recommendations;
      for (const s of [...okA, ...okB, ...okC]) {
        assert.deepStrictEqual(s.recommendations, expected);
      }
      equivalenceVerified = true;
    }
  }

  const meta = {
    executedAtUtc: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    baselineSha: BASELINE_SHA,
    headSha,
    equivalenceVerified,
    note: 'Controlled local HTTP fixture benchmark (not Azure certification). p99 with n=10..20 has low statistical resolution. Persistence is fixture (does not measure real PgPool).',
  };

  writeFileSync(
    resolve(headRoot, 'scripts/h6/recommendations/benchmark-results.json'),
    JSON.stringify({ ...meta, results }, null, 2),
  );
  writeFileSync(
    resolve(headRoot, 'scripts/h6/recommendations/benchmark-samples.json'),
    JSON.stringify({ ...meta, samples: allSamples }, null, 2),
  );

  const results24 = {};
  const allSamples24 = {};
  for (const run of runs) {
    const outFile = join(
      tmpdir(),
      `h6-rec-${run.candidate}-24sku-${Date.now()}.json`,
    );
    tempFiles.push(outFile);
    await spawnAsync(
      process.execPath,
      [
        resolve(run.cwd, 'node_modules/vitest/vitest.mjs'),
        'run',
        '--config',
        'vitest.config.ts',
        'scripts/h6/recommendations/candidate-runner.spec.ts',
      ],
      run.cwd,
      {
        H6_RECOMMENDATIONS_BENCHMARK: '1',
        H6_CANDIDATE: run.candidate,
        H6_FIXTURE_URL: server.origin,
        H6_OUT_FILE: outFile,
        H6_CONTEXT_TIMEOUT_MS: String(run.ctxMs),
        H6_REQUEST_TIMEOUT_MS: String(run.reqMs),
        H6_SCENARIO: '24sku',
      },
    );
    const payload = JSON.parse(readFileSync(outFile, 'utf8'));
    allSamples24[run.candidate] = payload.samples;
    const reqsByCorr24 = new Map();
    for (const req of server.requests) {
      const list = reqsByCorr24.get(req.correlationId) ?? [];
      list.push(req);
      reqsByCorr24.set(req.correlationId, list);
    }
    const byScenario24 = (name) =>
      summarize(
        payload.samples.filter((s) => s.scenario === name),
        payload.wallMsByScenario[name] ?? 0,
        reqsByCorr24,
      );
    results24[run.candidate] = {
      recreated_context: byScenario24('recreated_context'),
      warm: byScenario24('warm'),
      concurrent_4: byScenario24('concurrent_4'),
      sampleCount: payload.samples.length,
    };
    server.requests.length = 0;
  }

  let equivalence24Sku = 'NOT_VERIFIED';
  const okA24 = (allSamples24.A ?? []).filter((s) => s.outcome === 'success');
  const okB24 = (allSamples24.B ?? []).filter((s) => s.outcome === 'success');
  const okC24 = (allSamples24.C ?? []).filter((s) => s.outcome === 'success');
  if (okA24.length > 0 && okB24.length > 0 && okC24.length > 0) {
    const expected24 = okA24[0].recommendations;
    for (const s of [...okA24, ...okB24, ...okC24]) {
      assert.deepStrictEqual(s.recommendations, expected24);
    }
    equivalence24Sku = 'VERIFIED_ABC';
  } else if (okA24.length === 0 && okB24.length > 0 && okC24.length > 0) {
    const expectedBC = okB24[0].recommendations;
    for (const s of [...okB24, ...okC24]) {
      assert.deepStrictEqual(s.recommendations, expectedBC);
    }
    equivalence24Sku = 'A_DEADLINE_FAILED_BC_EQUIVALENT';
  }

  const meta24 = {
    ...meta,
    scenario: '24sku (6 products x 4 SKUs)',
    equivalence24Sku,
  };
  writeFileSync(
    resolve(
      headRoot,
      'scripts/h6/recommendations/benchmark-results-24sku.json',
    ),
    JSON.stringify({ ...meta24, results: results24 }, null, 2),
  );
  writeFileSync(
    resolve(
      headRoot,
      'scripts/h6/recommendations/benchmark-samples-24sku.json',
    ),
    JSON.stringify({ ...meta24, samples: allSamples24 }, null, 2),
  );
  writeFileSync(
    resolve(headRoot, 'scripts/h6/recommendations/benchmark-report.md'),
    `# Benchmark Diferencial H6 (${meta.executedAtUtc})\n\n- **Baseline:** \`${BASELINE_SHA}\`\n- **HEAD:** \`${headSha}\`\n- **Equivalencia 4 SKU (deepStrictEqual A === B === C):** ${equivalenceVerified}\n- **Equivalencia 24 SKU (6 productos x 4 SKU):** ${equivalence24Sku}\n- **Limitación:** Fixture HTTP local sintético; \`p99\` con n=5..20 tiene baja resolución estadística y no sustituye evidencia en Azure ni PgPool real.\n`,
  );
  console.log(
    JSON.stringify({
      equivalenceVerified,
      equivalence24Sku,
      results,
      results24,
    }),
  );
} finally {
  await server.close();
  for (const f of tempFiles) {
    rmSync(f, { force: true });
  }
  if (baselineCreated) {
    execFileSync('git', ['worktree', 'remove', '--force', baselineDir], {
      stdio: 'pipe',
    });
  }
}
