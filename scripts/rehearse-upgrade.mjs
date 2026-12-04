#!/usr/bin/env node
// Upgrade rehearsal: room-era Soundcast install -> single-room build, and back.
//
//   node scripts/rehearse-upgrade.mjs --db <live soundcast.db> --recordings <live recordings dir> \
//        --work <work dir> --old-build <checkout of the room-era build> [--new-build <this repo>]
//
// The live files are only read. Each run writes a fresh <work>/run-<timestamp>/ with:
//   backup/     online backup of the db, a copy of recordings, MANIFEST.sha256
//   upgrade/    a copy booted with the new build (the upgrade runs on its first start)
//   rollback/   the backup restored and booted with the old build
// Ports come from PORT, HTTPS_PORT, RTC_MIN_PORT, RTC_MAX_PORT, RECORDING_RTP_PORT_MIN,
// RECORDING_RTP_PORT_MAX and TRANSCRIPTION_SIDECAR_PORT_START (defaults below). Exits 1 on any mismatch.

import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------- arguments ----------
const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const usage = 'usage: node scripts/rehearse-upgrade.mjs --db <soundcast.db> --recordings <dir> --work <dir> --old-build <dir> [--new-build <dir>]';
for (const required of ['db', 'recordings', 'work', 'old-build']) {
  if (!args[required]) { console.error(usage); process.exit(2); }
}
const LIVE_DB = path.resolve(args.db);
const LIVE_REC = path.resolve(args.recordings);
const NEW_BUILD = path.resolve(args['new-build'] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const OLD_BUILD = path.resolve(args['old-build']);
const RUN = path.join(path.resolve(args.work), `run-${new Date().toISOString().replace(/[:.]/g, '-')}`);
const PORTS = {
  PORT: process.env.PORT || '3900',
  HTTPS_PORT: process.env.HTTPS_PORT || '3901',
  RTC_MIN_PORT: process.env.RTC_MIN_PORT || '40100',
  RTC_MAX_PORT: process.env.RTC_MAX_PORT || '40199',
  RECORDING_RTP_PORT_MIN: process.env.RECORDING_RTP_PORT_MIN || '50100',
  RECORDING_RTP_PORT_MAX: process.env.RECORDING_RTP_PORT_MAX || '50199',
  TRANSCRIPTION_SIDECAR_PORT_START: process.env.TRANSCRIPTION_SIDECAR_PORT_START || '9100'
};
const BASE = `http://127.0.0.1:${PORTS.PORT}`;
const ADMIN_PASSWORD = randomBytes(12).toString('hex'); // the rehearsal servers only ever see copies

for (const [label, p] of [['--db', LIVE_DB], ['--recordings', LIVE_REC], ['--old-build', path.join(OLD_BUILD, 'src/server.js')], ['--new-build', path.join(NEW_BUILD, 'src/server.js')]]) {
  if (!fs.existsSync(p)) { console.error(`${label}: ${p} does not exist`); process.exit(2); }
}

// ---------- result bookkeeping ----------
const checks = []; // { section, name, ok, detail }
const notes = [];
function check(section, name, ok, detail = '') {
  checks.push({ section, name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  return ok;
}
const log = msg => console.log(msg);
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

// ---------- files ----------
function sha256File(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return hash.digest('hex');
}
function manifest(dir) {
  const out = new Map();
  const walk = rel => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(r);
      else if (entry.isFile()) out.set(r, sha256File(path.join(dir, r)));
    }
  };
  if (fs.existsSync(dir)) walk('');
  return out;
}
function manifestDigest(m) {
  const hash = createHash('sha256');
  for (const key of [...m.keys()].sort()) hash.update(`${m.get(key)}  ${key}\n`);
  return hash.digest('hex').slice(0, 16);
}
function diffManifests(a, b) {
  const missing = [...a.keys()].filter(k => !b.has(k));
  const added = [...b.keys()].filter(k => !a.has(k));
  const changed = [...a.keys()].filter(k => b.has(k) && a.get(k) !== b.get(k));
  return { missing, added, changed, same: !missing.length && !added.length && !changed.length };
}
const sample = list => list.slice(0, 3).join(', ') + (list.length > 3 ? ` (+${list.length - 3} more)` : '');

// ---------- sqlite ----------
const openRo = file => { const db = new Database(file, { readonly: true, fileMustExist: true }); db.defaultSafeIntegers(true); return db; };
const tables = db => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
function columns(db, table) {
  try { return db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name); } catch { return []; } // vec0 without its module
}
const hasTable = (db, table) => tables(db).includes(table);
function rowCount(db, table) {
  try { return Number(db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n); } catch (e) { return /no such module/.test(e.message) ? 'n/a' : `error: ${e.message.split('\n')[0]}`; }
}
// Typed, order-stable serialisation so the checksum notices type changes (1 vs '1') and NULLs.
const cell = v => v === null ? 'N' : typeof v === 'bigint' ? `i${v}` : typeof v === 'number' ? `r${v}` : Buffer.isBuffer(v) ? `b${v.toString('hex')}` : `t${JSON.stringify(v)}`;
function readRows(db, table, cols, where = '', params = []) {
  const key = cols.includes('id') ? '"id"' : 'rowid'; // rowid for tables without an id (room_languages, settings)
  const rows = db.prepare(`SELECT ${key} AS __key, ${cols.map(c => `"${c}"`).join(', ')} FROM "${table}" ${where} ORDER BY ${key}`).all(...params);
  return new Map(rows.map(r => [String(r.__key), r]));
}
function digestRows(rows, cols) {
  const hash = createHash('sha256');
  for (const row of rows.values()) hash.update(cols.map(c => cell(row[c])).join('|') + '\n');
  return hash.digest('hex').slice(0, 12);
}

async function onlineBackup(src, dest) {
  // One read snapshot through SQLite's backup API: first step sizes the copy, second copies every page
  // under one shared lock, so a busy writer cannot keep restarting it. busy_timeout waits out write locks.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const db = new Database(src, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 10000');
    try {
      fs.rmSync(dest, { force: true });
      const progress = await db.backup(dest, { progress: () => 0x7fffffff });
      return { attempt, pages: progress.totalPages };
    } catch (error) {
      if (attempt === 3) throw error;
      log(`  backup attempt ${attempt} failed (${error.message}); retrying`);
    } finally {
      db.close();
    }
  }
}

// ---------- servers ----------
function portFree(port) {
  return new Promise(resolve => {
    const socket = net.connect({ port: Number(port), host: '127.0.0.1' });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(true));
  });
}
let running = null; // killed if the rehearsal aborts
async function boot(build, dbPath, recDir, logFile) {
  for (const key of ['PORT', 'HTTPS_PORT']) {
    if (!(await portFree(PORTS[key]))) throw new Error(`port ${PORTS[key]} (${key}) is already in use; set ${key} to a free port`);
  }
  const out = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: build,
    detached: true, // own process group, so stop() also reaches mediasoup workers and any sidecar
    stdio: ['ignore', out, out],
    env: {
      ...process.env, ...PORTS,
      DB_PATH: dbPath, RECORDING_DIR: recDir, ADMIN_PASSWORD,
      TLS_KEY_PATH: '/nonexistent', TLS_CERT_PATH: '/nonexistent',
      TRANSCRIPTION_SIDECAR_LOG_PREFIX: path.join(path.dirname(logFile), 'sidecar')
    }
  });
  let exited = null;
  child.on('exit', code => { exited = code ?? 'signal'; });
  running = child;
  const started = Date.now();
  while (Date.now() - started < 90000) {
    if (exited !== null) throw new Error(`server exited (${exited}) before it was ready; see ${logFile}:\n${tail(logFile)}`);
    try {
      const res = await fetch(`${BASE}/api/config`, { signal: AbortSignal.timeout(1000) });
      if (res.status < 500) return { child, ms: Date.now() - started, isExited: () => exited !== null };
    } catch { /* not listening yet */ }
    await new Promise(r => setTimeout(r, 300));
  }
  stopGroup(child, 'SIGKILL');
  throw new Error(`server not ready after 90s; see ${logFile}`);
}
const tail = file => fs.readFileSync(file, 'utf8').trim().split('\n').slice(-15).join('\n');
function stopGroup(child, signal) { try { process.kill(-child.pid, signal); } catch { /* already gone */ } }
async function stop(server) {
  stopGroup(server.child, 'SIGTERM');
  const started = Date.now();
  while (!server.isExited() && Date.now() - started < 20000) await new Promise(r => setTimeout(r, 200));
  const graceful = server.isExited();
  stopGroup(server.child, 'SIGKILL'); // stragglers in the group (workers, sidecars)
  for (let i = 0; i < 25 && !(await portFree(PORTS.PORT)); i++) await new Promise(r => setTimeout(r, 200));
  running = null;
  return graceful;
}
async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'admin', password: ADMIN_PASSWORD })
  });
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  if (res.status !== 200 || !cookie) throw new Error(`owner sign-in failed: HTTP ${res.status}`);
  return cookie;
}
async function getJson(cookie, url) {
  const res = await fetch(`${BASE}${url}`, { headers: { cookie } });
  let body = null;
  try { body = await res.json(); } catch { /* not json */ }
  return { status: res.status, body };
}

// ---------- expected state after the upgrade ----------
// Mirrors the documented rules, written independently of src/db/database.js.
const REBUILT = ['publishers', 'recordings', 'transcription_sessions_v2', 'transcription_streams_v2', 'transcript_segments_v2', 'transcript_docs_v2'];
const EXPECTED_DROPPED_COLUMNS = {
  publishers: ['room_id', 'join_token', 'join_token_hash', 'transcription_language'],
  recordings: ['room_id', 'event_id'],
  transcription_sessions_v2: ['room_id'], transcription_streams_v2: ['room_id'],
  transcript_segments_v2: ['room_id'], transcript_docs_v2: ['room_id']
};
const RECOVERY_COLUMNS = ['status', 'stopped_at', 'error_message'];

function keptRoom(before) {
  if (!hasTable(before, 'rooms')) return null;
  const rooms = before.prepare('SELECT * FROM rooms').all();
  return rooms.find(r => r.slug === 'main') || rooms.sort((a, b) => Number(a.id - b.id))[0] || null;
}
function expectedEventNames(before) {
  const recCols = columns(before, 'recordings');
  const events = hasTable(before, 'events') ? new Map(before.prepare('SELECT id, name FROM events').all().map(e => [String(e.id), e.name])) : new Map();
  const sessions = new Map();
  if (hasTable(before, 'transcription_sessions_v2')) {
    for (const s of before.prepare('SELECT recording_id, event_name FROM transcription_sessions_v2 ORDER BY id').all()) {
      const key = String(s.recording_id);
      if (!sessions.has(key) && s.event_name !== null) sessions.set(key, s.event_name);
    }
  }
  const out = new Map();
  for (const r of before.prepare('SELECT * FROM recordings').all()) {
    const id = String(r.id);
    if (recCols.includes('event_name') && r.event_name !== null) out.set(id, { name: r.event_name, source: 'recordings.event_name' });
    else if (r.event_id !== undefined && r.event_id !== null && events.has(String(r.event_id))) out.set(id, { name: events.get(String(r.event_id)), source: 'events (event_id)' });
    else if (sessions.has(id)) out.set(id, { name: sessions.get(id), source: 'first transcription session' });
    else out.set(id, { name: `Recording ${r.folder_name}`, source: 'fallback "Recording <folder>"' });
  }
  return out;
}

// The language list a listener sees: saved languages, else the publishers' channels, else English.
function expectedLanguages(before, room) {
  if (!room) return null;
  if (hasTable(before, 'room_languages')) {
    const saved = before.prepare('SELECT name FROM room_languages WHERE room_id = ? ORDER BY position').all(room.id).map(r => r.name);
    if (saved.length) return saved;
  }
  const used = before.prepare('SELECT DISTINCT channel_name AS name FROM publishers WHERE room_id = ? ORDER BY channel_name').all(room.id).map(r => r.name);
  return used.length ? used : ['English'];
}

// Compare one table: same ids, same values, except rows the boot-time recovery legitimately closed
// (an in-progress recording / transcription found without its lock file is marked stopped/error).
function compareRows(beforeRows, afterRows, cols) {
  const result = { same: 0, recovered: [], changed: [], missing: [], extra: [] };
  for (const [id, b] of beforeRows) {
    const a = afterRows.get(id);
    if (!a) { result.missing.push(id); continue; }
    const differing = cols.filter(c => cell(a[c]) !== cell(b[c]));
    if (!differing.length) result.same++;
    else if (differing.every(c => RECOVERY_COLUMNS.includes(c)) && ['recording', 'active'].includes(b.status) && ['error', 'stopped'].includes(a.status)) {
      result.recovered.push(`${id}:${b.status}->${a.status}`);
    } else result.changed.push(`${id}[${differing.join(',')}]`);
  }
  for (const id of afterRows.keys()) if (!beforeRows.has(id)) result.extra.push(id);
  return result;
}

const tableResults = []; // rows of the comparison table

function compareUpgrade(before, after) {
  const room = keptRoom(before);
  const upgraded = Boolean(room) || hasTable(before, 'rooms');
  log(`\n[3/5] Compare before (backup) and after (upgraded copy)`);
  log(`  kept room: ${room ? `#${room.id} "${room.name}" (${room.slug})` : 'none (database has no rooms; expect no change)'}`);

  const afterTables = tables(after);
  const carried = upgraded ? [...REBUILT, 'recording_tracks'] : tables(before);
  for (const table of carried) {
    if (!hasTable(before, table)) continue;
    if (!afterTables.includes(table)) { tableResults.push({ table, before: rowCount(before, table), expected: '?', after: 'missing', verdict: 'MISSING TABLE', ok: false }); continue; }
    const bCols = columns(before, table);
    const aCols = columns(after, table);
    const dropped = bCols.filter(c => !aCols.includes(c));
    const added = aCols.filter(c => !bCols.includes(c));
    const expectedDropped = upgraded ? (EXPECTED_DROPPED_COLUMNS[table] || []) : [];
    const unexpectedDrop = dropped.filter(c => !expectedDropped.includes(c));
    // Upgraded sessions take their recording's event name (checked separately below).
    const shared = aCols.filter(c => bCols.includes(c) && !(upgraded && table === 'transcription_sessions_v2' && c === 'event_name'));

    let where = '';
    let params = [];
    if (table === 'publishers' && room && bCols.includes('room_id')) { where = 'WHERE room_id = ?'; params = [room.id]; }
    const bRows = readRows(before, table, shared, where, params);
    const aRows = readRows(after, table, shared);
    const cmp = compareRows(bRows, aRows, shared);
    const allBefore = rowCount(before, table);
    const okRows = !cmp.changed.length && !cmp.missing.length && !cmp.extra.length;
    const ok = okRows && !unexpectedDrop.length;
    let verdict = okRows ? (cmp.recovered.length ? `identical except ${cmp.recovered.length} closed by boot recovery` : 'identical') : 'MISMATCH';
    if (unexpectedDrop.length) verdict += `; UNEXPECTED dropped columns ${unexpectedDrop.join(',')}`;
    const details = [];
    if (cmp.changed.length) details.push(`changed ${sample(cmp.changed)}`);
    if (cmp.missing.length) details.push(`missing ids ${sample(cmp.missing)}`);
    if (cmp.extra.length) details.push(`extra ids ${sample(cmp.extra)}`);
    if (cmp.recovered.length) details.push(`recovered ${sample(cmp.recovered)}`);
    if (dropped.length) details.push(`dropped cols ${dropped.join(',')}`);
    if (added.length) details.push(`new cols ${added.join(',')}`);
    tableResults.push({
      table: table + (where ? ` (room #${room.id})` : ''), before: allBefore, expected: bRows.size, after: aRows.size,
      sumBefore: digestRows(bRows, shared), sumAfter: digestRows(aRows, shared), verdict, ok, details
    });
  }

  if (upgraded && afterTables.includes('recordings')) {
    // event_name resolution
    const expected = expectedEventNames(before);
    const actual = new Map(after.prepare('SELECT id, event_name FROM recordings').all().map(r => [String(r.id), r.event_name]));
    const wrong = [...expected].filter(([id, e]) => actual.get(id) !== e.name).map(([id, e]) => `#${id} want "${e.name}" got "${actual.get(id)}"`);
    const bySource = {};
    for (const e of expected.values()) bySource[e.source] = (bySource[e.source] || 0) + 1;
    tableResults.push({
      table: 'recordings.event_name', before: '-', expected: expected.size, after: actual.size,
      verdict: wrong.length ? `MISMATCH ${wrong.length}` : 'all resolved as expected', ok: !wrong.length,
      details: [Object.entries(bySource).map(([s, n]) => `${n} from ${s}`).join('; '), ...(wrong.length ? [sample(wrong)] : [])]
    });
    const drift = Number(after.prepare('SELECT count(*) AS n FROM transcription_sessions_v2 s JOIN recordings r ON r.id = s.recording_id WHERE s.event_name IS NOT r.event_name').get().n);
    const sessionCount = Number(after.prepare('SELECT count(*) AS n FROM transcription_sessions_v2').get().n);
    tableResults.push({
      table: 'transcription_sessions_v2.event_name', before: '-', expected: sessionCount, after: sessionCount - drift,
      verdict: drift ? `MISMATCH ${drift} session(s) differ from their recording` : "all match their recording's event_name", ok: !drift
    });

    // settings and channels from the kept room
    const wantSettings = {};
    if (room?.room_pin_hash) wantSettings.team_pin_hash = room.room_pin_hash;
    if (room?.room_pin) wantSettings.team_pin = room.room_pin;
    const gotSettings = Object.fromEntries(after.prepare('SELECT key, value FROM settings').all().map(r => [r.key, r.value]));
    const settingsOk = Object.entries(wantSettings).every(([k, v]) => gotSettings[k] === v);
    tableResults.push({ table: 'settings (team PIN)', before: '-', expected: Object.keys(wantSettings).length, after: Object.keys(gotSettings).length, verdict: settingsOk ? 'PIN carried from kept room' : 'MISMATCH', ok: settingsOk, details: [Object.keys(wantSettings).length ? `keys ${Object.keys(wantSettings).join(',')}` : 'kept room has no PIN'] });

    const wantChannels = room && hasTable(before, 'room_languages') ? before.prepare('SELECT name, position FROM room_languages WHERE room_id = ? ORDER BY name').all(room.id) : [];
    const gotChannels = after.prepare('SELECT name, position FROM channels ORDER BY name').all();
    const chOk = JSON.stringify(wantChannels.map(r => [r.name, String(r.position)])) === JSON.stringify(gotChannels.map(r => [r.name, String(r.position)]));
    tableResults.push({ table: 'channels', before: '-', expected: wantChannels.length, after: gotChannels.length, verdict: chOk ? 'languages of kept room' : 'MISMATCH', ok: chOk, details: [gotChannels.map(c => c.name).join(', ') || '(none)'] });
  }

  // What is intentionally not carried over
  const notCarried = [];
  for (const table of tables(before)) {
    if (!afterTables.includes(table)) notCarried.push(`${table}: ${rowCount(before, table)} rows (table dropped)`);
  }
  if (room && hasTable(before, 'publishers')) {
    const others = before.prepare('SELECT p.name, p.channel_name, r.slug FROM publishers p LEFT JOIN rooms r ON r.id = p.room_id WHERE p.room_id <> ?').all(room.id);
    if (others.length) notCarried.push(`publishers of other rooms: ${others.length} (${sample(others.map(p => `${p.name}/${p.channel_name}@${p.slug}`))})`);
  }
  if (room && hasTable(before, 'room_languages')) {
    const others = before.prepare('SELECT count(*) AS n FROM room_languages WHERE room_id <> ?').get(room.id);
    if (Number(others.n)) notCarried.push(`languages of other rooms: ${others.n}`);
  }
  if (room) {
    const otherPins = before.prepare(`SELECT count(*) AS n FROM rooms WHERE id <> ? ${columns(before, 'rooms').includes('room_pin_hash') ? 'AND room_pin_hash IS NOT NULL' : 'AND 0'}`).get(room.id);
    if (Number(otherPins.n)) notCarried.push(`PINs of other rooms: ${otherPins.n}`);
  }
  if (hasTable(before, 'events')) {
    const names = new Set(after.prepare('SELECT event_name FROM recordings').all().map(r => r.event_name));
    const orphan = before.prepare('SELECT name FROM events').all().filter(e => !names.has(e.name));
    if (orphan.length) notCarried.push(`event names used by no recording (lost): ${orphan.length} (${sample(orphan.map(e => `"${e.name}"`))})`);
  }
  const leftover = afterTables.filter(t => !['settings', 'channels', 'recording_tracks', ...REBUILT].includes(t));
  if (leftover.length) notCarried.push(`tables left in place, unused by the new build: ${leftover.map(t => `${t} (${rowCount(after, t)})`).join(', ')}`);
  return notCarried;
}

function printTable(rows) {
  log(`\n  ${pad('table', 40)}${lpad('before', 8)}${lpad('expect', 8)}${lpad('after', 8)}  ${pad('sum before', 13)}${pad('sum after', 13)}verdict`);
  log(`  ${'-'.repeat(120)}`);
  for (const r of rows) {
    log(`  ${pad(r.table, 40)}${lpad(r.before, 8)}${lpad(r.expected, 8)}${lpad(r.after, 8)}  ${pad(r.sumBefore || '-', 13)}${pad(r.sumAfter || '-', 13)}${r.ok ? '' : 'FAIL '}${r.verdict}`);
    for (const d of r.details || []) if (d) log(`  ${' '.repeat(42)}- ${d}`);
  }
}

// ---------- main ----------
async function main() {
  fs.mkdirSync(RUN, { recursive: true });
  const B = path.join(RUN, 'backup');
  const U = path.join(RUN, 'upgrade');
  const R = path.join(RUN, 'rollback');
  for (const d of [B, U, R]) fs.mkdirSync(d);
  log(`Soundcast upgrade rehearsal\n  live db:     ${LIVE_DB}\n  recordings:  ${LIVE_REC}\n  new build:   ${NEW_BUILD}\n  old build:   ${OLD_BUILD}\n  run dir:     ${RUN}\n  ports:       ${PORTS.PORT}/${PORTS.HTTPS_PORT}, rtc ${PORTS.RTC_MIN_PORT}-${PORTS.RTC_MAX_PORT}`);

  // 1. Backup
  log('\n[1/5] Back up (online-safe)');
  const backupDb = path.join(B, 'soundcast.db');
  const bk = await onlineBackup(LIVE_DB, backupDb);
  const integrity = new Database(backupDb, { readonly: true }).pragma('integrity_check', { simple: true });
  check('backup', 'db backup via SQLite backup API', integrity === 'ok', `${bk.pages} pages, attempt ${bk.attempt}, integrity_check=${integrity}`);
  fs.cpSync(LIVE_REC, path.join(B, 'recordings'), { recursive: true, preserveTimestamps: true });
  const recManifest = manifest(path.join(B, 'recordings'));
  const dbSha = sha256File(backupDb);
  fs.writeFileSync(path.join(B, 'MANIFEST.sha256'),
    [`${dbSha}  soundcast.db`, ...[...recManifest.keys()].sort().map(k => `${recManifest.get(k)}  recordings/${k}`)].join('\n') + '\n');
  const liveNow = diffManifests(recManifest, manifest(LIVE_REC));
  check('backup', 'recordings copied', true, `${recManifest.size} files, manifest ${manifestDigest(recManifest)}`);
  if (!liveNow.same) notes.push(`live recordings changed while backing up (missing ${liveNow.missing.length}, added ${liveNow.added.length}, changed ${liveNow.changed.length}); the backup is a point-in-time copy`);
  const before = openRo(backupDb);
  const beforeCounts = Object.fromEntries(tables(before).map(t => [t, rowCount(before, t)]));

  // 2. Upgrade a copy
  log('\n[2/5] Upgrade a copy with the new build');
  const upDb = path.join(U, 'soundcast.db');
  fs.copyFileSync(backupDb, upDb);
  fs.cpSync(path.join(B, 'recordings'), path.join(U, 'recordings'), { recursive: true, preserveTimestamps: true });
  const up = await boot(NEW_BUILD, upDb, path.join(U, 'recordings'), path.join(U, 'server.log'));
  check('upgrade', 'new build booted and is serving', true, `ready in ${up.ms} ms`);
  const upLog = fs.readFileSync(path.join(U, 'server.log'), 'utf8');
  const upgradeRan = upLog.includes('Upgrade complete');
  if (hasTable(before, 'rooms')) check('upgrade', 'upgrade ran on first start', upgradeRan, upgradeRan ? 'log: "[Database] Upgrade complete"' : 'no "Upgrade complete" in log');
  const upCookie = await login();
  const apiRecs = await getJson(upCookie, '/api/recordings');
  const apiSessions = await getJson(upCookie, '/api/transcriptions/sessions?limit=1');
  const apiPubs = await getJson(upCookie, '/api/publishers');
  const apiLangs = await getJson(upCookie, '/api/languages');
  const upGraceful = await stop(up);
  check('upgrade', 'new build stopped', upGraceful, upGraceful ? 'exited on SIGTERM' : 'needed SIGKILL');

  const after = openRo(upDb);
  const notCarried = compareUpgrade(before, after);
  const afterRecCount = rowCount(after, 'recordings');
  const evByDb = new Map(after.prepare('SELECT id, event_name FROM recordings').all().map(r => [String(r.id), r.event_name]));
  const apiEventsOk = apiRecs.status === 200 && apiRecs.body.recordings.every(r => evByDb.get(String(r.id)) === r.eventName);
  tableResults.push({ table: 'API /api/recordings', before: '-', expected: afterRecCount, after: apiRecs.body?.recordings?.length ?? `HTTP ${apiRecs.status}`, verdict: apiEventsOk && apiRecs.body.recordings.length === afterRecCount ? 'served with event names' : 'MISMATCH', ok: apiEventsOk && apiRecs.body.recordings.length === afterRecCount });
  const sessCount = rowCount(after, 'transcription_sessions_v2');
  tableResults.push({ table: 'API /api/transcriptions/sessions total', before: '-', expected: sessCount, after: apiSessions.body?.pagination?.total ?? `HTTP ${apiSessions.status}`, verdict: apiSessions.body?.pagination?.total === sessCount ? 'served' : 'MISMATCH', ok: apiSessions.body?.pagination?.total === sessCount });
  const pubCount = rowCount(after, 'publishers');
  tableResults.push({ table: 'API /api/publishers', before: '-', expected: pubCount, after: apiPubs.body?.publishers?.length ?? `HTTP ${apiPubs.status}`, verdict: apiPubs.body?.publishers?.length === pubCount ? 'served' : 'MISMATCH', ok: apiPubs.body?.publishers?.length === pubCount });
  const wantLangs = expectedLanguages(before, keptRoom(before)) || JSON.parse(JSON.stringify(apiLangs.body?.languages ?? null));
  const langsOk = JSON.stringify(apiLangs.body?.languages) === JSON.stringify(wantLangs);
  tableResults.push({ table: 'API /api/languages', before: '-', expected: wantLangs?.length, after: apiLangs.body?.languages?.length ?? `HTTP ${apiLangs.status}`, verdict: langsOk ? 'same list the kept room offered' : 'MISMATCH', ok: langsOk, details: [`${(apiLangs.body?.languages || []).join(', ')}`] });

  const upRec = diffManifests(recManifest, manifest(path.join(U, 'recordings')));
  tableResults.push({ table: 'recordings folder (upgraded copy)', before: recManifest.size, expected: recManifest.size, after: recManifest.size - upRec.missing.length + upRec.added.length, verdict: upRec.same ? 'checksum manifest identical' : 'MISMATCH', ok: upRec.same, details: upRec.same ? [] : [`missing ${sample(upRec.missing)}`, `added ${sample(upRec.added)}`, `changed ${sample(upRec.changed)}`] });
  printTable(tableResults);
  for (const r of tableResults) checks.push({ section: 'compare', name: r.table, ok: r.ok, detail: r.verdict });
  if (notCarried.length) { log('\n  Not carried over:'); for (const n of notCarried) log(`    - ${n}`); }
  after.close();

  // 4. Way back
  log('\n[4/5] Roll back: restore the backup and boot the old build');
  const rbDb = path.join(R, 'soundcast.db');
  fs.copyFileSync(backupDb, rbDb);
  fs.cpSync(path.join(B, 'recordings'), path.join(R, 'recordings'), { recursive: true, preserveTimestamps: true });
  const restoredSha = sha256File(rbDb);
  check('rollback', 'restored db matches backup manifest', restoredSha === dbSha, `sha256 ${restoredSha.slice(0, 12)}`);
  const rb = await boot(OLD_BUILD, rbDb, path.join(R, 'recordings'), path.join(R, 'server.log'));
  check('rollback', 'old build booted and is serving', true, `ready in ${rb.ms} ms`);
  const rbCookie = await login();
  const rooms = await getJson(rbCookie, '/api/rooms');
  const dbRooms = hasTable(before, 'rooms') ? before.prepare('SELECT id, slug FROM rooms ORDER BY id').all() : [];
  const apiRooms = rooms.body?.rooms || [];
  check('rollback', 'GET /api/rooms', rooms.status === 200 && dbRooms.every(r => apiRooms.some(a => a.slug === r.slug)),
    `HTTP ${rooms.status}, ${apiRooms.length} rooms (${apiRooms.map(r => r.slug).join(', ')}); backup has ${dbRooms.length}`);
  for (const room of apiRooms) {
    const recs = await getJson(rbCookie, `/api/rooms/${encodeURIComponent(room.slug)}/recordings`);
    const want = Number(before.prepare('SELECT count(*) AS n FROM recordings WHERE room_id = ?').get(room.id)?.n ?? 0);
    check('rollback', `GET /api/rooms/${room.slug}/recordings`, recs.status === 200 && recs.body.recordings.length === want, `HTTP ${recs.status}, ${recs.body?.recordings?.length} recordings; backup has ${want}`);
    const sess = await getJson(rbCookie, `/api/rooms/${encodeURIComponent(room.slug)}/transcriptions/sessions?limit=1`);
    const wantS = hasTable(before, 'transcription_sessions_v2') ? Number(before.prepare('SELECT count(*) AS n FROM transcription_sessions_v2 WHERE room_id = ?').get(room.id).n) : 0;
    check('rollback', `GET /api/rooms/${room.slug}/transcriptions/sessions`, sess.status === 200 && sess.body.pagination.total === wantS, `HTTP ${sess.status}, total ${sess.body?.pagination?.total}; backup has ${wantS}`);
    if (room.slug === keptRoom(before)?.slug) {
      const langs = await getJson(rbCookie, `/api/rooms/${encodeURIComponent(room.slug)}/languages`);
      const same = JSON.stringify(langs.body?.languages) === JSON.stringify(apiLangs.body?.languages);
      check('rollback', `GET /api/rooms/${room.slug}/languages equals new /api/languages`, langs.status === 200 && same, `old [${(langs.body?.languages || []).join(', ')}] new [${(apiLangs.body?.languages || []).join(', ')}]`);
    }
    const pubs = await getJson(rbCookie, `/api/rooms/${encodeURIComponent(room.slug)}/publishers`);
    const wantP = Number(before.prepare('SELECT count(*) AS n FROM publishers WHERE room_id = ?').get(room.id).n);
    const gotP = pubs.body?.publishers?.length;
    check('rollback', `GET /api/rooms/${room.slug}/publishers`, pubs.status === 200 && gotP === wantP, `HTTP ${pubs.status}, ${gotP} publishers; backup has ${wantP}`);
  }
  const rbGraceful = await stop(rb);
  check('rollback', 'old build stopped', rbGraceful, rbGraceful ? 'exited on SIGTERM' : 'needed SIGKILL');

  const restored = openRo(rbDb);
  const rbRows = [];
  let rbChanged = 0;
  for (const table of tables(before)) {
    const cols = columns(before, table);
    if (!cols.length || table.startsWith('transcript_embeddings')) { // vec0 table and its shadow tables: counts only ('n/a' without the module)
      const n = rowCount(restored, table);
      rbRows.push({ table, before: beforeCounts[table], after: n, ok: n === beforeCounts[table], verdict: n === beforeCounts[table] ? 'same count' : 'COUNT DIFFERS' });
      continue;
    }
    const cmp = compareRows(readRows(before, table, cols), readRows(restored, table, cols), cols);
    const ok = !cmp.changed.length && !cmp.missing.length && !cmp.extra.length;
    if (cmp.recovered.length) rbChanged += cmp.recovered.length;
    rbRows.push({ table, before: beforeCounts[table], after: rowCount(restored, table), ok, verdict: ok ? (cmp.recovered.length ? `identical except ${cmp.recovered.length} closed by boot recovery` : 'identical') : `MISMATCH ${[...cmp.changed, ...cmp.missing.map(i => `-${i}`), ...cmp.extra.map(i => `+${i}`)].slice(0, 4).join(' ')}` });
  }
  const addedByOld = tables(restored).filter(t => !tables(before).includes(t)).map(t => `${t} (${rowCount(restored, t)})`);
  log(`\n  ${pad('table (restored + old build)', 40)}${lpad('backup', 8)}${lpad('after', 8)}  verdict`);
  for (const r of rbRows) log(`  ${pad(r.table, 40)}${lpad(r.before, 8)}${lpad(r.after, 8)}  ${r.ok ? '' : 'FAIL '}${r.verdict}`);
  if (addedByOld.length) log(`  tables the old build created on start: ${addedByOld.join(', ')}`);
  for (const r of rbRows) checks.push({ section: 'rollback', name: `rows ${r.table}`, ok: r.ok, detail: r.verdict });
  restored.close();
  const rbRec = diffManifests(recManifest, manifest(path.join(R, 'recordings')));
  check('rollback', 'recordings folder after old build', rbRec.same, rbRec.same ? 'checksum manifest identical' : `missing ${rbRec.missing.length}, added ${rbRec.added.length}, changed ${rbRec.changed.length}`);
  const backupStill = sha256File(backupDb) === dbSha && diffManifests(recManifest, manifest(path.join(B, 'recordings'))).same;
  check('rollback', 'backup untouched by the rehearsal', backupStill, 'db sha256 and recordings manifest re-verified');
  before.close();

  // 5. Summary
  const failed = checks.filter(c => !c.ok);
  const count = t => beforeCounts[t] ?? '-';
  const upRows = Object.fromEntries(tableResults.map(r => [r.table.replace(/ \(room #\d+\)$/, ''), r]));
  log('\n[5/5] Summary');
  log('='.repeat(78));
  log(`  run dir   ${RUN}`);
  log(`  backup    db ${bk.pages} pages sha256 ${dbSha.slice(0, 16)}; recordings ${recManifest.size} files manifest ${manifestDigest(recManifest)}`);
  log(`  source    rooms ${count('rooms')}, events ${count('events')}, recordings ${count('recordings')}, tracks ${count('recording_tracks')}, publishers ${count('publishers')}`);
  log(`            sessions ${count('transcription_sessions_v2')}, streams ${count('transcription_streams_v2')}, segments ${count('transcript_segments_v2')}, docs ${count('transcript_docs_v2')}`);
  const fmt = t => upRows[t] ? `${upRows[t].expected}->${upRows[t].after}${upRows[t].ok ? '' : ' FAIL'}` : '-';
  log(`  upgrade   recordings ${fmt('recordings')}, tracks ${fmt('recording_tracks')}, publishers ${fmt('publishers')}, sessions ${fmt('transcription_sessions_v2')}`);
  log(`            streams ${fmt('transcription_streams_v2')}, segments ${fmt('transcript_segments_v2')}, docs ${fmt('transcript_docs_v2')}, channels ${fmt('channels')}`);
  log(`            event names: ${upRows['recordings.event_name']?.details?.[0] || '-'}`);
  log(`            boot recovery closed: ${tableResults.flatMap(r => (r.details || []).filter(d => d.startsWith('recovered')).map(d => `${r.table.split(' ')[0]} ${d.slice(10)}`)).join('; ') || 'nothing'}`);
  log(`            recordings folder ${upRec.same ? 'unchanged' : 'CHANGED'}; API served ${apiRecs.body?.recordings?.length ?? '?'} recordings`);
  log(`  rollback  old build served ${apiRooms.length} room(s); per-table rows ${rbRows.every(r => r.ok) ? 'match backup' : 'DIFFER'}${rbChanged ? ` (${rbChanged} rows closed by recovery)` : ''}; recordings folder ${rbRec.same ? 'unchanged' : 'CHANGED'}`);
  if (notCarried.length) log(`  dropped   ${notCarried.length} categories (see "Not carried over" above)`);
  for (const n of notes) log(`  note      ${n}`);
  log(`  result    ${failed.length ? `FAIL (${failed.length} of ${checks.length} checks): ${failed.map(f => f.name).join('; ')}` : `PASS (${checks.length} checks)`}`);
  log('='.repeat(78));
  process.exitCode = failed.length ? 1 : 0;
}

main().catch(error => {
  if (running) stopGroup(running, 'SIGKILL');
  console.error(`\nREHEARSAL ABORTED: ${error.stack || error.message}`);
  process.exit(1);
});
