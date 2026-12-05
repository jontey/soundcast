import { getDatabase } from '../database.js';

const SESSION_COLUMNS = 'id, recording_id, event_name, model_name, status, started_at, stopped_at, error_message';
const STREAM_COLUMNS = 'id, session_id, channel_name, producer_id, publisher_id, producer_name, status, started_at, stopped_at';
const SEGMENT_COLUMNS = 'id, session_id, stream_id, channel_name, producer_id, publisher_id, segment_file, text_content, timestamp_start_ms, timestamp_end_ms, confidence_score, language, created_at';
const DOC_COLUMNS = 'd.id, d.session_id, d.channel_name, d.text_content, d.revision, d.updated_at, d.created_at';

function nowIso() {
  return new Date().toISOString();
}

export function createTranscriptionSession({ recording_id, event_name, model_name }) {
  const db = getDatabase();
  const stmt = db.prepare(`
    INSERT INTO transcription_sessions_v2
      (recording_id, event_name, model_name, status, started_at)
    VALUES (?, ?, ?, 'active', ?)
  `);
  const result = stmt.run(recording_id, event_name, model_name, nowIso());
  return getTranscriptionSessionById(result.lastInsertRowid);
}

export function getTranscriptionSessionById(id) {
  const db = getDatabase();
  return db.prepare(`
    SELECT ${SESSION_COLUMNS}
    FROM transcription_sessions_v2
    WHERE id = ?
  `).get(id);
}

export function listTranscriptionSessions(limit = 20, offset = 0) {
  const db = getDatabase();
  return db.prepare(`
    SELECT ${SESSION_COLUMNS}
    FROM transcription_sessions_v2
    ORDER BY started_at DESC
    LIMIT ? OFFSET ?
  `).all(limit, offset);
}

export function countTranscriptionSessions() {
  const db = getDatabase();
  const row = db.prepare(`
    SELECT COUNT(*) as total
    FROM transcription_sessions_v2
  `).get();
  return row?.total || 0;
}

export function getActiveTranscriptionSession() {
  const db = getDatabase();
  return db.prepare(`
    SELECT ${SESSION_COLUMNS}
    FROM transcription_sessions_v2
    WHERE status = 'active'
    ORDER BY started_at DESC
    LIMIT 1
  `).get();
}

export function listActiveTranscriptionSessions() {
  const db = getDatabase();
  return db.prepare(`
    SELECT ${SESSION_COLUMNS}
    FROM transcription_sessions_v2
    WHERE status = 'active'
    ORDER BY started_at ASC
  `).all();
}

export function stopTranscriptionSession(session_id, status = 'stopped', error_message = null) {
  const db = getDatabase();
  db.prepare(`
    UPDATE transcription_sessions_v2
    SET status = ?, stopped_at = ?, error_message = ?
    WHERE id = ?
  `).run(status, nowIso(), error_message, session_id);
  return getTranscriptionSessionById(session_id);
}

function getTranscriptionStreamById(id) {
  const db = getDatabase();
  return db.prepare(`
    SELECT ${STREAM_COLUMNS}
    FROM transcription_streams_v2
    WHERE id = ?
  `).get(id);
}

export function upsertTranscriptionStream({
  session_id,
  channel_name,
  producer_id,
  publisher_id = null,
  producer_name = null
}) {
  const db = getDatabase();
  const existing = db.prepare(`
    SELECT id FROM transcription_streams_v2
    WHERE session_id = ? AND producer_id = ?
  `).get(session_id, producer_id);

  if (existing) {
    db.prepare(`
      UPDATE transcription_streams_v2
      SET channel_name = ?, publisher_id = ?, producer_name = ?, status = 'active', stopped_at = NULL
      WHERE id = ?
    `).run(channel_name, publisher_id, producer_name, existing.id);
    return getTranscriptionStreamById(existing.id);
  }

  const result = db.prepare(`
    INSERT INTO transcription_streams_v2
      (session_id, channel_name, producer_id, publisher_id, producer_name, status, started_at)
    VALUES (?, ?, ?, ?, ?, 'active', ?)
  `).run(session_id, channel_name, producer_id, publisher_id, producer_name, nowIso());
  return getTranscriptionStreamById(result.lastInsertRowid);
}

export function stopTranscriptionStream(session_id, producer_id, status = 'stopped') {
  const db = getDatabase();
  db.prepare(`
    UPDATE transcription_streams_v2
    SET status = ?, stopped_at = ?
    WHERE session_id = ? AND producer_id = ?
  `).run(status, nowIso(), session_id, producer_id);
}

export function stopAllTranscriptionStreamsBySession(session_id, status = 'stopped') {
  const db = getDatabase();
  db.prepare(`
    UPDATE transcription_streams_v2
    SET status = ?, stopped_at = ?
    WHERE session_id = ? AND status = 'active'
  `).run(status, nowIso(), session_id);
}

export function createTranscriptSegment({
  session_id,
  stream_id,
  channel_name,
  producer_id,
  publisher_id = null,
  segment_file = null,
  text_content,
  timestamp_start_ms = null,
  timestamp_end_ms = null,
  confidence_score = null,
  language = null
}) {
  const db = getDatabase();
  const result = db.prepare(`
    INSERT INTO transcript_segments_v2
      (session_id, stream_id, channel_name, producer_id, publisher_id, segment_file, text_content, timestamp_start_ms, timestamp_end_ms, confidence_score, language, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    session_id,
    stream_id,
    channel_name,
    producer_id,
    publisher_id,
    segment_file,
    text_content,
    timestamp_start_ms,
    timestamp_end_ms,
    confidence_score,
    language,
    nowIso()
  );
  return db.prepare(`
    SELECT ${SEGMENT_COLUMNS}
    FROM transcript_segments_v2
    WHERE id = ?
  `).get(result.lastInsertRowid);
}

export function listTranscriptDocsBySession(session_id) {
  const db = getDatabase();
  return db.prepare(`
    SELECT ${DOC_COLUMNS}
    FROM transcript_docs_v2 d
    WHERE d.session_id = ?
    ORDER BY d.channel_name ASC
  `).all(session_id);
}

export function getTranscriptDocBySessionChannel(session_id, channel_name) {
  const db = getDatabase();
  return db.prepare(`
    SELECT ${DOC_COLUMNS}
    FROM transcript_docs_v2 d
    WHERE d.session_id = ? AND d.channel_name = ?
    LIMIT 1
  `).get(session_id, channel_name);
}

export function getLatestTranscriptDocByEventChannel(event_name, channel_name) {
  if (!event_name) return null;
  const db = getDatabase();
  return db.prepare(`
    SELECT ${DOC_COLUMNS}
    FROM transcript_docs_v2 d
    JOIN transcription_sessions_v2 s ON s.id = d.session_id
    WHERE d.channel_name = ? AND s.event_name = ?
    ORDER BY d.updated_at DESC
    LIMIT 1
  `).get(channel_name, event_name);
}

function getTranscriptDocById(id) {
  const db = getDatabase();
  return db.prepare(`
    SELECT ${DOC_COLUMNS}
    FROM transcript_docs_v2 d
    WHERE d.id = ?
  `).get(id);
}

export function upsertTranscriptDoc({
  session_id,
  channel_name,
  text_content,
  revision
}) {
  const db = getDatabase();
  const existing = db.prepare(`
    SELECT id, revision
    FROM transcript_docs_v2
    WHERE session_id = ? AND channel_name = ?
  `).get(session_id, channel_name);

  if (existing) {
    db.prepare(`
      UPDATE transcript_docs_v2
      SET text_content = ?, revision = ?, updated_at = ?
      WHERE id = ?
    `).run(text_content, revision, nowIso(), existing.id);
    return getTranscriptDocById(existing.id);
  }

  const result = db.prepare(`
    INSERT INTO transcript_docs_v2
      (session_id, channel_name, text_content, revision, updated_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(session_id, channel_name, text_content, revision, nowIso(), nowIso());
  return getTranscriptDocById(result.lastInsertRowid);
}

export default {
  createTranscriptionSession,
  getTranscriptionSessionById,
  listTranscriptionSessions,
  countTranscriptionSessions,
  getActiveTranscriptionSession,
  listActiveTranscriptionSessions,
  stopTranscriptionSession,
  upsertTranscriptionStream,
  stopTranscriptionStream,
  stopAllTranscriptionStreamsBySession,
  createTranscriptSegment,
  listTranscriptDocsBySession,
  getTranscriptDocBySessionChannel,
  getLatestTranscriptDocByEventChannel,
  upsertTranscriptDoc
};
