import bcrypt from 'bcryptjs';
import { getDatabase } from '../database.js';

function getSetting(key) {
  return getDatabase().prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
}

function setSetting(key, value) {
  getDatabase().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
}

/**
 * Team PIN shared with co-hosts and publishers. It is kept readable so the owner can see it;
 * a PIN set before that reports pinSet without a pin.
 */
export function getTeamPin() {
  return { pin: getSetting('team_pin'), pinSet: Boolean(getSetting('team_pin_hash')) };
}

export function setTeamPin(pin) {
  setSetting('team_pin_hash', bcrypt.hashSync(pin, 10));
  setSetting('team_pin', pin);
}

export function verifyTeamPin(pin) {
  const hash = getSetting('team_pin_hash');
  return Boolean(hash && bcrypt.compareSync(pin, hash));
}

/**
 * Channel (language) names in display order. Before any are saved, falls back to the
 * channels publishers already use, then to English.
 */
export function getChannels() {
  const db = getDatabase();
  const saved = db.prepare('SELECT name FROM channels ORDER BY position').all().map(row => row.name);
  if (saved.length) return saved;
  const existing = db.prepare('SELECT DISTINCT channel_name AS name FROM publishers ORDER BY channel_name').all().map(row => row.name);
  return existing.length ? existing : ['English'];
}

export function setChannels(names) {
  const db = getDatabase();
  db.transaction(() => {
    db.prepare('DELETE FROM channels').run();
    const insert = db.prepare('INSERT INTO channels (name, position) VALUES (?, ?)');
    names.forEach((name, position) => insert.run(name, position));
  })();
}
