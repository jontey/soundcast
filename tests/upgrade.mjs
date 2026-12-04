// New build only: a room-era database upgrades on first start (src/db/database.js, upgradeFromRooms).
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { HttpClient } from './lib/client.mjs';
import { Recorder } from './lib/observe.mjs';
import { SoundcastServer, TESTS_DIR, NEW_BUILD_DIR } from './lib/server.mjs';

const ROOM_ERA_SCHEMA = path.join(TESTS_DIR, 'fixtures', 'room-era-schema.sql');
// The app's default DB_PATH is ./soundcast.db; a copy of it is upgraded when present (or SC_LIVE_DB).
export const LIVE_DB = process.env.SC_LIVE_DB || path.join(NEW_BUILD_DIR, 'soundcast.db');

/** Build a two-room database with the room-era schema (as the old build would have left it). */
export function buildRoomEraDb(dbPath) {
  const db = new Database(dbPath);
  for (const statement of fs.readFileSync(ROOM_ERA_SCHEMA, 'utf8').split(';')) {
    // The old build skipped the sqlite-vec table when the extension was missing, as it is here.
    if (!statement.trim() || /USING\s+vec0/i.test(statement)) continue;
    db.exec(statement);
  }
  const hash = pin => bcrypt.hashSync(pin, 4);
  db.exec('PRAGMA foreign_keys = ON');
  db.transaction(() => {
    const room = db.prepare('INSERT INTO rooms (id, name, slug, room_pin_hash, room_pin) VALUES (?, ?, ?, ?, ?)');
    room.run(1, 'Other', 'other', hash('111111'), '111111');
    room.run(2, 'Main', 'main', hash('246810'), '246810');
    const lang = db.prepare('INSERT INTO room_languages (room_id, name, position) VALUES (?, ?, ?)');
    lang.run(2, 'English', 0); lang.run(2, 'Mandarin', 1); lang.run(1, 'Tamil', 0);
    const pub = db.prepare('INSERT INTO publishers (id, room_id, name, channel_name, join_token, join_token_hash) VALUES (?, ?, ?, ?, ?, ?)');
    pub.run(1, 2, 'Ana', 'English', 'tok-a', 'hash-a'); pub.run(2, 2, 'Li', 'Mandarin', 'tok-l', 'hash-l'); pub.run(3, 1, 'Raj', 'Tamil', 'tok-r', 'hash-r');
    const event = db.prepare('INSERT INTO events (id, room_id, name) VALUES (?, ?, ?)');
    event.run(1, 2, 'Sunday service'); event.run(2, 1, 'Other room event');
    const recording = db.prepare('INSERT INTO recordings (id, room_id, event_id, folder_name, status, started_at, stopped_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    recording.run(1, 2, 1, 'main_20250105_090000', 'stopped', '2025-01-05 09:00:00', '2025-01-05 10:30:00');
    recording.run(2, 1, 2, 'other_20250106_090000', 'stopped', '2025-01-06 09:00:00', '2025-01-06 09:45:00');
    recording.run(3, 2, null, 'main_20250112_090000', 'stopped', '2025-01-12 09:00:00', '2025-01-12 10:00:00');
    recording.run(4, 2, null, 'main_20250119_090000', 'error', '2025-01-19 09:00:00', null);
    const track = db.prepare('INSERT INTO recording_tracks (recording_id, channel_name, producer_id, producer_name, file_path, status) VALUES (?, ?, ?, ?, ?, ?)');
    track.run(1, 'English', 'p-1', 'Ana', 'English/Ana_1.ogg', 'stopped'); track.run(1, 'Mandarin', 'p-2', 'Li', 'Mandarin/Li_1.ogg', 'stopped'); track.run(2, 'Tamil', 'p-3', 'Raj', 'Tamil/Raj_1.ogg', 'stopped');
    const session = db.prepare('INSERT INTO transcription_sessions_v2 (id, room_id, recording_id, event_name, model_name, status) VALUES (?, ?, ?, ?, ?, ?)');
    session.run(1, 2, 1, 'Old session name', 'm', 'stopped'); session.run(2, 2, 3, 'Named by its session', 'm', 'stopped');
    db.prepare('INSERT INTO transcription_streams_v2 (id, session_id, room_id, channel_name, producer_id, publisher_id, producer_name, status) VALUES (1, 1, 2, ?, ?, 1, ?, ?)').run('English', 'p-1', 'Ana', 'stopped');
    db.prepare('INSERT INTO transcript_segments_v2 (session_id, stream_id, room_id, channel_name, producer_id, publisher_id, text_content) VALUES (1, 1, 2, ?, ?, 1, ?)').run('English', 'p-1', 'Good morning');
    db.prepare('INSERT INTO transcript_docs_v2 (session_id, room_id, channel_name, text_content, revision) VALUES (1, 2, ?, ?, 3)').run('English', 'Good morning everyone');
    db.prepare('INSERT INTO transcripts (room_id, channel_name, producer_id, text_content, timestamp_start, timestamp_end) VALUES (2, ?, ?, ?, 0, 1)').run('English', 'p-1', 'legacy');
  })();
  db.close();
}

const tables = db => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
const KEPT = ['recordings', 'recording_tracks', 'transcription_sessions_v2', 'transcription_streams_v2', 'transcript_segments_v2', 'transcript_docs_v2'];
const counts = db => Object.fromEntries(KEPT.map(t => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));

export async function roomEraUpgrade(profile) {
  const rec = new Recorder('new');
  rec.scenario = 'room-era-upgrade';
  const server = new SoundcastServer(profile);
  fs.mkdirSync(profile.workDir, { recursive: true });
  buildRoomEraDb(server.dbPath);
  try {
    await server.start();
    rec.expect('log.upgraded', /Upgrade complete/.test(server.log()), true);
    const db = new Database(server.dbPath, { readonly: true });
    try {
      const names = tables(db);
      rec.expect('roomTablesDropped', ['rooms', 'room_languages', 'events', 'transcripts', 'embedding_metadata'].filter(t => names.includes(t)), []);
      rec.expect('noLegacyCopiesLeft', names.filter(t => t.startsWith('legacy_')), []);
      rec.expect('noRoomIdColumns', KEPT.filter(t => db.prepare(`PRAGMA table_info(${t})`).all().some(c => c.name === 'room_id' || c.name === 'event_id')), []);
      rec.expect('counts', counts(db), { recordings: 4, recording_tracks: 3, transcription_sessions_v2: 2, transcription_streams_v2: 1, transcript_segments_v2: 1, transcript_docs_v2: 1 });
      rec.expect('foreignKeyCheck', db.prepare('PRAGMA foreign_key_check').all(), []);
      rec.expect('settings', db.prepare("SELECT key FROM settings ORDER BY key").all().map(r => r.key), ['team_pin', 'team_pin_hash']);
    } finally { db.close(); }

    const owner = new HttpClient(server.base);
    rec.expect('ownerLogin.status', (await owner.post('/api/auth/login', { role: 'admin', password: 'ownerpass' })).status, 200);
    rec.expect('access', (await owner.get('/api/access')).body, { pin: '246810', pinSet: true });
    const team = new HttpClient(server.base);
    rec.expect('teamLoginWithMainRoomPin.status', (await team.post('/api/auth/login', { role: 'team', pin: '246810' })).status, 200);
    rec.expect('otherRoomPinRefused.status', (await new HttpClient(server.base).post('/api/auth/login', { role: 'team', pin: '111111' })).status, 401);
    rec.expect('languages', (await team.get('/api/languages')).body, { languages: ['English', 'Mandarin'] });
    rec.expect('publishers', ((await team.get('/api/publishers')).body?.publishers || []).map(p => `${p.name}/${p.channel_name}`).sort(), ['Ana/English', 'Li/Mandarin']);
    rec.expect('recordings', ((await team.get('/api/recordings')).body?.recordings || []).map(r => `${r.id}:${r.eventName}:${r.status}`).sort(), [
      '1:Sunday service:stopped', '2:Other room event:stopped', '3:Named by its session:stopped', '4:Recording main_20250119_090000:error'
    ]);
    const sessions = (await team.get('/api/transcriptions/sessions')).body;
    rec.expect('sessions.total', sessions?.pagination?.total, 2);
    // Sessions take their recording's event name (session 1 was 'Old session name', its event 'Sunday service').
    rec.expect('sessions.eventNames', (sessions?.sessions || []).map(s => `${s.id}:${s.eventName}`).sort(), ['1:Sunday service', '2:Named by its session']);
    rec.expect('sessionDocs', ((await team.get('/api/transcriptions/sessions/1')).body?.docs || []).map(d => `${d.channelName}:${d.text}`), ['English:Good morning everyone']);
    rec.expect('saveLanguagesAfterUpgrade.status', (await owner.put('/api/languages', { languages: ['English', 'Mandarin', 'Malay'] })).status, 200);

    // A second start must not upgrade again or lose rows.
    await server.stop();
    await server.start();
    rec.expect('secondStart.noUpgrade', (server.log().match(/Upgrade complete/g) || []).length, 1);
    const again = new Database(server.dbPath, { readonly: true });
    try { rec.expect('secondStart.counts', counts(again).recordings, 4); } finally { again.close(); }
  } finally {
    await server.stop();
  }
  return rec;
}

/** Upgrade a copy of the live room-era database and check no recordings or transcripts are lost. */
export async function liveDbUpgrade(profile) {
  const rec = new Recorder('new');
  rec.scenario = 'live-db-upgrade';
  const server = new SoundcastServer(profile);
  fs.mkdirSync(profile.workDir, { recursive: true });
  // Copy first: the live database is never opened for writing.
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (fs.existsSync(LIVE_DB + suffix)) fs.copyFileSync(LIVE_DB + suffix, server.dbPath + suffix);
  }
  const before = (() => {
    const db = new Database(server.dbPath, { readonly: true });
    try {
      return { counts: counts(db), roomEra: tables(db).includes('rooms') };
    } finally { db.close(); }
  })();
  rec.obs('wasRoomEra', before.roomEra);
  try {
    await server.start();
    const db = new Database(server.dbPath, { readonly: true });
    try {
      rec.expect('countsPreserved', counts(db), before.counts);
      rec.expect('foreignKeyCheck', db.prepare('PRAGMA foreign_key_check').all().length, 0);
      rec.expect('everyRecordingNamed', db.prepare("SELECT COUNT(*) AS n FROM recordings WHERE event_name IS NULL OR event_name = ''").get().n, 0);
    } finally { db.close(); }
    const owner = new HttpClient(server.base);
    await owner.post('/api/auth/login', { role: 'admin', password: 'ownerpass' });
    rec.expect('apiRecordings', (await owner.get('/api/recordings')).body?.recordings?.length, before.counts.recordings);
    rec.expect('apiSessionsTotal', (await owner.get('/api/transcriptions/sessions')).body?.pagination?.total, before.counts.transcription_sessions_v2);
  } finally {
    await server.stop();
  }
  return rec;
}
