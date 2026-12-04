// Per-build adapters: the same semantic operation, addressed the way each build exposes it.
// Adapters only translate addressing (paths, body field names, channel ids). They do not
// reshape responses: response shapes are observed raw so the diff shows real differences.

const newBuild = {
  name: 'new',
  api: '/api',
  // The single-room build needs no setup.
  async setup() { },
  loginBody(role, secret) {
    return role === 'owner' ? { role: 'admin', password: secret } : { role: 'team', pin: secret };
  },
  channelId: language => language,
  listenWsPath: '/ws/listen',
  studioWsPath: '/ws/studio',
  transcriptWsPath: (language, sessionId) => `/ws/transcripts/${encodeURIComponent(language)}?sessionId=${sessionId}`,
  chat: {
    send: (text, scope, senderName) => ({ type: 'chat-send', data: { scope: scope === 'owner' ? 'admin' : 'everyone', text, senderName } }),
    historyRequest: () => ({ type: 'chat-history-request' }),
    messageType: 'chat-message',
    historyType: 'chat-history'
  },
  rename: (http, status, name) => http.put(`/api/recordings/${status.recordingId}`, { event_name: name }),
  renameEmpty: (http, status) => http.put(`/api/recordings/${status.recordingId}`, { event_name: '   ' }),
  // Event name stored for a recording.
  dbEventName: (db, recordingId) => db.prepare('SELECT event_name AS name FROM recordings WHERE id = ?').get(recordingId)?.name ?? null,
  recordingStatusFrom: message => message.type === 'recording-status' ? message : null,
  channelStatsFrom: message => message.type === 'channel-stats' ? message.stats : null
};

const SLUG = 'main';
const oldBuild = {
  name: 'old',
  api: `/api/rooms/${SLUG}`,
  // The room-era build creates the "main" room on first start; with one room the room code is optional at sign-in.
  async setup(owner) {
    const res = await owner.get(`/api/rooms/${SLUG}`);
    if (res.status !== 200) throw new Error(`old build: room "${SLUG}" missing (${res.status} ${res.text})`);
  },
  loginBody(role, secret) {
    return role === 'owner' ? { role: 'admin', password: secret } : { role: 'room', pin: secret };
  },
  channelId: language => `${SLUG}:${language}`,
  listenWsPath: `/ws/room/${SLUG}/listen`,
  studioWsPath: '/ws/admin',
  transcriptWsPath: (language, sessionId) => `/ws/transcripts/${SLUG}/${encodeURIComponent(language)}?sessionId=${sessionId}`,
  chat: {
    send: (text, scope, senderName) => ({ type: 'room-chat-send', data: { roomSlug: SLUG, scope: scope === 'owner' ? 'admin' : 'room', text, senderName } }),
    historyRequest: () => ({ type: 'room-chat-history-request', data: { roomSlug: SLUG } }),
    messageType: 'room-chat-message',
    historyType: 'room-chat-history'
  },
  rename: (http, status, name) => http.put(`/api/rooms/${SLUG}/events/${status.eventId}`, { name }),
  renameEmpty: (http, status) => http.put(`/api/rooms/${SLUG}/events/${status.eventId}`, { name: '   ' }),
  dbEventName: (db, recordingId) => db.prepare('SELECT e.name FROM recordings r JOIN events e ON e.id = r.event_id WHERE r.id = ?').get(recordingId)?.name ?? null,
  recordingStatusFrom: message => {
    if (message.type === 'recording-status') return message;
    if (message.type === 'recording-stats') return message.stats?.[SLUG] || null;
    return null;
  },
  channelStatsFrom: message => message.type === 'channel-stats' ? (message.stats?.[SLUG] || {}) : null
};

export const ADAPTERS = { new: newBuild, old: oldBuild };
