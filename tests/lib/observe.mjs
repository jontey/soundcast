// Normalised observations. Each scenario step records `key -> value`, where values are
// stable across runs (status codes, booleans, counts, key sets), never ids or timestamps.
import fs from 'node:fs';
import path from 'node:path';

/** Type skeleton of a JSON value: object keys sorted, arrays reduced to their first element. */
export function shape(value, depth = 3) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.length && depth > 0 ? [shape(value[0], depth - 1)] : [];
  if (typeof value === 'object') {
    if (depth <= 0) return 'object';
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = shape(value[key], depth - 1);
    return out;
  }
  return typeof value;
}

export const sortedKeys = value => (value && typeof value === 'object' ? Object.keys(value).sort() : []);
export const messageTypes = messages => [...new Set(messages.map(m => m.type || m.action || (m.binary !== undefined ? 'binary' : 'unknown')))].sort();

export class Recorder {
  constructor(build) {
    this.build = build;
    this.observations = {};
    this.failures = [];
    this.known = [];
    this.scenario = '';
  }

  /** Record a normalised observation. */
  obs(key, value) {
    const full = `${this.scenario}.${key}`;
    this.observations[full] = value === undefined ? null : JSON.parse(JSON.stringify(value));
    return value;
  }

  /** Record an observation and check the new build's intended behaviour against it. */
  expect(key, value, predicate, description) {
    this.obs(key, value);
    const ok = typeof predicate === 'function' ? predicate(value) : JSON.stringify(value) === JSON.stringify(predicate);
    if (!ok) {
      this.failures.push({ key: `${this.scenario}.${key}`, value, expected: description || (typeof predicate === 'function' ? predicate.toString() : predicate) });
    }
    return ok;
  }

  /**
   * Like expect, for a known bug that both builds share: an unmet check is reported
   * (node:test todo) but does not fail the run.
   */
  knownIssue(key, value, predicate, note) {
    // Not an observation: these are races, so recording them would make the diff flap.
    const ok = typeof predicate === 'function' ? predicate(value) : JSON.stringify(value) === JSON.stringify(predicate);
    if (!ok) this.known.push({ key: `${this.scenario}.${key}`, value, note });
    return ok;
  }
}

/** Files under a recording dir, normalised: timestamps and producer ids replaced by placeholders. */
export function recordingFiles(recordingDir) {
  const out = [];
  const walk = (dir, rel) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, relPath);
      else out.push({ path: relPath, size: fs.statSync(full).size });
    }
  };
  walk(recordingDir, '');
  return out;
}

/** Turn a recording file path into a stable pattern, e.g. "<folder>/English/<name>_<ts>_<seq>.ogg". */
export function normaliseRecordingPath(relPath) {
  return relPath
    .replace(/^[^/]+_\d{8}_\d{6}/, '<folder>')
    .replace(/_\d{10,}(?=[_.])/g, '_<ts>')
    .replace(/_\d{3}\.ogg$/, '_<seq>.ogg');
}

export function summariseFiles(files) {
  const counts = {};
  for (const file of files) {
    const key = normaliseRecordingPath(file.path);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}
