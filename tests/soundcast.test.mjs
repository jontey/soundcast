// `npm test`: the scenario story against the new build, then the room-era DB upgrades.
// Starts its own servers on free ports (defaults 15100+), a stub ASR sidecar unless SC_ASR=real,
// and Chromium with a fake microphone. Everything it starts is stopped when it ends.
// Work dirs are kept under $SC_TEST_TMP (default <os tmpdir>/soundcast-tests) only when a test fails
// or SC_KEEP=1.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { scenarios, Story } from './scenarios.mjs';
import { roomEraUpgrade, liveDbUpgrade, LIVE_DB } from './upgrade.mjs';
import { ADAPTERS } from './lib/adapters.mjs';
import { makeProfile, ASR_MODE } from './lib/config.mjs';

const workDirs = [];
let failed = false;

function report(t, result) {
  for (const k of result.known || []) t.diagnostic(`KNOWN ISSUE (both builds) ${k.key}: ${k.note} (observed ${JSON.stringify(k.value)})`);
  if (result.error) {
    failed = true;
    assert.fail(result.error.error);
  }
  if (result.failures?.length) {
    failed = true;
    assert.fail(result.failures.map(f => `${f.key}: got ${JSON.stringify(f.value)}, expected ${JSON.stringify(f.expected)}`).join('\n'));
  }
}

describe(`new build story (ASR ${ASR_MODE})`, () => {
  let story;
  before(async () => {
    const profile = await makeProfile('new', 'test-story');
    workDirs.push(profile.workDir);
    story = new Story({ build: 'new', adapter: ADAPTERS.new, profile, asrMode: ASR_MODE });
    await story.start();
  });
  after(async () => {
    await story?.finish();
    if (story) t_metrics(story.result().metrics);
  });
  for (const scenario of scenarios) {
    test(scenario.name, async t => {
      const result = await story.run(scenario);
      if (result.skipped) return t.skip(result.skipped);
      report(t, result);
    });
  }
});

describe('room-era database upgrade', () => {
  test('two-room fixture upgrades to the single-room layout', async t => {
    const profile = await makeProfile('new', 'test-upgrade');
    workDirs.push(profile.workDir);
    const rec = await roomEraUpgrade(profile);
    report(t, { failures: rec.failures });
  });

  test('copy of the live database upgrades without losing rows', { skip: !fs.existsSync(LIVE_DB) && `no live DB at ${LIVE_DB}` }, async t => {
    const profile = await makeProfile('new', 'test-livedb');
    workDirs.push(profile.workDir);
    const rec = await liveDbUpgrade(profile);
    report(t, { failures: rec.failures });
  });
});

function t_metrics(metrics) {
  console.log(`# metrics ${JSON.stringify(metrics)}`);
}

after(() => {
  if (failed || process.env.SC_KEEP === '1') {
    console.log(`# kept work dirs:\n#   ${workDirs.join('\n#   ')}`);
    return;
  }
  for (const dir of workDirs) fs.rmSync(dir, { recursive: true, force: true });
});
