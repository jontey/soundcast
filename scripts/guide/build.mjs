#!/usr/bin/env node
// Builds the translation guide and listener card PDFs from docs/guide and a site file.
//   node scripts/guide/build.mjs [--site docs/guide/site.local.json] [--out docs/guide/out/soundcast-guide.pdf]
//                                [--sign-out docs/guide/out/scan-to-listen.pdf]
//                                [--sign-stack-out docs/guide/out/scan-to-listen-stack.pdf]
// Writes the guide (guide.html) and two listener cards: side by side (sign.html) and stacked (sign-stack.html).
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

// Icons sit on a 24-unit canvas centered at 0,0. Level H leaves room for the center badge.
const QR_ICONS = {
  wifi: `<g fill="none" stroke="#111" stroke-width="2.1" stroke-linecap="round">
    <path d="M-10.2 -3.2a14.4 14.4 0 0 1 20.4 0"/>
    <path d="M-6.8 0.2a9.6 9.6 0 0 1 13.6 0"/>
    <path d="M-3.4 3.4a4.8 4.8 0 0 1 6.8 0"/>
    <circle cx="0" cy="6.6" r="1.55" fill="#111" stroke="none"/>
  </g>`,
  headphones: `<g fill="#111" stroke="#111" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M-8 1.2v-2.2a8 8 0 0 1 16 0v2.2" fill="none"/>
    <rect x="-10.2" y="1" width="4.4" height="7.4" rx="1.5" stroke="none"/>
    <rect x="5.8" y="1" width="4.4" height="7.4" rx="1.5" stroke="none"/>
  </g>`
};

// Cover the center modules, then draw the icon inside the white badge.
const stampQr = (svg, icon) => {
  const box = svg.match(/viewBox="0 0 ([0-9.]+) ([0-9.]+)"/);
  if (!box) throw new Error('QR SVG has no viewBox');
  const size = Number(box[1]);
  const modules = size - 2;
  const badge = Math.max(7, Math.round(modules * 0.30));
  const origin = (size - badge) / 2;
  const scale = (badge * 0.62) / 24;
  const mark = `<g id="mark">
    <rect x="${origin}" y="${origin}" width="${badge}" height="${badge}" rx="${(badge * 0.18).toFixed(2)}" fill="#ffffff"/>
    <g transform="translate(${size / 2} ${size / 2}) scale(${scale.toFixed(4)})">${QR_ICONS[icon]}</g>
  </g>`;
  if (!svg.includes('</svg>')) throw new Error('QR SVG has no closing tag');
  const squared = svg.replace('preserveAspectRatio="none"', 'preserveAspectRatio="xMidYMid meet"');
  return squared.replace('</svg>', `${mark}
</svg>`);
};

// Listener card QR codes: join the guest Wi-Fi, then open the listener page.
const qr = (file, text, icon) => {
  const target = path.join(outDir, file);
  try {
    execFileSync('qrencode', ['-l', 'H', '-t', 'SVG', '-m', '1', '-o', target, text]);
  } catch (error) {
    throw new Error(`qrencode failed (${error.message}). Install it with: brew install qrencode`);
  }
  fs.writeFileSync(target, stampQr(fs.readFileSync(target, 'utf8'), icon));
  return `out/${file}`;
};
site.qr = {
  wifi: qr('qr-wifi.svg', `WIFI:S:${site.wifi.guest};T:nopass;;`, 'wifi'),
  page: qr('qr-page.svg', `http://${site.server.host}`, 'headphones')
};

const lookup = key => key.split('.').reduce((value, part) => value?.[part], site);
// Fill a template's {{placeholders}} from the site file, failing on any that has no value.
function fill(template) {
  const missing = new Set();
  const html = fs.readFileSync(path.join(GUIDE, template), 'utf8')
    .replace(/\{\{([a-zA-Z.]+)\}\}/g, (_, key) => {
      const value = lookup(key);
      if (typeof value !== 'string') { missing.add(key); return ''; }
      return value;
    })
    .replace('<head>', `<head>\n<base href="${pathToFileURL(GUIDE + '/').href}">`);
  if (missing.size) throw new Error(`${path.basename(sitePath)} has no value for (${template}): ${[...missing].join(', ')}`);
  const rendered = path.join(outDir, template);
  fs.writeFileSync(rendered, html);
  return rendered;
}

// Two PDFs: the guide, and the listener card printed on its own for entrances and seats.
const outputs = [
  { template: 'guide.html', pdf: outPdf },
  { template: 'sign.html', pdf: path.resolve(arg('--sign-out') || path.join(path.dirname(outPdf), 'scan-to-listen.pdf')) },
  { template: 'sign-stack.html', pdf: path.resolve(arg('--sign-stack-out') || path.join(path.dirname(outPdf), 'scan-to-listen-stack.pdf')) }
];
const browser = await chromium.launch();
const overflow = [];
for (const { template, pdf } of outputs) {
  const page = await browser.newPage();
  await page.goto(pathToFileURL(fill(template)).href, { waitUntil: 'networkidle' });
  // Each page is a fixed A4 box; content that runs into the footer would be cut off in print.
  const spills = await page.evaluate(() => [...document.querySelectorAll('.page')].map((pg, i) => {
    const foot = pg.querySelector('.foot');
    const limit = foot ? foot.getBoundingClientRect().top : pg.getBoundingClientRect().bottom;
    const bottom = Math.max(...[...pg.children].filter(c => c !== foot).map(c => c.getBoundingClientRect().bottom));
    return { page: i + 1, spill: Math.round(bottom - limit) };
  }).filter(r => r.spill > 0));
  overflow.push(...spills.map(r => `${template} page ${r.page} (${r.spill}px)`));
  fs.mkdirSync(path.dirname(pdf), { recursive: true });
  await page.pdf({ path: pdf, format: 'A4', printBackground: true, preferCSSPageSize: true });
  await page.close();
  console.log(`Built ${path.relative(ROOT, pdf)} from ${path.relative(ROOT, sitePath)}`);
}
await browser.close();

if (overflow.length) {
  console.error(`Content runs past the page or into the footer on: ${overflow.join(', ')}`);
  process.exit(1);
}
