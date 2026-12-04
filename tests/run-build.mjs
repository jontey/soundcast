#!/usr/bin/env node
// Run the scenario story against one build and write its observations as JSON.
//   node tests/run-build.mjs new|old [out.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runStory } from './scenarios.mjs';
import { ADAPTERS } from './lib/adapters.mjs';
import { makeProfile, ASR_MODE, TMP_ROOT } from './lib/config.mjs';

export async function runBuild(build, { asrMode = ASR_MODE, log = console.log } = {}) {
  const profile = await makeProfile(build, 'story', { asrMode });
  log(`[${build}] ${profile.buildDir} on :${profile.port}, ASR ${asrMode}, work dir ${profile.workDir}`);
  return runStory({
    build,
    adapter: ADAPTERS[build],
    profile,
    asrMode,
    onScenario: async (name, fn) => {
      const t0 = Date.now();
      const result = await fn();
      const status = result?.skipped ? `skipped (${result.skipped})` : result?.error ? 'ERROR' : result?.failures?.length ? `${result.failures.length} unmet` : 'ok';
      log(`[${build}] ${name}: ${status} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
      for (const f of result?.failures || []) log(`    unmet ${f.key}: got ${JSON.stringify(f.value)}, expected ${JSON.stringify(f.expected)}`);
      if (result?.error) log(`    ${result.error.error.split('\n').slice(0, 3).join('\n    ')}`);
      return result;
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const build = process.argv[2] || 'new';
  const out = process.argv[3] || path.join(TMP_ROOT, `observations-${build}-${Date.now()}.json`);
  const result = await runBuild(build);
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(`observations: ${out}`);
  console.log(`metrics: ${JSON.stringify(result.metrics)}`);
  process.exit(result.errors.length ? 1 : 0);
}
