#!/usr/bin/env node
// `npm run test:diff`: run the scenario story against the old (room-era) build and the new build,
// compare their normalised observations, and fail on any difference not explained in
// tests/expected-differences.json.
//   SC_OLD_BUILD   old checkout (default /tmp/sc-sharpen/old)
//   SC_DIFF_OUT    where to write the machine-readable diff (default $SC_TEST_TMP/diff-<time>.json)
//   SC_ASR         stub (default) or real
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runBuild } from './run-build.mjs';
import { OLD_BUILD_DIR, TMP_ROOT, ASR_MODE } from './lib/config.mjs';
import { NEW_BUILD_DIR, TESTS_DIR } from './lib/server.mjs';

const EXPECTED_PATH = path.join(TESTS_DIR, 'expected-differences.json');
// Object key order is not behaviour (e.g. channel stats listed in creation vs configured order); array order is.
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  : value;
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const globToRegex = glob => new RegExp(`^${glob.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);

function commitOf(dir) {
  try { return execFileSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return null; }
}

/** Compare two observation maps; classify each difference against the expected list. */
export function compare(oldObs, newObs, expected) {
  const keys = [...new Set([...Object.keys(oldObs), ...Object.keys(newObs)])].sort();
  const differences = [];
  const used = new Set();
  for (const key of keys) {
    const before = key in oldObs ? oldObs[key] : '<absent>';
    const after = key in newObs ? newObs[key] : '<absent>';
    if (same(before, after)) continue;
    const entry = expected.find(e => globToRegex(e.key).test(key) &&
      (!('old' in e) || same(e.old, before)) && (!('new' in e) || same(e.new, after)));
    if (entry) used.add(entry);
    differences.push({ key, old: before, new: after, status: entry ? 'expected' : 'unexplained', reason: entry?.reason ?? null });
  }
  const stale = expected.filter(e => !used.has(e)).map(e => e.key);
  return { compared: keys.length, differences, stale };
}

async function main() {
  if (!fs.existsSync(path.join(OLD_BUILD_DIR, 'src', 'server.js'))) {
    console.error(`No old build at ${OLD_BUILD_DIR} (set SC_OLD_BUILD)`);
    process.exit(2);
  }
  const expected = JSON.parse(fs.readFileSync(EXPECTED_PATH, 'utf8')).differences;
  const started = Date.now();
  const oldResult = await runBuild('old');
  const newResult = await runBuild('new');
  const { compared, differences, stale } = compare(oldResult.observations, newResult.observations, expected);
  const unexplained = differences.filter(d => d.status === 'unexplained');

  const report = {
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    asrMode: ASR_MODE,
    old: { dir: OLD_BUILD_DIR, commit: commitOf(OLD_BUILD_DIR), errors: oldResult.errors, knownIssues: oldResult.known },
    new: { dir: NEW_BUILD_DIR, commit: commitOf(NEW_BUILD_DIR), errors: newResult.errors, unmet: newResult.failures, knownIssues: newResult.known },
    summary: { compared, identical: compared - differences.length, expected: differences.length - unexplained.length, unexplained: unexplained.length, staleExpectations: stale.length },
    differences,
    staleExpectations: stale,
    metrics: { old: oldResult.metrics, new: newResult.metrics }
  };
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const out = process.env.SC_DIFF_OUT || path.join(TMP_ROOT, `diff-${Date.now()}.json`);
  fs.writeFileSync(out, JSON.stringify(report, null, 2));

  console.log(`\nCompared ${compared} observations: ${report.summary.identical} identical, ${report.summary.expected} expected differences, ${unexplained.length} unexplained.`);
  for (const d of differences) {
    console.log(`  ${d.status === 'expected' ? 'expected   ' : 'UNEXPLAINED'} ${d.key}\n      old ${JSON.stringify(d.old)}\n      new ${JSON.stringify(d.new)}${d.reason ? `\n      reason: ${d.reason}` : ''}`);
  }
  for (const key of stale) console.log(`  stale expectation (no such difference now): ${key}`);
  if (newResult.failures.length) console.log(`New build unmet checks:\n  ${newResult.failures.map(f => `${f.key}: ${JSON.stringify(f.value)}`).join('\n  ')}`);
  if (newResult.errors.length || oldResult.errors.length) console.log(`Scenario errors: ${JSON.stringify([...oldResult.errors, ...newResult.errors].map(e => `${e.scenario}: ${e.error.split('\n')[0]}`))}`);
  console.log(`diff: ${out}`);
  const ok = !unexplained.length && !newResult.failures.length && !newResult.errors.length && !oldResult.errors.length;
  console.log(ok ? 'DIFF OK' : 'DIFF FAILED');
  if (ok && process.env.SC_KEEP !== '1') for (const r of [oldResult, newResult]) fs.rmSync(r.workDir, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
