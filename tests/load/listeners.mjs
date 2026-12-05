#!/usr/bin/env node
// Listener load test: one fake-mic publisher per channel, N headless listeners per channel,
// server CPU/RSS sampling, studio-reported listener counts, drops and audio progress.
//
//   node tests/load/listeners.mjs --base http://127.0.0.1:3000 --server-pid 1234 \
//     --channels English,BM,Tamil --per-channel 50 --duration 180 --mode inpage
//
// --layout rooms targets the pre-refactor build (/room/<slug>/listen, /api/rooms/<slug>, /ws/admin).
// See tests/load/README.md.
import { chromium } from 'playwright';
import WebSocket from 'ws';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const BASE = args.base || 'http://127.0.0.1:3000';
const LAYOUT = args.layout || 'single';           // single | rooms
const SLUG = args.slug || 'main';
const CHANNELS = (args.channels || 'English').split(',').map(s => s.trim()).filter(Boolean);
const PER_CHANNEL = Number(args['per-channel'] || 10);
const DURATION = Number(args.duration || 60) * 1000;
const MODE = args.mode || 'inpage';               // inpage | pages
const REAL_PER_CHANNEL = Number(args['real-per-channel'] || 0); // inpage mode: this many per channel use the real listener page
const PER_PAGE = Number(args['per-page'] || 25);  // inpage: listeners per page
const CONCURRENCY = Number(args.concurrency || 10);
const SAMPLE = Number(args.sample || 5);          // listeners per channel sampled for audio progress
const SERVER_PID = args['server-pid'] ? Number(args['server-pid']) : null;
const PASSWORD = args.password || process.env.ADMIN_PASSWORD || 'ownerpass';
const AUDIO = args.audio || '/tmp/sc-test/speech.wav';
const OUT = args.out || null;
const SKIP_PUBLISH = args['no-publish'] === 'true';
const rooms = LAYOUT === 'rooms';
const apiBase = rooms ? `/api/rooms/${SLUG}` : '/api';
const listenPath = rooms ? `/room/${SLUG}/listen` : '/';
const studioWsPath = rooms ? '/ws/admin' : '/ws/studio';
const sfuChannelId = ch => rooms ? `${SLUG}:${ch}` : ch;
const t0 = Date.now();
const log = (...a) => console.log(`[load ${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- process tree sampling (CPU from cumulative cpu time, RSS summed) ----------
function cpuSeconds(t) {
  // ps time: [[dd-]hh:]mm:ss.cc
  let days = 0;
  if (t.includes('-')) { const [d, rest] = t.split('-'); days = Number(d); t = rest; }
  const parts = t.split(':').map(Number);
  let s = 0;
  for (const p of parts) s = s * 60 + p;
  return s + days * 86400;
}
function treeUsage(rootPid) {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,time='], { encoding: 'utf8' });
  const rows = out.trim().split('\n').map(l => l.trim().split(/\s+/)).map(([pid, ppid, rss, time]) => ({ pid: +pid, ppid: +ppid, rss: +rss, cpu: cpuSeconds(time) }));
  const pids = new Set([rootPid]);
  let grew = true;
  while (grew) { grew = false; for (const r of rows) if (pids.has(r.ppid) && !pids.has(r.pid)) { pids.add(r.pid); grew = true; } }
  const mine = rows.filter(r => pids.has(r.pid));
  return { pids: mine.map(r => r.pid), procs: mine.length, rssMB: mine.reduce((a, r) => a + r.rss, 0) / 1024, cpuSec: mine.reduce((a, r) => a + r.cpu, 0) };
}
// macOS: ps RSS excludes compressed pages, so also read top's MEM (physical footprint) when asked.
function footprintMB(pids) {
  if (process.platform !== 'darwin' || !pids.length) return null;
  const out = execFileSync('top', ['-l', '1', '-stats', 'pid,mem', ...pids.flatMap(p => ['-pid', String(p)])], { encoding: 'utf8' });
  const unit = { B: 1 / 1048576, K: 1 / 1024, M: 1, G: 1024 };
  let total = 0;
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+([\d.]+)([BKMG])\+?-?$/);
    if (m && pids.includes(Number(m[1]))) total += Number(m[2]) * unit[m[3]];
  }
  return +total.toFixed(1);
}
function sampler(name, pid, withFootprint = false) {
  const samples = [];
  let prev = null;
  const take = () => {
    try {
      const u = treeUsage(pid); const now = Date.now();
      const cpuPct = prev ? ((u.cpuSec - prev.cpuSec) / ((now - prev.at) / 1000)) * 100 : null;
      samples.push({ t: Math.round((now - t0) / 1000), cpuPct, rssMB: +u.rssMB.toFixed(1), footprintMB: withFootprint ? footprintMB(u.pids) : undefined, procs: u.procs, phase: sampler.phase });
      prev = { ...u, at: now };
    } catch (e) { samples.push({ t: Math.round((Date.now() - t0) / 1000), error: e.message }); }
  };
  take();
  const timer = setInterval(take, 5000);
  return { name, samples, stop: () => { clearInterval(timer); take(); } };
}
sampler.phase = 'setup';
function summarize(samples, phase) {
  const s = samples.filter(x => x.phase === phase && x.cpuPct != null);
  if (!s.length) return null;
  const cpu = s.map(x => x.cpuPct), rss = s.map(x => x.rssMB), fp = s.map(x => x.footprintMB).filter(x => x != null);
  const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
  const out = { n: s.length, cpuAvg: +avg(cpu).toFixed(1), cpuMax: +Math.max(...cpu).toFixed(1), rssAvg: +avg(rss).toFixed(1), rssMax: +Math.max(...rss).toFixed(1), rssEnd: rss.at(-1) };
  if (fp.length) Object.assign(out, { footprintAvg: +avg(fp).toFixed(1), footprintMax: +Math.max(...fp).toFixed(1), footprintEnd: fp.at(-1) });
  return out;
}

// ---------- owner session + studio live counts ----------
async function login() {
  const r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'admin', password: PASSWORD }) });
  if (!r.ok) throw new Error(`owner login ${r.status}: ${await r.text()}`);
  const m = (r.headers.get('set-cookie') || '').match(/soundcast_session=([a-f0-9]+)/);
  if (!m) throw new Error('no session cookie');
  return m[1];
}
function studioStats(cookie) {
  const history = [];
  const url = BASE.replace(/^http/, 'ws') + studioWsPath;
  const ws = new WebSocket(url, { headers: { cookie: `soundcast_session=${cookie}` } });
  ws.on('message', buf => {
    let msg; try { msg = JSON.parse(buf.toString()); } catch { return; }
    if (msg.type !== 'channel-stats') return;
    const stats = rooms ? (msg.stats?.[SLUG] || {}) : (msg.stats || {});
    history.push({ t: Math.round((Date.now() - t0) / 1000), phase: sampler.phase, stats });
  });
  ws.on('error', e => log('studio ws error', e.message));
  const timer = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'refresh' })); }, 5000);
  return { history, close: () => { clearInterval(timer); ws.close(); } };
}

// ---------- publishers ----------
async function startPublishers(browser, cookie) {
  const host = new URL(BASE).hostname;
  const pages = [];
  for (const ch of CHANNELS) {
    const ctx = await browser.newContext({ permissions: ['microphone'] });
    await ctx.addCookies([{ name: 'soundcast_session', value: cookie, domain: host, path: '/' }]);
    const p = await ctx.newPage();
    await p.goto(`${BASE}/studio`);
    await p.waitForSelector('#studioView:not(.hidden)', { timeout: 15000 });
    const speak = p.locator('#speakBtn');
    if (await speak.isVisible()) await speak.click();
    await p.waitForSelector('#broadcastName', { state: 'visible', timeout: 10000 });
    await p.waitForFunction(c => [...document.querySelectorAll('#broadcastChannel option')].some(o => o.value === c), ch, { timeout: 10000 });
    await p.fill('#broadcastName', `Load ${ch}`);
    await p.selectOption('#broadcastChannel', ch);
    await p.click('#startBroadcastBtn');
    await p.waitForFunction(() => /Broadcasting|Live|On air/i.test(document.getElementById('micStatus').textContent), null, { timeout: 20000 });
    log(`publisher on ${ch}:`, await p.locator('#micStatus').innerText());
    pages.push(p);
  }
  return pages;
}

// ---------- listeners: inpage mode (many raw mediasoup-client listeners per page) ----------
// Each listener has its own /ws socket, Device, recv transport, consumer and <audio> element,
// using the same signalling messages as the listener page.
const IN_PAGE_LISTENER = `
window.__L = window.__L || [];
window.spawnListener = (channelId, label) => new Promise((resolve) => {
  const rec = { label, channelId, state: 'connecting', t0: performance.now(), events: [] };
  window.__L.push(rec);
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(proto + '//' + location.host + '/ws');
  let device, transport;
  const done = (ok, why) => { if (rec.settled) return; rec.settled = true; rec.connectMs = Math.round(performance.now() - rec.t0); if (!ok) { rec.state = 'failed'; rec.error = why; } resolve(ok); };
  const ev = (e) => { rec.events.push([Math.round(performance.now() - rec.t0), e]); };
  setTimeout(() => done(false, 'timeout ' + rec.state), 30000);
  ws.onclose = () => { ev('ws-close'); if (rec.state === 'listening') rec.state = 'dropped'; done(false, 'ws closed'); };
  ws.onerror = () => ev('ws-error');
  ws.onopen = () => ws.send(JSON.stringify({ action: 'get-rtpCapabilities' }));
  ws.onmessage = async (m) => {
    const { action, data } = JSON.parse(m.data);
    try {
      if (action === 'rtpCapabilities') {
        device = new mediasoupClient.Device();
        await device.load({ routerRtpCapabilities: data });
        ws.send(JSON.stringify({ action: 'create-listener-transport', data: { channelId, displayName: 'Listener' } }));
      } else if (action === 'listener-transport-created') {
        transport = device.createRecvTransport({ ...data, iceServers: [] });
        transport.on('connect', ({ dtlsParameters }, cb) => { ws.send(JSON.stringify({ action: 'connect-listener-transport', data: { dtlsParameters } })); cb(); });
        transport.on('connectionstatechange', s => { ev('ice-' + s); if ((s === 'failed' || s === 'disconnected' || s === 'closed') && rec.state === 'listening') rec.state = 'dropped'; });
        ws.send(JSON.stringify({ action: 'consume-audio', data: { rtpCapabilities: device.rtpCapabilities } }));
      } else if (action === 'consumer-created') {
        const items = Array.isArray(data) ? data : [data];
        const stream = new MediaStream();
        rec.consumers = [];
        for (const it of items) {
          const c = await transport.consume({ id: it.id, producerId: it.producerId, kind: it.kind, rtpParameters: it.rtpParameters });
          c.track.onended = () => ev('track-ended');
          rec.consumers.push(c);
          stream.addTrack(c.track);
        }
        const audio = new Audio();
        audio.srcObject = stream;
        audio.volume = 0.01;
        rec.audio = audio;
        await audio.play().catch(e => ev('play-error ' + e.message));
        rec.state = 'listening';
        done(true);
      } else if (action === 'waiting-for-publisher') {
        rec.state = 'waiting'; ev('waiting');
      } else if (action === 'producer-stopped') {
        ev('producer-stopped'); if (rec.state === 'listening') rec.state = 'dropped';
      } else if (action === 'error') {
        ev('error ' + (data && data.message)); done(false, 'server error: ' + (data && data.message));
      }
    } catch (e) { ev('exception ' + e.message); done(false, e.message); }
  };
  rec.ws = ws;
});
window.listenerSnapshot = async (withStats) => Promise.all(window.__L.map(async (r) => {
  const tracks = r.audio && r.audio.srcObject ? r.audio.srcObject.getAudioTracks() : [];
  const out = { label: r.label, state: r.state, error: r.error, connectMs: r.connectMs, events: r.events.slice(-5),
    currentTime: r.audio ? r.audio.currentTime : null, paused: r.audio ? r.audio.paused : null,
    tracks: tracks.map(t => t.readyState), wsOpen: r.ws && r.ws.readyState === 1 };
  if (withStats && r.consumers && r.consumers[0]) {
    try {
      const st = await r.consumers[0].getStats();
      st.forEach(s => { if (s.type === 'inbound-rtp') Object.assign(out, { packetsReceived: s.packetsReceived, packetsLost: s.packetsLost, jitter: s.jitter, concealedSamples: s.concealedSamples, totalSamplesReceived: s.totalSamplesReceived, audioLevel: s.audioLevel }); });
    } catch {}
  }
  return out;
}));
`;

async function runInpage(browser, plan) {
  const pages = [];
  const pageCount = Math.ceil(plan.length / PER_PAGE);
  for (let i = 0; i < pageCount; i++) {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    await p.goto(`${BASE}${listenPath}`);
    await p.waitForFunction(() => typeof mediasoupClient !== 'undefined');
    await p.evaluate(IN_PAGE_LISTENER);
    pages.push(p);
  }
  let next = 0; const results = [];
  const worker = async () => {
    while (next < plan.length) {
      const i = next++; const item = plan[i];
      const p = pages[Math.floor(i / PER_PAGE)];
      results[i] = await p.evaluate(([cid, label]) => window.spawnListener(cid, label), [sfuChannelId(item.channel), item.label]);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return {
    snapshot: async (withStats) => (await Promise.all(pages.map(p => p.evaluate(w => window.listenerSnapshot(w), withStats).catch(e => [{ state: 'page-error', error: e.message }])))).flat(),
    close: () => Promise.all(pages.map(p => p.context().close())),
  };
}

// ---------- listeners: pages mode (the real listener page, one context per listener) ----------
async function runPages(browser, plan) {
  const pages = [];
  let next = 0;
  const worker = async () => {
    while (next < plan.length) {
      const i = next++; const item = plan[i];
      const ctx = await browser.newContext();
      const p = await ctx.newPage();
      pages[i] = { p, item, t: Date.now() };
      try {
        await p.goto(`${BASE}${listenPath}`);
        await p.waitForFunction(c => [...document.querySelectorAll('#channelSelect option')].some(o => o.value === c), item.channel, { timeout: 15000 });
        await p.selectOption('#channelSelect', item.channel);
        await p.click('#startBtn');
        await p.waitForFunction(c => document.getElementById('status').textContent.includes('Listening to ' + c), item.channel, { timeout: 30000 });
        pages[i].connectMs = Date.now() - pages[i].t;
      } catch (e) { pages[i].error = e.message.split('\n')[0]; }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return {
    snapshot: async (withStats) => Promise.all(pages.map(async ({ p, item, connectMs, error }) => {
      try {
        const s = await p.evaluate(async (w) => {
          const a = document.getElementById('audioPlayer');
          const tracks = a.srcObject ? a.srcObject.getAudioTracks() : [];
          const status = document.getElementById('status').textContent;
          const out = { status, currentTime: a.currentTime, paused: a.paused, tracks: tracks.map(t => t.readyState) };
          // listenConsumers is a top-level let in the listener page's classic script.
          if (w && typeof listenConsumers !== 'undefined' && listenConsumers[0]) {
            const st = await listenConsumers[0].consumer.getStats();
            st.forEach(x => { if (x.type === 'inbound-rtp') Object.assign(out, { packetsReceived: x.packetsReceived, packetsLost: x.packetsLost, jitter: x.jitter, concealedSamples: x.concealedSamples, totalSamplesReceived: x.totalSamplesReceived, audioLevel: x.audioLevel }); });
          }
          return out;
        }, withStats);
        const state = error ? 'failed' : (s.status.startsWith('Listening to') ? 'listening' : 'dropped');
        return { label: item.label, state, error, connectMs, ...s };
      } catch (e) { return { label: item.label, state: 'page-error', error: e.message }; }
    })),
    close: () => Promise.all(pages.map(x => x.p.context().close())),
  };
}

// ---------- main ----------
(async () => {
  const report = { base: BASE, layout: LAYOUT, mode: MODE, channels: CHANNELS, perChannel: PER_CHANNEL, durationSec: DURATION / 1000, startedAt: new Date().toISOString() };
  const serverSampler = SERVER_PID ? sampler('server', SERVER_PID, true) : null;
  const cookie = await login();
  const stats = studioStats(cookie);

  const pubServer = await chromium.launchServer({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${AUDIO}`] });
  const pubBrowser = await chromium.connect(pubServer.wsEndpoint());
  if (!SKIP_PUBLISH) await startPublishers(pubBrowser, cookie);

  const lisServer = await chromium.launchServer({ args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
  const lisBrowser = await chromium.connect(lisServer.wsEndpoint());
  const clientSampler = sampler('listener-browser', lisServer.process().pid);

  await sleep(5000);
  sampler.phase = 'ramp';
  const plan = [];
  for (let n = 0; n < PER_CHANNEL; n++) for (const ch of CHANNELS) plan.push({ channel: ch, label: `${ch}#${n}`, real: MODE === 'pages' || n < REAL_PER_CHANNEL });
  const rampStart = Date.now();
  const realPlan = plan.filter(x => x.real), rawPlan = plan.filter(x => !x.real);
  const parts = [];
  if (realPlan.length) parts.push(await runPages(lisBrowser, realPlan));
  if (rawPlan.length) parts.push(await runInpage(lisBrowser, rawPlan));
  const L = { snapshot: async w => (await Promise.all(parts.map(x => x.snapshot(w)))).flat(), close: () => Promise.all(parts.map(x => x.close())) };
  report.rampSec = +((Date.now() - rampStart) / 1000).toFixed(1);
  const first = await L.snapshot(true);
  const connected = first.filter(x => x.state === 'listening');
  log(`ramp done in ${report.rampSec}s: ${connected.length}/${plan.length} listening; failed: ${first.length - connected.length}`);
  first.filter(x => x.state !== 'listening').slice(0, 10).forEach(x => log('  not listening:', x.label, x.state, x.error || x.status || ''));

  sampler.phase = 'steady';
  const steadyStart = Date.now();
  let lastLog = 0;
  while (Date.now() - steadyStart < DURATION) {
    await sleep(5000);
    if (Date.now() - lastLog > 30000) {
      lastLog = Date.now();
      const s = serverSampler?.samples.at(-1); const h = stats.history.at(-1);
      log(`steady t=${Math.round((Date.now() - steadyStart) / 1000)}s server cpu=${s?.cpuPct?.toFixed(1)}% rss=${s?.rssMB}MB studio=${JSON.stringify(h?.stats)}`);
    }
  }
  const last = await L.snapshot(true);
  const steadySec = (Date.now() - steadyStart) / 1000;
  sampler.phase = 'teardown';

  // Per-listener progress between the first and last snapshot.
  const byLabel = new Map(first.map(x => [x.label, x]));
  const rows = last.map(x => {
    const a = byLabel.get(x.label) || {};
    return { label: x.label, real: plan.find(p => p.label === x.label)?.real || false, channel: x.label?.split('#')[0], firstState: a.state, state: x.state, error: x.error || a.error, connectMs: a.connectMs,
      ctAdvance: x.currentTime != null && a.currentTime != null ? +(x.currentTime - a.currentTime).toFixed(1) : null,
      packets: x.packetsReceived != null && a.packetsReceived != null ? x.packetsReceived - a.packetsReceived : null,
      packetsLost: x.packetsLost, concealedDelta: x.concealedSamples != null && a.concealedSamples != null ? x.concealedSamples - a.concealedSamples : null,
      samplesDelta: x.totalSamplesReceived != null && a.totalSamplesReceived != null ? x.totalSamplesReceived - a.totalSamplesReceived : null,
      tracks: x.tracks, events: x.events };
  });
  const okRows = rows.filter(r => r.firstState === 'listening');
  const advancing = okRows.filter(r => r.ctAdvance != null && r.ctAdvance >= steadySec * 0.9);
  const sample = CHANNELS.flatMap(ch => rows.filter(r => r.channel === ch).slice(0, SAMPLE));
  const realRows = rows.filter(r => r.real);
  report.realPages = { count: realRows.length, listening: realRows.filter(r => r.state === 'listening').length, ctAdvancing: realRows.filter(r => r.ctAdvance != null && r.ctAdvance >= steadySec * 0.9).length, connectMs: realRows.map(r => r.connectMs) };
  const connectTimes = okRows.map(r => r.connectMs).filter(Number.isFinite).sort((a, b) => a - b);
  const pct = q => connectTimes.length ? connectTimes[Math.min(connectTimes.length - 1, Math.floor(q * connectTimes.length))] : null;
  const studioSteady = stats.history.filter(h => h.phase === 'steady');
  const studioPerChannel = Object.fromEntries(CHANNELS.map(ch => {
    const v = studioSteady.map(h => h.stats?.[ch]?.subscribers).filter(x => x != null);
    return [ch, { min: v.length ? Math.min(...v) : null, max: v.length ? Math.max(...v) : null, last: v.at(-1) ?? null, publishers: studioSteady.at(-1)?.stats?.[ch]?.publishers ?? null }];
  }));

  Object.assign(report, {
    steadySec: +steadySec.toFixed(1),
    listeners: {
      planned: plan.length,
      connected: okRows.length,
      failedToConnect: rows.filter(r => r.firstState !== 'listening').length,
      droppedDuringSteady: okRows.filter(r => r.state !== 'listening').length,
      tracksLiveAtEnd: rows.filter(r => r.tracks?.length && r.tracks.every(t => t === 'live')).length,
      currentTimeAdvancing: advancing.length,
      connectMs: { p50: pct(0.5), p95: pct(0.95), max: connectTimes.at(-1) ?? null },
      totalPacketsLost: okRows.reduce((a, r) => a + (r.packetsLost || 0), 0),
      concealedPctOfSamples: (() => { const c = okRows.reduce((a, r) => a + (r.concealedDelta || 0), 0); const s = okRows.reduce((a, r) => a + (r.samplesDelta || 0), 0); return s ? +((c / s) * 100).toFixed(2) : null; })(),
    },
    studio: studioPerChannel,
    server: serverSampler ? { setup: summarize(serverSampler.samples, 'setup'), ramp: summarize(serverSampler.samples, 'ramp'), steady: summarize(serverSampler.samples, 'steady') } : null,
    listenerBrowser: { ramp: summarize(clientSampler.samples, 'ramp'), steady: summarize(clientSampler.samples, 'steady') },
    sample,
    problems: rows.filter(r => r.firstState !== 'listening' || r.state !== 'listening' || (r.ctAdvance != null && r.ctAdvance < steadySec * 0.9)).slice(0, 30),
  });

  await L.close().catch(() => {});
  await sleep(3000);
  const after = stats.history.at(-1);
  report.studioAfterListenersLeft = after?.stats;
  serverSampler?.stop(); clientSampler.stop();
  report.serverSamples = serverSampler?.samples; report.studioHistory = stats.history; report.listenerBrowserSamples = clientSampler.samples;
  stats.close();
  await lisBrowser.close(); await lisServer.close();
  await pubBrowser.close(); await pubServer.close();

  const brief = { ...report }; delete brief.serverSamples; delete brief.studioHistory; delete brief.listenerBrowserSamples; delete brief.sample; delete brief.problems;
  console.log(JSON.stringify(brief, null, 2));
  if (report.problems.length) console.log('problems (first 30):', JSON.stringify(report.problems));
  if (OUT) { fs.writeFileSync(OUT, JSON.stringify(report, null, 2)); log('wrote', OUT); }
  process.exit(0);
})().catch(e => { console.error('[load] FAILED', e); process.exit(1); });
