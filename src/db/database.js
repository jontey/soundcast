import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { readFileSync, existsSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let db = null;

function readSchema() {
  // schema.sql sits next to this file, or next to the executable / in cwd when packaged.
  const candidates = [
    join(__dirname, 'schema.sql'),
    join(dirname(process.execPath), 'schema.sql'),
    join(process.cwd(), 'schema.sql')
  ];
  const schemaPath = candidates.find(existsSync) || candidates[0];
  return readFileSync(schemaPath, 'utf8');
}

function runSchema(database, schema) {
  for (const statement of schema.split(';')) {
    if (statement.trim()) database.exec(statement);
  }
}

const tableExists = (database, name) =>
  Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const columnsOf = (database, table) =>
  database.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name);

// Tables whose room_id / event_id columns were dropped when rooms and events were removed.
const REBUILT_TABLES = [
  'publishers',
  'recordings',
  'transcription_sessions_v2',
  'transcription_streams_v2',
  'transcript_segments_v2',
  'transcript_docs_v2'
];
const DROPPED_TABLES = ['rooms', 'room_languages', 'events', 'transcripts', 'embedding_metadata', 'tenants', 'sfus'];

/**
 * Upgrade a database from the multi-room layout. Each affected table is renamed aside,
 * recreated from schema.sql, and refilled from the columns both versions share.
 * The PIN, languages and publishers come from the "main" room (or the oldest room).
 */
function upgradeFromRooms(database, schema) {
  if (!tableExists(database, 'rooms')) return;
  console.log('[Database] Upgrading database from the multi-room layout');

  database.pragma('foreign_keys = OFF');
  // Keeps FK references in untouched tables (recording_tracks -> recordings) pointing at the final name.
  database.pragma('legacy_alter_table = ON');
  database.transaction(() => {
    const rebuilt = REBUILT_TABLES.filter(table => tableExists(database, table));
    for (const table of rebuilt) {
      const indexes = database.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table);
      for (const { name } of indexes) database.exec(`DROP INDEX ${name}`);
      database.exec(`ALTER TABLE ${table} RENAME TO legacy_${table}`);
    }

    runSchema(database, schema);

    const room = database.prepare("SELECT * FROM rooms ORDER BY (slug = 'main') DESC, id LIMIT 1").get();
    if (room) {
      const setSetting = database.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
      if (room.room_pin_hash) setSetting.run('team_pin_hash', room.room_pin_hash);
      if (room.room_pin) setSetting.run('team_pin', room.room_pin);
      if (tableExists(database, 'room_languages')) {
        database.prepare('INSERT INTO channels (name, position) SELECT name, position FROM room_languages WHERE room_id = ?').run(room.id);
      }
    }

    for (const table of rebuilt) {
      const legacy = `legacy_${table}`;
      const legacyColumns = columnsOf(database, legacy);
      const shared = columnsOf(database, table).filter(column => column !== 'event_name' && legacyColumns.includes(column));
      const targetColumns = [...shared];
      const sourceColumns = shared.map(column => `l.${column}`);
      if (table === 'recordings' || legacyColumns.includes('event_name')) {
        const names = [];
        if (legacyColumns.includes('event_name')) names.push('l.event_name');
        if (legacyColumns.includes('event_id') && tableExists(database, 'events')) names.push('(SELECT name FROM events e WHERE e.id = l.event_id)');
        if (table === 'recordings' && tableExists(database, 'legacy_transcription_sessions_v2')) {
          names.push('(SELECT event_name FROM legacy_transcription_sessions_v2 s WHERE s.recording_id = l.id ORDER BY s.id LIMIT 1)');
        }
        names.push(table === 'recordings' ? "'Recording ' || l.folder_name" : "''");
        targetColumns.push('event_name');
        sourceColumns.push(`COALESCE(${names.join(', ')})`);
      }
      // Recordings and transcripts from every room are kept. Publishers are only studio identities, so
      // other rooms' ones are dropped: their channels are not offered any more and would block saving languages.
      const onlyKeptRoom = table === 'publishers' && room && legacyColumns.includes('room_id') ? ` WHERE l.room_id = ${Number(room.id)}` : '';
      database.exec(`INSERT INTO ${table} (${targetColumns.join(', ')}) SELECT ${sourceColumns.join(', ')} FROM ${legacy} l${onlyKeptRoom}`);
    }
    // recordings reads legacy_transcription_sessions_v2 above, so drop the legacy copies only now.
    for (const table of rebuilt) database.exec(`DROP TABLE legacy_${table}`);

    // A session carries its recording's event name, as a rename in studio keeps them in step.
    database.exec(`UPDATE transcription_sessions_v2
      SET event_name = (SELECT r.event_name FROM recordings r WHERE r.id = transcription_sessions_v2.recording_id)
      WHERE recording_id IN (SELECT id FROM recordings)`);

    for (const table of DROPPED_TABLES) database.exec(`DROP TABLE IF EXISTS ${table}`);
    try {
      database.exec('DROP TABLE IF EXISTS transcript_embeddings');
    } catch {
      // vec0 virtual table: dropping needs the sqlite-vec module, which is no longer loaded. Left unused.
    }
  })();
  database.pragma('legacy_alter_table = OFF');
  database.pragma('foreign_keys = ON');
  console.log('[Database] Upgrade complete');
}

/**
 * Initialize the SQLite database connection and create tables
 */
export function initDatabase(dbPath = './soundcast.db') {
  if (db) {
    return db;
  }

  // Custom native binding is used when running as a packaged executable.
  const dbOptions = {};
  if (process.env.BETTER_SQLITE3_BINDING && existsSync(process.env.BETTER_SQLITE3_BINDING)) {
    dbOptions.nativeBinding = process.env.BETTER_SQLITE3_BINDING;
    console.log('Using custom SQLite binding:', process.env.BETTER_SQLITE3_BINDING);
  }

  db = new Database(dbPath, dbOptions);

  const schema = readSchema();
  upgradeFromRooms(db, schema);
  db.pragma('foreign_keys = ON');
  runSchema(db, schema);

  console.log('Database initialized successfully');
  return db;
}

/**
 * Get the database instance
 */
export function getDatabase() {
  if (!db) {
    throw new Error('Database not initialized. Call initDatabase() first.');
  }
  return db;
}

/**
 * Close the database connection
 */
export function closeDatabase() {
  if (db) {
    db.close();
    db = null;
  }
}
