#!/usr/bin/env node
// Retakes the guide's screenshots into docs/guide/images from a throwaway server.
//   node scripts/guide/shoot.mjs
// Starts this checkout with the stub ASR sidecar (as `npm test` does), sets up the channels
// main, EN/ZH and BM, and drives an interpreter, the owner and two phones through Chromium with
// a fake microphone. Needs ffmpeg for the fake microphone's tone.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { makeProfile, audioFile } from '../../tests/lib/config.mjs';
import { SoundcastServer } from '../../tests/lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.join(ROOT, 'docs/guide/images');
const PIN = '482913';
const OWNER_PASSWORD = 'ownerpass'; // what SoundcastServer sets as ADMIN_PASSWORD
const SAMPLE = 'Good morning, everyone, and welcome.\nPlease stand as we begin with the first song.';
fs.mkdirSync(OUT, { recursive: true });

const profile = await makeProfile('new', 'guide-shots', { asrMode: 'stub' });
const server = new SoundcastServer(profile);
await server.start();
const BASE = server.base;

const browser = await chromium.launch({
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${audioFile('stub')}`, '--autoplay-policy=no-user-gesture-required']
});
const desk = (width = 1280) => browser.newContext({ viewport: { width, height: 760 }, deviceScaleFactor: 2, permissions: ['microphone'] });
const phone = () => browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
const wait = ms => new Promise(r => setTimeout(r, ms));

// Numbered red callouts, matching the guide's text.
async function annotate(page, items) {
  await page.evaluate(items => {
    document.querySelectorAll('.__ann').forEach(n => n.remove());
    for (const [selector, label, side = 'right'] of items) {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`No element for callout ${label}: ${selector}`);
      const r = el.getBoundingClientRect();
      const box = document.createElement('div');
      box.className = '__ann';
      Object.assign(box.style, { position: 'absolute', left: `${r.left + scrollX - 4}px`, top: `${r.top + scrollY - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 8}px`, border: '3px solid #d63a1f', borderRadius: '8px', zIndex: 99999, pointerEvents: 'none', boxSizing: 'border-box' });
      const badge = document.createElement('div');
      badge.className = '__ann';
      badge.textContent = label;
      const x = side === 'left' ? r.left + scrollX - 16 : r.right + scrollX - 12;
      // Near the top edge the badge would be cut off, so it sits below the box instead.
      const y = r.top + scrollY < 20 ? r.bottom + scrollY - 10 : r.top + scrollY - 18;
      Object.assign(badge.style, { position: 'absolute', left: `${x}px`, top: `${y}px`, width: '28px', height: '28px', borderRadius: '50%', background: '#d63a1f', color: 'white', font: '700 16px/28px system-ui, sans-serif', textAlign: 'center', zIndex: 100000, pointerEvents: 'none', boxShadow: '0 0 0 2px white' });
      document.body.append(box, badge);
    }
  }, items);
}
const clear = page => page.evaluate(() => document.querySelectorAll('.__ann').forEach(n => n.remove()));
async function shot(page, name, opts = {}) {
  await wait(300);
  await page.screenshot({ path: path.join(OUT, `${name}.png`), ...opts });
  console.log('shot', name);
}
// The fake capture device is called "Fake Default Audio Input"; show a plausible name.
const plausibleMic = page => page.evaluate(() => { document.getElementById('micDeviceLabel').textContent = 'USB headset'; });

try {
  const setup = await desk();
  const login = await setup.request.post(`${BASE}/api/auth/login`, { data: { role: 'admin', password: OWNER_PASSWORD } });
  if (!login.ok()) throw new Error(`Owner sign-in failed: ${login.status()}`);
  for (const [route, data] of [['/api/languages', { languages: ['main', 'EN/ZH', 'BM'] }], ['/api/access', { pin: PIN }]]) {
    const res = await setup.request.put(`${BASE}${route}`, { data });
    if (!res.ok()) throw new Error(`${route}: ${res.status()} ${await res.text()}`);
  }

  // Guide A: the listener page on a phone.
  const listenA = await (await phone()).newPage();
  await listenA.goto(`${BASE}/?channel=${encodeURIComponent('EN/ZH')}`);
  await listenA.waitForSelector('#channelSelect', { state: 'visible' });
  await annotate(listenA, [['#channelSelect', 1], ['#startBtn', 2]]);
  await shot(listenA, 'listener');
  await clear(listenA);

  // Guide B: sign-in, ready, live, muted.
  const pub = await (await desk()).newPage();
  pub.on('dialog', d => d.accept());
  await pub.goto(`${BASE}/studio`);
  await pub.waitForSelector('#loginRole');
  await annotate(pub, [['#loginRole', 1], ['#loginPin', 2], ['#loginBtn', 3]]);
  await shot(pub, 'signin', { clip: { x: 300, y: 75, width: 680, height: 440 } });
  await clear(pub);

  await pub.fill('#loginPin', PIN);
  await pub.click('#loginBtn');
  await pub.waitForSelector('#studioView:not(.hidden)');
  await pub.fill('#broadcastName', 'Mei Ling');
  await pub.selectOption('#broadcastChannel', 'EN/ZH');
  await wait(1500);
  await plausibleMic(pub);
  await annotate(pub, [['#broadcastName', 1], ['#broadcastChannel', 2], ['.mic-line', 3], ['#startBroadcastBtn', 4], ['#cue', 5], ['#chatToggle', 6]]);
  await shot(pub, 'pub-ready', { clip: { x: 0, y: 0, width: 1280, height: 620 } });
  await clear(pub);

  await pub.click('#startBroadcastBtn');
  await pub.waitForSelector('#livePair:not(.hidden)', { timeout: 20000 });
  await listenA.click('#startBtn');
  await wait(4000);
  await plausibleMic(pub);
  await annotate(pub, [['#listenerLine', 1], ['#muteBroadcastBtn', 2], ['#stopBroadcastBtn', 3]]);
  await shot(pub, 'pub-live', { clip: { x: 340, y: 75, width: 600, height: 410 } });
  await clear(pub);

  await pub.click('#muteBroadcastBtn');
  await annotate(pub, [['#unmuteBroadcastBtn', 1]]);
  await shot(pub, 'pub-muted', { clip: { x: 340, y: 75, width: 600, height: 410 } });
  await clear(pub);
  await pub.click('#unmuteBroadcastBtn');

  // A second phone waits on BM, where nobody speaks: the owner's board shows it amber.
  const listenB = await (await phone()).newPage();
  await listenB.goto(`${BASE}/?channel=BM`);
  await listenB.waitForSelector('#startBtn', { state: 'visible' });
  await listenB.click('#startBtn');

  // Guide C: the owner's board, recording, the stop confirmation, the Room panel.
  const own = await (await desk(1440)).newPage();
  own.on('dialog', d => d.accept());
  await own.goto(`${BASE}/studio`);
  await own.selectOption('#loginRole', 'admin');
  await own.fill('#loginPassword', OWNER_PASSWORD);
  await own.click('#loginBtn');
  await own.waitForSelector('.channel.live-row');
  await own.waitForSelector('.channel.gap', { timeout: 10000 });
  await annotate(own, [['#lamp', 1], ['#recordBtn', 2], ['#speakBtn', 3], ['#roomBtn', 4], ['#board', 5, 'left']]);
  await shot(own, 'owner-board', { clip: { x: 0, y: 0, width: 1440, height: 420 } });
  await clear(own);

  await own.click('#recordBtn');
  await own.waitForSelector('#lamp.rec', { timeout: 120000 });
  await own.waitForFunction(() => !document.getElementById('recordBtn').disabled, null, { timeout: 120000 });
  await own.fill('#eventName', '2026-12-07 Sunday service');
  await own.press('#eventName', 'Enter');
  await own.locator('.channel', { hasText: 'EN/ZH' }).click();
  // The stub transcriber writes placeholder text; show a realistic line instead.
  await own.waitForFunction(() => document.getElementById('transcriptEditor').value.length > 0, null, { timeout: 60000 });
  for (const p of [own, pub]) await p.evaluate(t => { document.getElementById('transcriptEditor').value = t; }, SAMPLE);
  await annotate(own, [['#lamp', 1], ['#eventName', 2], ['#recordBtn', 3], ['.channel.selected', 4, 'left'], ['#cue', 5], ['#transcriptCard', 6]]);
  await shot(own, 'owner-recording', { fullPage: true });
  await clear(own);

  await own.click('#recordBtn');
  await annotate(own, [['#recordBtn', 1]]);
  await shot(own, 'owner-stop-confirm', { clip: { x: 760, y: 0, width: 680, height: 90 } });
  await clear(own);
  await wait(3500); // let the confirmation lapse

  await own.click('#roomBtn');
  await own.waitForSelector('#roomPanel:not(.hidden)');
  // Hide the PIN, and unstick the header so it does not cover the panel in a full-page shot.
  await own.evaluate(() => { document.getElementById('teamPin').type = 'password'; document.querySelector('header').style.position = 'static'; });
  await annotate(own, [['#teamPin', 1], ['#savePinBtn', 2], ['#languages', 3], ['#saveLanguagesBtn', 4], ['#listenerLinkList', 5], ['#transcriptSession', 6]]);
  const room = await own.locator('#roomPanel').boundingBox();
  const scrollY = await own.evaluate(() => scrollY);
  await shot(own, 'owner-room', { fullPage: true, clip: { x: room.x - 30, y: room.y + scrollY - 30, width: room.width + 60, height: room.height + 50 } });
  await own.evaluate(() => { document.querySelector('header').style.position = ''; });
  await clear(own);
  await own.click('#roomBtn');

  // Guide B: Messages, with one message to everyone each way and one to the owner only.
  await own.click('#chatToggle');
  await own.fill('#chatText', 'BM is empty. Who can take it?');
  await own.click('#sendChatBtn');
  await pub.click('#chatToggle');
  await wait(500);
  await pub.fill('#chatText', 'I will switch to BM after this song.');
  await pub.click('#sendChatBtn');
  await wait(500);
  await pub.selectOption('#chatTarget', 'admin');
  await pub.fill('#chatText', 'Mic battery is low');
  await pub.click('#sendChatBtn');
  await wait(800);
  await pub.selectOption('#chatTarget', 'everyone');
  await pub.evaluate(t => { document.getElementById('transcriptEditor').value = t; }, SAMPLE);
  await annotate(pub, [['#chatToggle', 1], ['#chatTarget', 2, 'left'], ['#chatText', 3, 'left']]);
  await shot(pub, 'chat');
  await clear(pub);

  await own.click('#chatClose');
  await own.click('#recordBtn');
  await own.click('#recordBtn');
  await own.waitForSelector('#lamp:not(.rec)', { timeout: 60000 });
} finally {
  await browser.close();
  await server.stop();
}
console.log(`Screenshots in ${path.relative(ROOT, OUT)}`);
