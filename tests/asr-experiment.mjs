#!/usr/bin/env node
// Determinism experiment for the ASR sidecar: run the recording + live-transcription path
// repeatedly with each sidecar approach and measure pass rate and latency.
//   node tests/asr-experiment.mjs [runs=3] [approaches=stub,real]
// Each run: fresh new-build server, two publishers (English, Malay) playing the speech WAV,
// owner starts a recording with transcription, then polls until both channels have text.
import fs from 'node:fs';
import path from 'node:path';
import { HttpClient } from './lib/client.mjs';
import { MediaLab } from './lib/media.mjs';
import { SoundcastServer } from './lib/server.mjs';
import { makeProfile, timeouts, TMP_ROOT } from './lib/config.mjs';

const runs = Number(process.argv[2] || 3);
const approaches = (process.argv[3] || 'stub,real').split(',');
const speech = process.env.SC_TEST_SPEECH_WAV || '/tmp/sc-test/speech.wav';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function once(approach, index) {
  const profile = await makeProfile('new', `asrexp-${approach}-${index}`, { asrMode: approach });
  const server = new SoundcastServer(profile);
  const lab = await MediaLab.launch({ audioFile: speech });
  const result = { approach, run: index, ok: false };
  try {
    await server.start();
    const owner = new HttpClient(server.base);
    await owner.post('/api/auth/login', { role: 'admin', password: 'ownerpass' });
    await owner.put('/api/languages', { languages: ['English', 'Malay'] });
    for (const [name, language] of [['Ana', 'English'], ['Siti', 'Malay']]) {
      const pub = (await owner.post('/api/publishers', { name, channel_name: language })).body;
      const actor = await lab.actor(server.base, owner.cookie);
      await actor.call('publish', language, pub.id);
    }
    const t0 = Date.now();
    const start = await owner.post('/api/recordings/start', { event_name: 'ASR experiment', enable_transcription: true });
    result.startStatus = start.status;
    result.startMs = Date.now() - t0;
    if (start.status !== 200) { result.error = start.body?.message; return result; }
    const firstText = {};
    const deadline = t0 + timeouts(approach).transcriptMs;
    let docs = [];
    while (Date.now() < deadline && Object.keys(firstText).length < 2) {
      docs = (await owner.get('/api/transcriptions/current')).body?.docs || [];
      for (const doc of docs) if ((doc.text || '').trim() && !firstText[doc.channelName]) firstText[doc.channelName] = Date.now() - t0;
      await sleep(1000);
    }
    result.firstTextMs = firstText;
    result.allChannelsMs = Object.keys(firstText).length === 2 ? Math.max(...Object.values(firstText)) : null;
    result.ok = result.allChannelsMs !== null;
    result.sample = docs.map(d => `${d.channelName}: ${(d.text || '').trim().slice(0, 60)}`);
    await owner.post('/api/recordings/stop');
  } catch (error) {
    result.error = error.message;
  } finally {
    await lab.close();
    await server.stop();
    server.killFfmpeg();
    if (result.ok) fs.rmSync(profile.workDir, { recursive: true, force: true });
    else result.workDir = profile.workDir;
  }
  return result;
}

const results = [];
for (const approach of approaches) {
  for (let i = 1; i <= runs; i++) {
    const r = await once(approach, i);
    results.push(r);
    console.log(JSON.stringify(r));
  }
}

const table = approaches.map(approach => {
  const rs = results.filter(r => r.approach === approach);
  const times = rs.filter(r => r.ok).map(r => r.allChannelsMs).sort((a, b) => a - b);
  return {
    approach,
    runs: rs.length,
    passed: rs.filter(r => r.ok).length,
    startMs: rs.map(r => r.startMs),
    textBothChannelsMs: { min: times[0] ?? null, median: times[Math.floor(times.length / 2)] ?? null, max: times.at(-1) ?? null }
  };
});
console.table(table.map(t => ({ approach: t.approach, runs: t.runs, passed: t.passed, 'start ms': t.startMs.join('/'), 'text min ms': t.textBothChannelsMs.min, 'median': t.textBothChannelsMs.median, 'max': t.textBothChannelsMs.max })));
const out = path.join(TMP_ROOT, `asr-experiment-${Date.now()}.json`);
fs.writeFileSync(out, JSON.stringify({ runs: results, table }, null, 2));
console.log(`results: ${out}`);
