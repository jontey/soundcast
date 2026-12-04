import { getDatabase } from '../database.js';

const EVENT_COLUMNS = 'id, room_id, name, created_at, updated_at';
export const MAX_EVENT_NAME_LENGTH = 120;

function pad(value) {
  return String(value).padStart(2, '0');
}

/**
 * Name given to an event when recording starts before anyone names it.
 */
export function defaultEventName(date = new Date()) {
  return `Event ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function normalizeEventName(name) {
  return typeof name === 'string' ? name.trim().slice(0, MAX_EVENT_NAME_LENGTH) : '';
}

export function createEvent(roomId, name) {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = db.prepare(
    'INSERT INTO events (room_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)'
  ).run(roomId, normalizeEventName(name) || defaultEventName(), now, now);
  return getEventById(result.lastInsertRowid);
}

export function getEventById(id) {
  return getDatabase().prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE id = ?`).get(id) || null;
}

export function getEventByRecordingId(recordingId) {
  return getDatabase().prepare(
    `SELECT e.id, e.room_id, e.name, e.created_at, e.updated_at
     FROM events e JOIN recordings r ON r.event_id = e.id
     WHERE r.id = ?`
  ).get(recordingId) || null;
}

/**
 * Rename an event and keep the transcription sessions recorded under it in step.
 */
export function renameEvent(id, name) {
  const db = getDatabase();
  const normalized = normalizeEventName(name);
  if (!normalized) throw new Error('Event name is required');
  const rename = db.transaction(() => {
    db.prepare('UPDATE events SET name = ?, updated_at = ? WHERE id = ?').run(normalized, new Date().toISOString(), id);
    db.prepare(
      'UPDATE transcription_sessions_v2 SET event_name = ? WHERE recording_id IN (SELECT id FROM recordings WHERE event_id = ?)'
    ).run(normalized, id);
  });
  rename();
  return getEventById(id);
}
