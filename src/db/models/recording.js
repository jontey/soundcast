import { getDatabase } from '../database.js';

const RECORDING_COLUMNS = 'id, event_name, folder_name, status, started_at, stopped_at';
const TRACK_COLUMNS = 'id, recording_id, channel_name, producer_id, producer_name, file_path, status, started_at, stopped_at';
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

/**
 * Create a new recording session
 * @param {string} folderName - Unique folder name for this recording
 * @param {string} eventName - Event label for this recording
 * @returns {object} Created recording
 */
export function createRecording(folderName, eventName) {
  const db = getDatabase();
  const stmt = db.prepare(
    'INSERT INTO recordings (event_name, folder_name, status, started_at) VALUES (?, ?, ?, ?)'
  );
  const now = new Date().toISOString();
  const result = stmt.run(eventName, folderName, 'recording', now);
  return getRecordingById(result.lastInsertRowid);
}

/**
 * Get recording by ID
 * @param {number} id - Recording ID
 * @returns {object|null} Recording object or null
 */
export function getRecordingById(id) {
  const db = getDatabase();
  return db.prepare(`SELECT ${RECORDING_COLUMNS} FROM recordings WHERE id = ?`).get(id) || null;
}

/**
 * Get the active recording, if any
 * @returns {object|null} Active recording or null
 */
export function getActiveRecording() {
  const db = getDatabase();
  return db.prepare(
    `SELECT ${RECORDING_COLUMNS} FROM recordings WHERE status = ? ORDER BY started_at DESC LIMIT 1`
  ).get('recording') || null;
}

/**
 * List all active recordings
 * @returns {array} Active recordings
 */
export function listActiveRecordings() {
  const db = getDatabase();
  return db.prepare(
    `SELECT ${RECORDING_COLUMNS} FROM recordings WHERE status = ? ORDER BY started_at ASC`
  ).all('recording');
}

/**
 * Update recording status
 * @param {number} id - Recording ID
 * @param {string} status - New status (recording, stopped, error)
 * @param {string|null} stoppedAt - Stop timestamp (ISO string)
 * @returns {object|null} Updated recording or null
 */
export function updateRecordingStatus(id, status, stoppedAt = null) {
  const db = getDatabase();
  if (stoppedAt) {
    db.prepare('UPDATE recordings SET status = ?, stopped_at = ? WHERE id = ?').run(status, stoppedAt, id);
  } else {
    db.prepare('UPDATE recordings SET status = ? WHERE id = ?').run(status, id);
  }
  return getRecordingById(id);
}

/**
 * List all recordings, newest first
 * @returns {array} Array of recording objects
 */
export function listRecordings() {
  const db = getDatabase();
  return db.prepare(`SELECT ${RECORDING_COLUMNS} FROM recordings ORDER BY started_at DESC`).all();
}

/**
 * Rename a recording's event and keep its transcription sessions in step.
 * @param {number} id - Recording ID
 * @param {string} eventName - New, already-normalized event name
 * @returns {object|null} Updated recording or null if not found
 */
export function renameRecording(id, eventName) {
  const db = getDatabase();
  const rename = db.transaction(() => {
    const result = db.prepare('UPDATE recordings SET event_name = ? WHERE id = ?').run(eventName, id);
    if (result.changes === 0) return false;
    db.prepare('UPDATE transcription_sessions_v2 SET event_name = ? WHERE recording_id = ?').run(eventName, id);
    return true;
  });
  return rename() ? getRecordingById(id) : null;
}

// ============ Recording Tracks ============

/**
 * Create a new recording track
 * @param {number} recordingId - Recording ID
 * @param {string} channelName - Channel name
 * @param {string} producerId - Mediasoup producer ID
 * @param {string|null} producerName - Publisher name
 * @param {string} filePath - Relative file path within recording folder
 * @returns {object} Created track
 */
export function createRecordingTrack(recordingId, channelName, producerId, producerName, filePath) {
  const db = getDatabase();
  const stmt = db.prepare(
    'INSERT INTO recording_tracks (recording_id, channel_name, producer_id, producer_name, file_path, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const now = new Date().toISOString();
  const result = stmt.run(recordingId, channelName, producerId, producerName, filePath, 'recording', now);
  return getRecordingTrackById(result.lastInsertRowid);
}

function getRecordingTrackById(id) {
  const db = getDatabase();
  return db.prepare(`SELECT ${TRACK_COLUMNS} FROM recording_tracks WHERE id = ?`).get(id) || null;
}

/**
 * Update track status
 * @param {number} id - Track ID
 * @param {string} status - New status (recording, stopped, error)
 * @param {string|null} stoppedAt - Stop timestamp (ISO string)
 * @returns {object|null} Updated track or null
 */
export function updateRecordingTrackStatus(id, status, stoppedAt = null) {
  const db = getDatabase();
  if (stoppedAt) {
    db.prepare('UPDATE recording_tracks SET status = ?, stopped_at = ? WHERE id = ?').run(status, stoppedAt, id);
  } else {
    db.prepare('UPDATE recording_tracks SET status = ? WHERE id = ?').run(status, id);
  }
  return getRecordingTrackById(id);
}

/**
 * List tracks for a recording
 * @param {number} recordingId - Recording ID
 * @returns {array} Array of track objects
 */
export function listTracksByRecordingId(recordingId) {
  const db = getDatabase();
  return db.prepare(
    `SELECT ${TRACK_COLUMNS} FROM recording_tracks WHERE recording_id = ? ORDER BY started_at ASC`
  ).all(recordingId);
}

/**
 * Mark all active tracks as stopped for a recording
 * @param {number} recordingId - Recording ID
 * @returns {number} Number of tracks marked as stopped
 */
export function stopAllTracksForRecording(recordingId) {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = db.prepare(
    'UPDATE recording_tracks SET status = ?, stopped_at = ? WHERE recording_id = ? AND status = ?'
  ).run('stopped', now, recordingId, 'recording');
  return result.changes;
}
