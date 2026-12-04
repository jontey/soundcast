#!/usr/bin/env node
// Builds the translation guide PDF from docs/guide/guide.html and a site file.
//   node scripts/guide/build.mjs [--site docs/guide/site.local.json] [--out docs/guide/out/soundcast-guide.pdf]
// The site file holds the venue's names, addresses and contacts. site.local.json is git-ignored;
// without it the build uses site.example.json. Needs `qrencode` for the listener card QR codes.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GUIDE = path.join(ROOT, 'docs/guide');
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };

const localSite = path.join(GUIDE, 'site.local.json');
const sitePath = path.resolve(arg('--site') || (fs.existsSync(localSite) ? localSite : path.join(GUIDE, 'site.example.json')));
const outPdf = path.resolve(arg('--out') || path.join(GUIDE, 'out/soundcast-guide.pdf'));
const outDir = path.join(GUIDE, 'out');
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(path.dirname(outPdf), { recursive: true });
if (sitePath.endsWith('site.example.json')) console.warn('Using site.example.json: copy it to site.local.json and fill in the venue.');

const site = JSON.parse(fs.readFileSync(sitePath, 'utf8'));

// Listener card QR codes: join the guest Wi-Fi, then open the listener page.
const qr = (file, text) => {
  try {
    execFileSync('qrencode', ['-t', 'SVG', '-m', '1', '-o', path.join(outDir, file), text]);
  } catch (error) {
    throw new Error(`qrencode failed (${error.message}). Install it with: brew install qrencode`);
  }
  return `out/${file}`;
};
site.qr = {
  wifi: qr('qr-wifi.svg', `WIFI:S:${site.wifi.guest};T:nopass;;`),
  page: qr('qr-page.svg', `http://${site.server.host}`)
};

const lookup = key => key.split('.').reduce((value, part) => value?.[part], site);
const missing = new Set();
const html = fs.readFileSync(path.join(GUIDE, 'guide.html'), 'utf8')
  .replace(/\{\{([a-zA-Z.]+)\}\}/g, (_, key) => {
    const value = lookup(key);
    if (typeof value !== 'string') { missing.add(key); return ''; }
    return value;
  })
  .replace('<head>', `<head>\n<base href="${pathToFileURL(GUIDE + '/').href}">`);
if (missing.size) throw new Error(`${path.basename(sitePath)} has no value for: ${[...missing].join(', ')}`);

const rendered = path.join(outDir, 'guide.html');
fs.writeFileSync(rendered, html);

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(pathToFileURL(rendered).href, { waitUntil: 'networkidle' });
// Each page is a fixed A4 box; content that runs into the footer would be cut off in print.
const overflow = await page.evaluate(() => [...document.querySelectorAll('.page')].map((pg, i) => {
  const foot = pg.querySelector('.foot');
  const limit = foot ? foot.getBoundingClientRect().top : pg.getBoundingClientRect().bottom;
  const bottom = Math.max(...[...pg.children].filter(c => c !== foot).map(c => c.getBoundingClientRect().bottom));
  return { page: i + 1, spill: Math.round(bottom - limit) };
}).filter(r => r.spill > 0));
await page.pdf({ path: outPdf, format: 'A4', printBackground: true, preferCSSPageSize: true });
await browser.close();

console.log(`Built ${path.relative(ROOT, outPdf)} from ${path.relative(ROOT, sitePath)}`);
if (overflow.length) {
  console.error(`Content runs into the footer on: ${overflow.map(r => `page ${r.page} (${r.spill}px)`).join(', ')}`);
  process.exit(1);
}
