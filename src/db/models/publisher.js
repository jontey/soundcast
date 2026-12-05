import { getDatabase } from '../database.js';

const COLUMNS = 'id, name, channel_name, created_at';

export function createPublisher({ name, channel_name }) {
  const result = getDatabase().prepare('INSERT INTO publishers (name, channel_name) VALUES (?, ?)').run(name, channel_name);
  return getPublisherById(result.lastInsertRowid);
}

export function getPublisherById(id) {
  return getDatabase().prepare(`SELECT ${COLUMNS} FROM publishers WHERE id = ?`).get(id) || null;
}

export function listPublishers() {
  return getDatabase().prepare(`SELECT ${COLUMNS} FROM publishers ORDER BY created_at DESC`).all();
}

/** Delete publishers on any channel not in keepChannels. Returns the number removed. */
export function deletePublishersNotOn(keepChannels) {
  const placeholders = keepChannels.map(() => '?').join(', ');
  return getDatabase().prepare(`DELETE FROM publishers WHERE channel_name NOT IN (${placeholders})`).run(...keepChannels).changes;
}

export function updatePublisher(id, { name, channel_name }) {
  const db = getDatabase();
  if (name !== undefined) db.prepare('UPDATE publishers SET name = ? WHERE id = ?').run(name, id);
  if (channel_name !== undefined) db.prepare('UPDATE publishers SET channel_name = ? WHERE id = ?').run(channel_name, id);
  return getPublisherById(id);
}
