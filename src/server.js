import 'dotenv/config';
import path from 'path';
import fs from 'fs';
import https from 'https';
import os from 'os';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';
import mediasoup from 'mediasoup';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { initDatabase, getDatabase } from './db/database.js';
import { registerApiRoutes } from './routes/api.js';
import { getRoomBySlug, getRoomById, listAllRooms, createRoom } from './db/models/room.js';
import { verifyPublisherToken, getPublisherById, listPublishersByRoom } from './db/models/publisher.js';
import { getRoomLanguages } from './db/models/room.js';
import { initRecorder, recoverRecordingSessions, isRecording, addProducerToRecording, removeProducerFromRecording, getRecordingStatus, getActiveRecordings, waitForRecordingFinalization } from './recording/recorder.js';
import TranscriptionRuntime from './transcription/runtime.js';
import { registerAuthRoutes, currentSession, requireAdmin, canAccessRoom } from './auth.js';

// ES module equivalent for __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve public directory (supports packaged executable)
function getPublicDir() {
  // Try standard location first (development)
  const devPath = path.join(__dirname, 'public');
  if (fs.existsSync(devPath)) return devPath;

  // Try next to executable (packaged)
  const exeDir = path.dirname(process.execPath);
  const pkgPath = path.join(exeDir, 'public');
  if (fs.existsSync(pkgPath)) return pkgPath;

  // Fallback to cwd
  const cwdPath = path.join(process.cwd(), 'public');
  if (fs.existsSync(cwdPath)) return cwdPath;

  // Return default even if not found (will error on access)
  return devPath;
}

function getRnnoiseAssetsDir() {
  const candidatePaths = [
    path.join(__dirname, '..', 'node_modules', '@sapphi-red', 'web-noise-suppressor', 'dist'),
    path.join(process.cwd(), 'node_modules', '@sapphi-red', 'web-noise-suppressor', 'dist')
  ];

  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

// Built Svelte/Vite output (separate frontend package). Null when not built.
function getFrontendDistDir() {
  const candidatePaths = [
    path.join(__dirname, '..', 'dist', 'frontend'),
    path.join(process.cwd(), 'dist', 'frontend')
  ];

  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

// Create fastify instance
const fastify = Fastify({
  logger: true
});

let transcriptionRuntime = null;

const CAPTIVE_SUCCESS_BODY = '<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>';
const CAPTIVE_RELEASE_TTL_MS = Number.parseInt(process.env.CAPTIVE_RELEASE_TTL_MS || '600000', 10);
const CAPTIVE_PORTAL_PATH = process.env.CAPTIVE_PORTAL_PATH || '/room/main/listen';
const captiveReleasedClients = new Map();

function getCaptiveClientKey(request) {
  const ip = request.ip || request.socket?.remoteAddress || '';
  return ip.replace(/^::ffff:/, '');
}

function pruneCaptiveReleases(now = Date.now()) {
  for (const [clientKey, expiresAt] of captiveReleasedClients.entries()) {
    if (expiresAt <= now) {
      captiveReleasedClients.delete(clientKey);
    }
  }
}

function markCaptiveClientReleased(request) {
  pruneCaptiveReleases();
  const clientKey = getCaptiveClientKey(request);
  captiveReleasedClients.set(clientKey, Date.now() + CAPTIVE_RELEASE_TTL_MS);
  return clientKey;
}

function isCaptiveClientReleased(request) {
  pruneCaptiveReleases();
  const clientKey = getCaptiveClientKey(request);
  const expiresAt = captiveReleasedClients.get(clientKey);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    captiveReleasedClients.delete(clientKey);
    return false;
  }
  return true;
}

function sendCaptiveSuccess(reply) {
  return reply
    .type('text/html')
    .header('Cache-Control', 'no-store')
    .send(CAPTIVE_SUCCESS_BODY);
}

function getSafeCaptiveContinuePath(request) {
  const requestedTo = typeof request.query?.to === 'string' ? request.query.to : '';

  if (requestedTo.startsWith('/') && !requestedTo.startsWith('//')) {
    return requestedTo;
  }

  try {
    const parsedUrl = new URL(requestedTo);
    if (parsedUrl.host === request.headers.host && (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:')) {
      return `${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}`;
    }
  } catch {
    // Fall through to the configured portal path.
  }

  return CAPTIVE_PORTAL_PATH;
}

function sendCaptiveContinuePage(request, reply) {
  const continuePath = getSafeCaptiveContinuePath(request);
  const continuePathJson = JSON.stringify(continuePath);
  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Success</title>
</head>
<body>
Success
<script>
  setTimeout(function () {
    window.location.replace(${continuePathJson});
  }, 300);
</script>
</body>
</html>`;

  return reply
    .type('text/html')
    .header('Cache-Control', 'no-store')
    .send(html);
}

function registerSharedHttpSurface(fastifyInstance) {
  const rnnoiseAssetsDir = getRnnoiseAssetsDir();
  if (rnnoiseAssetsDir) {
    fastifyInstance.register(fastifyStatic, {
      root: rnnoiseAssetsDir,
      prefix: '/vendor/web-noise-suppressor/',
      decorateReply: false
    });
  } else {
    console.warn('RNNoise assets not found in node_modules. Publisher RNNoise toggle will fallback to browser suppression.');
  }

  fastifyInstance.get('/', async (request, reply) => {
    const mainRoom = getRoomBySlug('main');
    if (!mainRoom) {
      return reply.sendFile('index.html');
    }
    return reply.redirect('/room/main/listen');
  });
}

function registerCaptivePortalRoutes(fastifyInstance) {
  fastifyInstance.post('/api/captive/release', async (request, reply) => {
    const clientKey = markCaptiveClientReleased(request);
    request.log.info({ clientKey }, 'Marked captive portal client as released');
    return reply.send({
      released: true,
      expiresInMs: CAPTIVE_RELEASE_TTL_MS
    });
  });

  fastifyInstance.get('/api/captive/continue', async (request, reply) => {
    const clientKey = markCaptiveClientReleased(request);
    request.log.info({ clientKey }, 'Serving captive portal success handoff');
    return sendCaptiveContinuePage(request, reply);
  });

  const handleAppleProbe = async (request, reply) => {
    if (isCaptiveClientReleased(request)) {
      return sendCaptiveSuccess(reply);
    }

    return reply
      .code(302)
      .header('Cache-Control', 'no-store')
      .header('Location', CAPTIVE_PORTAL_PATH)
      .send();
  };

  fastifyInstance.get('/hotspot-detect.html', handleAppleProbe);
  fastifyInstance.get('/library/test/success.html', handleAppleProbe);
  fastifyInstance.get('/success.html', handleAppleProbe);
}

// Initialize database
const dbPath = process.env.DB_PATH || './soundcast.db';
initDatabase(dbPath);
console.log('Database initialized');

// Auto-create a default "main" room if it doesn't exist yet.
const existingMainRoom = getRoomBySlug('main');
if (!existingMainRoom) {
  createRoom({ name: 'Main', slug: 'main' });
  console.log('Created default "main" room');
}

// Room-level TURN/STUN settings were removed; use a single runtime default.
const DEFAULT_ICE_SERVERS = [];

// Transcription runtime (sidecar + Yjs) is shared across HTTP/HTTPS servers.
transcriptionRuntime = new TranscriptionRuntime({
  fastify,
  verifyPublisherToken,
  getRoomBySlug,
  getRoomById
});

// Fastify setup - serve static files
const publicDir = getPublicDir();
console.log('Serving static files from:', publicDir);
registerCaptivePortalRoutes(fastify);
fastify.register(fastifyStatic, {
  root: publicDir,
  prefix: '/' // optional: default '/'
});
registerSharedHttpSurface(fastify);

const frontendDistDir = getFrontendDistDir();
if (frontendDistDir) {
  // Built Svelte entries + assets under /app to avoid a second wildcard static root.
  fastify.register(fastifyStatic, {
    root: frontendDistDir,
    prefix: '/app/',
    decorateReply: false
  });
  console.log('Serving built frontend from:', frontendDistDir, 'at /app/');
} else {
  console.warn('Built frontend not found at dist/frontend. Svelte pages will be unavailable.');
}

// Register WebSocket plugin
fastify.register(fastifyWebsocket, {
  options: {
    maxPayload: 1048576 // 1MB max payload
  }
});

// Register REST API routes
fastify.register(registerAuthRoutes);
fastify.register(registerApiRoutes);

// Browsers only allow microphone access in a secure context, so pages that publish audio
// move plain-HTTP visitors to HTTPS. Behind a TLS proxy (X-Forwarded-Proto) the same host is
// reused; on direct access the built-in HTTPS server is used when it is running.
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function httpsRedirectTarget(request) {
  if (process.env.HTTPS_REDIRECT === 'false') return null;
  const forwardedProto = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (forwardedProto === 'https') return null;
  const host = String(request.headers['x-forwarded-host'] || request.headers.host || '').split(',')[0].trim();
  const hostname = host.replace(/:\d+$/, '');
  if (!hostname || LOCAL_HOSTNAMES.has(hostname)) return null;
  if (forwardedProto === 'http') return `https://${host}${request.url}`;
  if (!fastifyHttps) return null;
  return `https://${hostname}:${HTTPS_PORT}${request.url}`;
}

async function requireSecureContext(request, reply) {
  const target = httpsRedirectTarget(request);
  if (target) return reply.redirect(target);
}

// Room-specific HTML routes
fastify.get('/room/:slug/publish', { preHandler: requireSecureContext }, async (request, reply) => {
  const { slug } = request.params;

  // Verify room exists
  const room = getRoomBySlug(slug);
  if (!room) {
    return reply.code(404).send('Room not found');
  }

  return reply.sendFile('room-publish.html');
});

fastify.get('/room/:slug/listen', async (request, reply) => {
  const { slug } = request.params;

  // Verify room exists
  const room = getRoomBySlug(slug);
  if (!room) {
    return reply.code(404).send('Room not found');
  }

  return reply.sendFile('index.html');
});

// Admin dashboard
fastify.get('/admin', { preHandler: requireAdmin }, async (request, reply) => {
  return reply.sendFile('admin.html');
});
fastify.get('/admin.html', { preHandler: requireAdmin }, async (request, reply) => reply.sendFile('admin.html'));

fastify.get('/studio', { preHandler: requireSecureContext }, async (request, reply) => reply.sendFile('studio.html'));

// Opt-in Svelte listener page. The default /room/:slug/listen above serves the HTML listener.
fastify.get('/room/:slug/listen-v2', async (request, reply) => {
  const { slug } = request.params;
  const room = getRoomBySlug(slug);
  if (!room) return reply.code(404).send('Room not found');
  if (!frontendDistDir) return reply.code(503).send('Frontend not built');
  return reply.redirect(`/app/listener/index.html?room=${encodeURIComponent(slug)}`);
});

// mediasoup configuration
const mediasoupConfig = {
  listenIp: process.env.LISTEN_IP || '0.0.0.0',
  announcedIp: process.env.ANNOUNCED_IP || '127.0.0.1',
  rtcMinPort: parseInt(process.env.RTC_MIN_PORT || process.env.MEDIASOUP_MIN_PORT || '40000'),
  rtcMaxPort: parseInt(process.env.RTC_MAX_PORT || process.env.MEDIASOUP_MAX_PORT || '49999')
};

console.log('mediasoup configuration:');
console.log(`  Listen IP:    ${mediasoupConfig.listenIp}`);
console.log(`  Announced IP: ${mediasoupConfig.announcedIp}`);
console.log(`  RTC Ports:    ${mediasoupConfig.rtcMinPort}-${mediasoupConfig.rtcMaxPort}`);

function getLocalInterfaceIps() {
  const interfaces = os.networkInterfaces();
  const ips = new Set(['127.0.0.1', '::1']);
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (!entry || !entry.address) continue;
      ips.add(entry.address);
    }
  }
  return ips;
}

const localIps = getLocalInterfaceIps();
if (mediasoupConfig.announcedIp && !localIps.has(mediasoupConfig.announcedIp)) {
  console.warn('WARNING: ANNOUNCED_IP is not assigned to this machine.');
  console.warn(`         Configured: ${mediasoupConfig.announcedIp}`);
  console.warn(`         Local IPs:  ${Array.from(localIps).join(', ')}`);
  console.warn('         This can cause WebRTC to connect but not deliver RTP media.');
}

if (mediasoupConfig.announcedIp === '127.0.0.1') {
  console.warn('WARNING: ANNOUNCED_IP is set to 127.0.0.1 - remote clients will not be able to connect!');
  console.warn('         Set ANNOUNCED_IP to your server\'s public IP address.');
}

// Router: audio only
const mediaCodecs = [{
  kind: 'audio',
  mimeType: 'audio/opus',
  clockRate: 48000,
  channels: 2
}];

// These will be initialized in main()
let worker;
let router;

// In-memory channel store
// channelId -> { producers: Map<producerId, { transport, producer, clientId }>, consumers: Map }
const channels = new Map();

// Store active connections
const clients = new Map();

// Admin WebSocket connections
const adminClients = new Map(); // socket -> authenticated session
// Active room publisher sockets keyed by publisher DB id
const roomPublisherClients = new Map();
// In-memory chat history by publisher id
const publisherChatHistory = new Map();

function pushPublisherChatMessage(publisherId, message) {
  if (!publisherChatHistory.has(publisherId)) {
    publisherChatHistory.set(publisherId, []);
  }
  const history = publisherChatHistory.get(publisherId);
  history.push(message);
  if (history.length > 100) {
    history.splice(0, history.length - 100);
  }
}

function getPublisherChatHistory(publisherId) {
  return publisherChatHistory.get(publisherId) || [];
}

// Room-wide chat. scope 'room' reaches everyone in the room (studio team and publishers);
// scope 'admin' reaches owner sessions plus the sender.
const ROOM_CHAT_SCOPES = new Set(['room', 'admin']);
const roomChatHistory = new Map(); // roomSlug -> messages

function canSeeRoomChat(viewer, message) {
  if (message.scope === 'room') return true;
  if (viewer.role === 'admin') return true;
  if (viewer.sessionId && viewer.sessionId === message.senderSessionId) return true;
  return Boolean(viewer.publisherId && viewer.publisherId === message.senderPublisherId);
}

function publicRoomChatMessage(message) {
  const { senderSessionId, ...visible } = message;
  return visible;
}

function visibleRoomChatHistory(roomSlug, viewer) {
  return (roomChatHistory.get(roomSlug) || [])
    .filter(message => canSeeRoomChat(viewer, message))
    .map(publicRoomChatMessage);
}

function sendRoomChatMessage({ roomSlug, scope, text, sender, senderName, senderSessionId = null, senderPublisherId = null }) {
  const body = typeof text === 'string' ? text.trim().slice(0, 1000) : '';
  if (!body || !ROOM_CHAT_SCOPES.has(scope)) return;
  const message = {
    id: uuidv4(),
    roomSlug,
    scope,
    sender,
    senderName,
    senderPublisherId,
    senderSessionId,
    text: body,
    timestamp: new Date().toISOString()
  };
  if (!roomChatHistory.has(roomSlug)) roomChatHistory.set(roomSlug, []);
  const history = roomChatHistory.get(roomSlug);
  history.push(message);
  if (history.length > 200) history.splice(0, history.length - 200);

  const payload = JSON.stringify({ type: 'room-chat-message', data: publicRoomChatMessage(message) });
  for (const [socket, session] of adminClients) {
    if (!canAccessRoom(session, roomSlug) || !canSeeRoomChat({ role: session.role, sessionId: session.id }, message)) continue;
    try { socket.send(payload); } catch (e) { fastify.log.error(`Failed sending room chat to studio: ${e.message}`); }
  }
  for (const client of roomPublisherClients.values()) {
    if (client.roomSlug !== roomSlug || !canSeeRoomChat({ role: 'publisher', publisherId: client.publisherId }, message)) continue;
    try { client.socket.send(payload); } catch (e) { fastify.log.error(`Failed sending room chat to publisher: ${e.message}`); }
  }
}

function broadcastAdminMessage(payload) {
  if (adminClients.size === 0) return;
  for (const [socket, session] of adminClients) {
    if (payload?.data?.roomSlug && !canAccessRoom(session, payload.data.roomSlug)) continue;
    try {
      socket.send(JSON.stringify(payload));
    } catch (e) {
      fastify.log.error(`Failed sending admin message: ${e.message}`);
    }
  }
}

// Broadcast updated channel list to all clients
function broadcastChannelList() {
  const list = Array.from(channels.keys());
  for (const [clientId, client] of clients.entries()) {
    // In newer versions of fastify-websocket, the connection is the socket
    client.socket.send(JSON.stringify({
      action: 'channel-list',
      data: list
    }));
  }
}

// Get channel stats across all rooms.
function getAllChannelStats() {
  const stats = {};
  const rooms = listAllRooms();

  for (const room of rooms) {
    stats[room.slug] = {};
    const publishers = listPublishersByRoom(room.id);
    const channelNames = [...new Set(publishers.map(p => p.channel_name))];

    for (const channelName of channelNames) {
      // Full channel ID format used by SFU: "roomSlug:channelName"
      const fullChannelId = `${room.slug}:${channelName}`;

      // Helper to count unique listeners in a channel
      function countUniqueListeners(ch) {
        const uniqueListeners = new Set();
        if (ch.consumers) {
          for (const [consumerId, consumer] of ch.consumers) {
            if (consumer.clientId) {
              uniqueListeners.add(consumer.clientId);
            }
          }
        }
        return uniqueListeners.size;
      }

      // Check channels Map (try both full and legacy formats)
      if (channels.has(fullChannelId)) {
        const ch = channels.get(fullChannelId);
        stats[room.slug][channelName] = {
          publishers: countActivePublishers(ch),
          subscribers: countUniqueListeners(ch)
        };
      } else if (channels.has(channelName)) {
        // Fallback to legacy format
        const ch = channels.get(channelName);
        stats[room.slug][channelName] = {
          publishers: countActivePublishers(ch),
          subscribers: countUniqueListeners(ch)
        };
      } else {
        stats[room.slug][channelName] = { publishers: 0, subscribers: 0 };
      }
    }
  }
  return stats;
}

// Get recording status for all rooms
function getAllRecordingStatus() {
  const recordingStats = {};
  const rooms = listAllRooms();

  for (const room of rooms) {
    const status = getRecordingStatus(room.id);
    const transcriptionStatus = transcriptionRuntime ? transcriptionRuntime.getRoomTranscriptionStatus(room.id) : null;
    if (status) {
      recordingStats[room.slug] = {
        ...status,
        transcriptionActive: Boolean(transcriptionStatus),
        transcriptionSessionId: transcriptionStatus?.transcriptionSessionId || null,
        eventName: status.eventName || transcriptionStatus?.eventName || null,
        modelName: transcriptionStatus?.modelName || null,
        sidecarMode: transcriptionStatus?.sidecarMode || null,
        sidecarInstanceCount: transcriptionStatus?.sidecarInstanceCount || 0,
        sidecarCapacity: transcriptionStatus?.sidecarCapacity || null,
        sidecarOverflow: Boolean(transcriptionStatus?.sidecarOverflow)
      };
    } else {
      recordingStats[room.slug] = {
        isRecording: false,
        transcriptionActive: Boolean(transcriptionStatus),
        transcriptionSessionId: transcriptionStatus?.transcriptionSessionId || null,
        eventName: transcriptionStatus?.eventName || null,
        modelName: transcriptionStatus?.modelName || null,
        sidecarMode: transcriptionStatus?.sidecarMode || null,
        sidecarInstanceCount: transcriptionStatus?.sidecarInstanceCount || 0,
        sidecarCapacity: transcriptionStatus?.sidecarCapacity || null,
        sidecarOverflow: Boolean(transcriptionStatus?.sidecarOverflow)
      };
    }
  }
  return recordingStats;
}

// Notify publishers in a room about recording status change
function notifyPublishersRecordingStatus(roomSlug, payload) {
  const message = JSON.stringify({
    type: 'recording-status',
    ...payload
  });

  // Find all publishers in this room
  for (const [clientId, client] of clients) {
    if (client.isPublisher && client.channelId && client.channelId.startsWith(roomSlug + ':')) {
      try {
        client.socket.send(message);
      } catch (e) {
        fastify.log.error(`Failed to send recording status to publisher: ${e.message}`);
      }
    }
  }
}

// Notify admin clients and publishers about recording status change
function notifyRecordingStatusChange(roomSlug, status) {
  if (adminClients.size === 0) {
    notifyPublishersRecordingStatus(roomSlug, status);
    return;
  }

  const room = getRoomBySlug(roomSlug);
  const transcriptionStatus = room && transcriptionRuntime
    ? transcriptionRuntime.getRoomTranscriptionStatus(room.id)
    : null;
  const normalizedStatus = {
    ...status,
    transcriptionActive: Boolean(transcriptionStatus),
    transcriptionSessionId: transcriptionStatus?.transcriptionSessionId || null,
    eventName: status.eventName || transcriptionStatus?.eventName || null,
    modelName: transcriptionStatus?.modelName || null,
    sidecarMode: transcriptionStatus?.sidecarMode || null,
    sidecarInstanceCount: transcriptionStatus?.sidecarInstanceCount || 0,
    sidecarCapacity: transcriptionStatus?.sidecarCapacity || null,
    sidecarOverflow: Boolean(transcriptionStatus?.sidecarOverflow)
  };

  const message = JSON.stringify({
    type: 'recording-status',
    roomSlug,
    ...normalizedStatus
  });

  for (const [socket, session] of adminClients) {
    if (!canAccessRoom(session, roomSlug)) continue;
    try {
      socket.send(message);
    } catch (e) {
      fastify.log.error(`Failed to send recording status to admin: ${e.message}`);
    }
  }

  // Also notify publishers in the room
  notifyPublishersRecordingStatus(roomSlug, normalizedStatus);
}

// Find room for a channel name
// channelId format can be "roomSlug:channelName" (e.g., "sjh2:English") or just "channelName"
function findRoomForChannel(channelId) {
  const db = getDatabase();

  // Check if channelId has the "roomSlug:channelName" format
  const colonIndex = channelId.indexOf(':');
  if (colonIndex !== -1) {
    // Parse roomSlug and channelName
    const roomSlug = channelId.substring(0, colonIndex);
    const channelName = channelId.substring(colonIndex + 1);

    // Look up by room slug and channel name
    const stmt = db.prepare(`
      SELECT r.id as room_id, r.slug
      FROM rooms r
      JOIN publishers p ON p.room_id = r.id
      WHERE r.slug = ? AND p.channel_name = ?
      LIMIT 1
    `);
    return stmt.get(roomSlug, channelName);
  }

  // Fallback: query by channel_name directly (legacy format)
  const stmt = db.prepare(`
    SELECT r.id as room_id, r.slug
    FROM rooms r
    JOIN publishers p ON p.room_id = r.id
    WHERE p.channel_name = ?
    LIMIT 1
  `);
  return stmt.get(channelId);
}

// Extract short channel name from full channel ID
// "roomSlug:channelName" -> "channelName", or returns original if no colon
function getShortChannelName(channelId) {
  const colonIndex = channelId.indexOf(':');
  return colonIndex !== -1 ? channelId.substring(colonIndex + 1) : channelId;
}

// Remove a producer and any linked consumers from a channel
function removeChannelProducer(channel, producerId) {
  const producerInfo = channel?.producers?.get(producerId);
  if (!producerInfo) return null;

  if (producerInfo.producer && !producerInfo.producer.closed) {
    try {
      producerInfo.producer.close();
    } catch { }
  }

  channel.producers.delete(producerId);

  // Remove consumers linked to this producer and notify listeners
  for (const [consumerId, consumer] of [...channel.consumers.entries()]) {
    if (consumer.producerId !== producerId) continue;

    if (consumer.consumer) {
      try {
        consumer.consumer.close();
      } catch { }
    }
    channel.consumers.delete(consumerId);

    if (consumer.clientId && clients.has(consumer.clientId)) {
      const listenerClient = clients.get(consumer.clientId);
      listenerClient.consumers = listenerClient.consumers.filter(c => c.id !== consumerId);
      try {
        listenerClient.socket.send(JSON.stringify({ action: 'producer-stopped', data: { producerId } }));
      } catch { }
    }
  }

  return {
    producerId,
    mediasoupProducerId: producerInfo.producer?.id
  };
}

// Remove all producers for the same publisher identity (or same socket client)
function removeProducersForPublisher(channel, { clientId, publisherId = null } = {}) {
  if (!channel || !channel.producers) return [];

  const removed = [];
  for (const [producerId, producerInfo] of [...channel.producers.entries()]) {
    const sameClient = producerInfo.clientId === clientId;
    const samePublisher = publisherId && producerInfo.publisherId && producerInfo.publisherId === publisherId;
    if (!sameClient && !samePublisher) continue;

    const removedInfo = removeChannelProducer(channel, producerId);
    if (removedInfo) {
      removed.push(removedInfo);
    }
  }

  return removed;
}

// Stop recording side effects for removed producers
async function cleanupProducerSideEffects(channelId, removedProducers) {
  if (!removedProducers || removedProducers.length === 0 || !channelId) return;

  const channelParts = channelId.split(':');
  if (channelParts.length >= 2) {
    const roomSlug = channelParts[0];
    const room = getRoomBySlug(roomSlug);
    if (room && isRecording(room.id)) {
      for (const removed of removedProducers) {
        try {
          await removeProducerFromRecording(room.id, removed.producerId);
        } catch (err) {
          fastify.log.error(`Failed to remove stale producer from recording: ${err.message}`);
        }
        if (transcriptionRuntime && transcriptionRuntime.getRoomSession(room.id)) {
          transcriptionRuntime.unregisterProducerStream(room.id, removed.producerId);
        }
      }
    }
  }

}

function countActivePublishers(channel) {
  if (!channel?.producers) return 0;
  let count = 0;
  for (const [producerId, producerInfo] of channel.producers) {
    const hasLiveClient = producerInfo.clientId && clients.has(producerInfo.clientId);
    const isOpen = producerInfo.producer && !producerInfo.producer.closed;
    if (hasLiveClient && isOpen) {
      count++;
    }
  }
  return count;
}

// Notify admins about channel updates
function notifyAdmins(channelId, source = 'main') {
  const roomInfo = findRoomForChannel(channelId);
  if (!roomInfo) return;
  if (adminClients.size === 0) return;

  // Get current stats for this channel
  let channelStats;
  if (source === 'main' && channels.has(channelId)) {
    const ch = channels.get(channelId);
    // Count unique listeners (by clientId) to match what publishers see
    const uniqueListeners = new Set();
    if (ch.consumers) {
      for (const [consumerId, consumer] of ch.consumers) {
        if (consumer.clientId) {
          uniqueListeners.add(consumer.clientId);
        }
      }
    }
    channelStats = {
      publishers: countActivePublishers(ch),
      subscribers: uniqueListeners.size
    };
  } else {
    channelStats = { publishers: 0, subscribers: 0 };
  }

  // Use short channel name for the update (frontend expects "English", not "sjh2:English")
  const shortChannelName = getShortChannelName(channelId);

  const update = {
    type: 'channel-update',
    roomSlug: roomInfo.slug,
    channelName: shortChannelName,
    publishers: channelStats.publishers,
    subscribers: channelStats.subscribers
  };

  for (const [socket, session] of adminClients) {
    if (!canAccessRoom(session, roomInfo.slug)) continue;
    try {
      socket.send(JSON.stringify(update));
    } catch (e) {
      fastify.log.error(`Failed to send update to admin: ${e.message}`);
    }
  }
}

// Notify publishers in a channel about listener count changes
function notifyPublishersListenerCount(channelId) {
  const channel = channels.get(channelId);
  if (!channel) return;

  // Count unique listeners (consumers with unique clientIds)
  const uniqueListeners = new Set();
  for (const [consumerId, consumer] of channel.consumers) {
    if (consumer.clientId) {
      uniqueListeners.add(consumer.clientId);
    }
  }
  const listenerCount = uniqueListeners.size;

  // Notify all publishers in this channel
  for (const [producerId, producerInfo] of channel.producers) {
    if (producerInfo.clientId && clients.has(producerInfo.clientId)) {
      const publisherClient = clients.get(producerInfo.clientId);
      try {
        publisherClient.socket.send(JSON.stringify({
          action: 'listener-count',
          data: { count: listenerCount, channelId }
        }));
      } catch (e) {
        // Client may have disconnected
      }
    }
  }
}

// Helper to create WebRTC transport
async function createWebRtcTransport() {
  const transport = await router.createWebRtcTransport({
    listenIps: [
      { ip: mediasoupConfig.listenIp, announcedIp: mediasoupConfig.announcedIp }
    ],
    enableUdp: true,
    enableTcp: true,
    preferUdp: true
  });

  // Log transport creation
  fastify.log.info(`Transport created with id ${transport.id}`);

  // Monitor transport
  transport.on('icestatechange', (iceState) => {
    fastify.log.info(`Transport ICE state changed to ${iceState}`);
  });

  transport.on('dtlsstatechange', (dtlsState) => {
    fastify.log.info(`Transport DTLS state changed to ${dtlsState}`);
    if (dtlsState === 'closed') {
      transport.close();
    }
  });

  transport.on('close', () => {
    fastify.log.info(`Transport closed`);
  });

  return {
    transport,
    params: {
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters
    }
  };
}

// WebSocket route handler - extracted as a plugin for reuse
async function registerMainWsRoutes(fastify) {
  fastify.get('/ws', { websocket: true }, (connection, req) => {
    const clientId = uuidv4();
    const session = currentSession(req);
    const wsPublisher = req.query?.token ? verifyPublisherToken(req.query.token) : null;
    fastify.log.info(`New connection: ${clientId}`);

    // Store client info
    const clientInfo = {
      id: clientId,
      socket: connection,  // In newer versions, connection is the socket
      isAdmin: false,
      isPublisher: false,
      isListener: false,
      channelId: null,
      displayName: null,
      publisherId: null,
      transport: null,
      producer: null,
      consumers: [],
      rtpCapabilities: null
    };

    // Add to clients map
    clients.set(clientId, clientInfo);

    connection.on('message', async (message) => {
      let payload;
      try {
        payload = JSON.parse(message.toString());
      } catch (e) {
        fastify.log.error('Invalid JSON', e);
        return;
      }

      const { action, data } = payload;
      fastify.log.info(`Received action: ${action} from ${clientId}`);

      if (typeof action === 'string' && action.startsWith('admin-') && session?.role !== 'admin') {
        connection.send(JSON.stringify({ action: 'error', data: { message: 'Admin sign in required' } }));
        return;
      }

      switch (action) {
        case 'get-rtpCapabilities':
          connection.send(JSON.stringify({
            action: 'rtpCapabilities',
            data: router.rtpCapabilities
          }));
          break;

        case 'get-channels':
          connection.send(JSON.stringify({
            action: 'channel-list',
            data: Array.from(channels.keys())
          }));
          break;

        case 'admin-create-channel':
          if (!data.channelId || typeof data.channelId !== 'string') {
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'Invalid channel ID' }
            }));
            break;
          }

          // Create new channel
          channels.set(data.channelId, {
            producers: new Map(),
            consumers: new Map()
          });

          clientInfo.isAdmin = true;
          connection.send(JSON.stringify({
            action: 'channel-created',
            data: { channelId: data.channelId }
          }));

          // Broadcast updated channel list
          broadcastChannelList();
          break;

        case 'admin-delete-channel':
          if (!data.channelId || !channels.has(data.channelId)) {
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'Channel does not exist' }
            }));
            break;
          }

          const channel = channels.get(data.channelId);

          // Close all producer transports
          for (const [prodId, prodInfo] of channel.producers) {
            if (prodInfo.transport) {
              prodInfo.transport.close();
            }
            if (prodInfo.producer) {
              prodInfo.producer.close();
            }
          }

          // Close all consumer transports
          for (const [consumerId, consumer] of channel.consumers) {
            if (consumer.transport) {
              consumer.transport.close();
            }

            // Notify listener about forced disconnect
            if (consumer.clientId && clients.has(consumer.clientId)) {
              const listenerClient = clients.get(consumer.clientId);
              // In newer versions of fastify-websocket, the connection is the socket
              listenerClient.socket.send(JSON.stringify({
                action: 'forced-disconnect',
                data: { reason: 'Channel deleted by admin' }
              }));
            }
          }

          // Remove channel
          channels.delete(data.channelId);

          clientInfo.isAdmin = true;
          connection.send(JSON.stringify({
            action: 'channel-deleted',
            data: { channelId: data.channelId }
          }));

          // Broadcast updated channel list
          broadcastChannelList();
          break;

        case 'admin-get-channels-subscribers':
          const channelsData = {};

          for (const [channelId, channel] of channels.entries()) {
            channelsData[channelId] = Array.from(channel.consumers.entries()).map(([id, consumer]) => ({
              id,
              name: consumer.displayName
            }));
          }

          clientInfo.isAdmin = true;
          connection.send(JSON.stringify({
            action: 'channels-subscribers',
            data: channelsData
          }));
          break;

        case 'admin-remove-subscriber':
          if (!data.channelId || !data.consumerId ||
            !channels.has(data.channelId) ||
            !channels.get(data.channelId).consumers.has(data.consumerId)) {
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'Invalid channel or consumer ID' }
            }));
            break;
          }

          const targetChannel = channels.get(data.channelId);
          const consumer = targetChannel.consumers.get(data.consumerId);

          // Close consumer transport
          if (consumer.transport) {
            consumer.transport.close();
          }

          // Notify listener about forced disconnect
          if (consumer.clientId && clients.has(consumer.clientId)) {
            const listenerClient = clients.get(consumer.clientId);
            // In newer versions of fastify-websocket, the connection is the socket directly
            listenerClient.socket.send(JSON.stringify({
              action: 'forced-disconnect',
              data: { reason: 'Removed by admin' }
            }));
          }

          // Remove consumer from channel
          targetChannel.consumers.delete(data.consumerId);

          clientInfo.isAdmin = true;
          connection.send(JSON.stringify({
            action: 'subscriber-removed',
            data: {
              channelId: data.channelId,
              consumerId: data.consumerId
            }
          }));
          break;

        case 'admin-get-publishers':
          const publishers = [];
          for (const [id, c] of clients.entries()) {
            if (c.isPublisher) {
              publishers.push({ id, channelId: c.channelId });
            }
          }

          clientInfo.isAdmin = true;
          connection.send(JSON.stringify({
            action: 'publishers-list',
            data: publishers
          }));
          break;

        case 'admin-change-publisher-channel':
          if (!data.publisherId || !data.newChannelId ||
            !clients.has(data.publisherId) ||
            !channels.has(data.newChannelId)) {
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'Invalid publisher or channel ID' }
            }));
            break;
          }

          const publisherClient = clients.get(data.publisherId);
          if (!publisherClient.isPublisher) {
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'Target client is not a publisher' }
            }));
            break;
          }

          if (publisherClient.channelId === data.newChannelId) {
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'Publisher already in that channel' }
            }));
            break;
          }

          const oldChannelId = publisherClient.channelId;
          const oldChannel = channels.get(oldChannelId);
          const newChannel = channels.get(data.newChannelId);

          if (publisherClient.producer) {
            const { id: prodId, producer } = publisherClient.producer;

            // Remove consumers of this producer from old channel
            for (const [consumerId, consumer] of oldChannel.consumers) {
              if (consumer.producerId === prodId) {
                if (consumer.consumer) consumer.consumer.close();
                oldChannel.consumers.delete(consumerId);

                if (consumer.clientId && clients.has(consumer.clientId)) {
                  const listener = clients.get(consumer.clientId);
                  listener.consumers = listener.consumers.filter(c => c.id !== consumerId);
                  listener.socket.send(JSON.stringify({ action: 'producer-stopped', data: { producerId: prodId } }));
                }
              }
            }

            // Move producer map entry
            oldChannel.producers.delete(prodId);
            newChannel.producers.set(prodId, { transport: publisherClient.transport, producer, clientId: data.publisherId });

            // Create consumers for listeners in the new channel
            for (const [otherId, otherClient] of clients.entries()) {
              if (otherClient.isListener && otherClient.channelId === data.newChannelId && otherClient.transport && otherClient.rtpCapabilities) {
                if (router.canConsume({ producerId: producer.id, rtpCapabilities: otherClient.rtpCapabilities })) {
                  const newConsumer = await otherClient.transport.consume({ producerId: producer.id, rtpCapabilities: otherClient.rtpCapabilities, paused: false });
                  const newConsumerId = uuidv4();
                  otherClient.consumers.push({ id: newConsumerId, consumer: newConsumer, producerId: prodId });
                  newChannel.consumers.set(newConsumerId, { transport: otherClient.transport, consumer: newConsumer, clientId: otherId, displayName: otherClient.displayName, producerId: prodId });

                  otherClient.socket.send(JSON.stringify({
                    action: 'consumer-created',
                    data: [{ id: newConsumerId, producerId: prodId, kind: newConsumer.kind, rtpParameters: newConsumer.rtpParameters }]
                  }));
                }
              }
            }
          }

          publisherClient.channelId = data.newChannelId;

          connection.send(JSON.stringify({
            action: 'publisher-channel-changed',
            data: { publisherId: data.publisherId, newChannelId: data.newChannelId }
          }));

          if (clients.has(data.publisherId)) {
            const pubSocket = clients.get(data.publisherId).socket;
            pubSocket.send(JSON.stringify({ action: 'admin-channel-changed', data: { channelId: data.newChannelId } }));
          }

          // Broadcast updated channel list
          broadcastChannelList();
          break;

        case 'create-publisher-transport':
          {
            const publisherId = Number(data.publisherId);
            const publisher = publisherId && getDatabase().prepare('SELECT id, room_id, name, channel_name FROM publishers WHERE id = ?').get(publisherId);
            const room = publisher && getRoomById(publisher.room_id);
            const permitted = room && data.channelId === `${room.slug}:${publisher.channel_name}` &&
              ((wsPublisher && wsPublisher.id === publisher.id) ||
               canAccessRoom(session, room.slug));
            if (!permitted) {
              connection.send(JSON.stringify({ action: 'error', data: { message: 'Publisher access denied' } }));
              break;
            }
            data.publisherName = publisher.name;
          }
          if (!data.channelId) {
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'Channel ID required' }
            }));
            break;
          }

          // Auto-create channel if it doesn't exist
          if (!channels.has(data.channelId)) {
            channels.set(data.channelId, {
              producers: new Map(),
              consumers: new Map()
            });
            fastify.log.info(`Auto-created channel: ${data.channelId}`);
            broadcastChannelList();
          }

          const publisherChannel = channels.get(data.channelId);

          // Create transport
          const { transport, params } = await createWebRtcTransport();

          // Store transport and publisher name (for recording)
          clientInfo.transport = transport;
          clientInfo.isPublisher = true;
          clientInfo.channelId = data.channelId;
          clientInfo.publisherName = data.publisherName || null;
          clientInfo.publisherId = data.publisherId || null;



          connection.send(JSON.stringify({
            action: 'publisher-transport-created',
            data: params
          }));
          break;

        case 'connect-publisher-transport':
          if (!clientInfo.transport || !clientInfo.isPublisher || !clientInfo.channelId) {
            fastify.log.warn(`Client ${clientId} attempted to connect publisher transport without proper setup`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'No publisher transport created' }
            }));
            break;
          }

          try {
            fastify.log.info(`Connecting publisher transport for client ${clientId}`);
            await clientInfo.transport.connect({ dtlsParameters: data.dtlsParameters });

            fastify.log.info(`Publisher transport connected successfully for client ${clientId}`);
            connection.send(JSON.stringify({
              action: 'publisher-transport-connected',
              data: { connected: true, transportId: clientInfo.transport.id }
            }));
          } catch (error) {
            fastify.log.error(`Error connecting publisher transport: ${error.message}`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: `Error connecting transport: ${error.message}` }
            }));
          }
          break;

        case 'produce-audio':
          if (!clientInfo.transport || !clientInfo.isPublisher || !clientInfo.channelId) {
            fastify.log.warn(`Client ${clientId} attempted to produce audio without proper transport setup`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'No publisher transport connected' }
            }));
            break;
          }

          try {
            fastify.log.info(`Creating audio producer for client ${clientId}`);

            // Create producer
            const producer = await clientInfo.transport.produce({
              kind: 'audio',
              rtpParameters: data.rtpParameters
            });

            // Set up producer event handlers
            producer.on('transportclose', () => {
              fastify.log.info(`Producer transport closed for producer ${producer.id}`);
              producer.close();
            });

            producer.on('score', (score) => {
              fastify.log.debug(`Producer score update for ${producer.id}:`, score);
            });

            // Store producer with name for recording
            const publishChannel = channels.get(clientInfo.channelId);
            if (!publishChannel) {
              throw new Error(`Channel ${clientInfo.channelId} does not exist`);
            }

            // De-duplicate stale producer(s) from the same publisher identity.
            // This prevents publisher count inflation on refresh/reconnect.
            const removedProducers = removeProducersForPublisher(publishChannel, {
              clientId,
              publisherId: clientInfo.publisherId
            });
            if (removedProducers.length > 0) {
              fastify.log.info(`Removed ${removedProducers.length} stale producer(s) before creating new producer for client ${clientId}`);
              await cleanupProducerSideEffects(clientInfo.channelId, removedProducers);
            }

            const producerId = uuidv4();
            clientInfo.producer = { id: producerId, producer };
            const producerInfo = {
              transport: clientInfo.transport,
              producer,
              clientId,
              publisherId: clientInfo.publisherId,
              name: clientInfo.publisherName || `producer_${Date.now()}`
            };
            publishChannel.producers.set(producerId, producerInfo);

            fastify.log.info(`Audio producer created successfully with id ${producer.id}`);
            connection.send(JSON.stringify({
              action: 'produced',
              data: { id: producerId }
            }));

            // Notify all clients that the channel list has changed
            broadcastChannelList();

            // Notify admins about the new publisher
            notifyAdmins(clientInfo.channelId);

            // Check if recording is active for this room and add producer if so
            const channelParts = clientInfo.channelId.split(':');
            if (channelParts.length >= 2) {
              const roomSlug = channelParts[0];
              const channelName = channelParts.slice(1).join(':');
              const room = getRoomBySlug(roomSlug);
              if (room && isRecording(room.id)) {
                try {
                  const trackInfo = await addProducerToRecording(room.id, producerId, channelName, producerInfo);
                  if (transcriptionRuntime && trackInfo && transcriptionRuntime.getRoomSession(room.id)) {
                    await transcriptionRuntime.registerProducerStream(room.id, trackInfo);
                  }
                  fastify.log.info(`Added producer ${producerId} to active recording for room ${roomSlug}`);
                } catch (err) {
                  fastify.log.error(`Failed to add producer to recording: ${err.message}`);
                }
              }

            }

            // Create consumers for existing listeners in the same channel
            for (const [otherId, otherClient] of clients) {
              if (
                otherClient.isListener &&
                otherClient.channelId === clientInfo.channelId &&
                otherClient.transport &&
                otherClient.rtpCapabilities
              ) {
                try {
                  if (
                    router.canConsume({
                      producerId: producer.id,
                      rtpCapabilities: otherClient.rtpCapabilities
                    })
                  ) {
                    const newConsumer = await otherClient.transport.consume({
                      producerId: producer.id,
                      rtpCapabilities: otherClient.rtpCapabilities,
                      paused: false
                    });
                    const newConsumerId = uuidv4();
                    otherClient.consumers.push({
                      id: newConsumerId,
                      consumer: newConsumer,
                      producerId
                    });
                    publishChannel.consumers.set(newConsumerId, {
                      transport: otherClient.transport,
                      consumer: newConsumer,
                      clientId: otherId,
                      displayName: otherClient.displayName,
                      producerId
                    });
                    otherClient.socket.send(
                      JSON.stringify({
                        action: 'consumer-created',
                        data: {
                          id: newConsumerId,
                          producerId,
                          kind: newConsumer.kind,
                          rtpParameters: newConsumer.rtpParameters
                        }
                      })
                    );
                  }
                } catch (err) {
                  fastify.log.error(
                    `Error creating consumer for listener ${otherId}: ${err.message}`
                  );
                }
              }
            }

            // Send listener count after consumers are created for existing listeners
            notifyPublishersListenerCount(clientInfo.channelId);
          } catch (error) {
            fastify.log.error(`Error creating producer: ${error.message}`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: `Error creating producer: ${error.message}` }
            }));
          }
          break;

        case 'create-listener-transport':
          fastify.log.info(`Client ${clientId} requesting listener transport for channel ${data.channelId}`);

          if (!data.channelId) {
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'Channel ID required' }
            }));
            break;
          }

          // Auto-create channel if it doesn't exist (listener will wait for publisher)
          if (!channels.has(data.channelId)) {
            channels.set(data.channelId, {
              producers: new Map(),
              consumers: new Map()
            });
            fastify.log.info(`Auto-created channel for listener: ${data.channelId}`);
            broadcastChannelList();
          }

          const listenerChannel = channels.get(data.channelId);

          try {
            // Create transport
            fastify.log.info(`Creating listener transport for client ${clientId}`);
            const listenerTransport = await createWebRtcTransport();

            // Store transport
            clientInfo.transport = listenerTransport.transport;
            clientInfo.isListener = true;
            clientInfo.channelId = data.channelId;
            clientInfo.displayName = data.displayName || 'Anonymous';

            fastify.log.info(`Listener transport created for client ${clientId} with id ${listenerTransport.transport.id}`);
            connection.send(JSON.stringify({
              action: 'listener-transport-created',
              data: listenerTransport.params
            }));
          } catch (error) {
            fastify.log.error(`Error creating listener transport: ${error.message}`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: `Error creating listener transport: ${error.message}` }
            }));
          }
          break;

        case 'connect-listener-transport':
          if (!clientInfo.transport || !clientInfo.isListener || !clientInfo.channelId) {
            fastify.log.warn(`Client ${clientId} attempted to connect listener transport without proper setup`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'No listener transport created' }
            }));
            break;
          }

          try {
            fastify.log.info(`Connecting listener transport for client ${clientId}`);
            await clientInfo.transport.connect({ dtlsParameters: data.dtlsParameters });

            fastify.log.info(`Listener transport connected successfully for client ${clientId}`);
            connection.send(JSON.stringify({
              action: 'listener-transport-connected',
              data: {
                connected: true,
                channelId: clientInfo.channelId,
                transportId: clientInfo.transport.id
              }
            }));
          } catch (error) {
            fastify.log.error(`Error connecting listener transport: ${error.message}`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: `Error connecting transport: ${error.message}` }
            }));
          }
          break;

        case 'consume-audio':
          fastify.log.info(`Consume audio request from client ${clientId}`);

          if (!clientInfo.transport || !clientInfo.isListener || !clientInfo.channelId) {
            fastify.log.warn(`Client ${clientId} has no valid transport or is not a listener`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'No listener transport connected' }
            }));
            break;
          }

          const consumerChannel = channels.get(clientInfo.channelId);
          fastify.log.info(`Client ${clientId} requesting to consume from channel ${clientInfo.channelId}`);

          if (!consumerChannel) {
            fastify.log.warn(`Channel ${clientInfo.channelId} no longer exists`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: 'Channel no longer exists' }
            }));
            break;
          }

          if (consumerChannel.producers.size === 0) {
            fastify.log.info(`Listener ${clientId} waiting for publisher in channel ${clientInfo.channelId}`);
            clientInfo.rtpCapabilities = data.rtpCapabilities;
            connection.send(JSON.stringify({ action: 'waiting-for-publisher' }));
            break;
          }

          try {
            clientInfo.rtpCapabilities = data.rtpCapabilities;
            const consumersData = [];

            for (const [prodId, prodInfo] of consumerChannel.producers) {
              if (prodInfo.producer.closed) continue;

              if (!router.canConsume({ producerId: prodInfo.producer.id, rtpCapabilities: data.rtpCapabilities })) {
                fastify.log.warn(`Client ${clientId} cannot consume producer ${prodId} due to RTP capabilities mismatch`);
                continue;
              }

              const consumerObj = await clientInfo.transport.consume({
                producerId: prodInfo.producer.id,
                rtpCapabilities: data.rtpCapabilities,
                paused: false
              });

              const consumerId = uuidv4();
              clientInfo.consumers.push({ id: consumerId, consumer: consumerObj, producerId: prodId });
              consumerChannel.consumers.set(consumerId, {
                transport: clientInfo.transport,
                consumer: consumerObj,
                clientId,
                displayName: clientInfo.displayName,
                producerId: prodId
              });

              consumersData.push({
                id: consumerId,
                producerId: prodId,
                kind: consumerObj.kind,
                rtpParameters: consumerObj.rtpParameters
              });
            }

            connection.send(JSON.stringify({
              action: 'consumer-created',
              data: consumersData
            }));
            fastify.log.info(`Created ${consumersData.length} consumers for listener ${clientId}`);

            // Notify admins about the new subscriber
            if (consumersData.length > 0) {
              notifyAdmins(clientInfo.channelId);
              notifyPublishersListenerCount(clientInfo.channelId);
            }
          } catch (error) {
            fastify.log.error(`Error creating consumer for client ${clientId}: ${error.message}`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: `Error creating consumer: ${error.message}` }
            }));
          }
          break;

        case 'stop-broadcasting':
          fastify.log.info(`Client ${clientId} stopping broadcasting in channel ${data.channelId}`);

          if (!clientInfo.isPublisher || clientInfo.channelId !== data.channelId) {
            connection.send(JSON.stringify({ action: 'error', data: { message: 'Publisher channel mismatch' } }));
            break;
          }

          if (!data.channelId || !channels.has(data.channelId)) {
            fastify.log.warn(`Channel ${data.channelId} does not exist`);
            break;
          }

          const stopBroadcastChannel = channels.get(data.channelId);

          try {
            fastify.log.info(`Cleaning up publisher resources for channel ${data.channelId}`);

            if (clientInfo.isPublisher && clientInfo.producer) {
              const { id: prodId, producer } = clientInfo.producer;
              if (producer) {
                try {
                  producer.close();
                } catch (error) {
                  fastify.log.error(`Error closing producer: ${error.message}`);
                }
              }

              if (clientInfo.transport) {
                try {
                  clientInfo.transport.close();
                } catch { }
              }

              stopBroadcastChannel.producers.delete(prodId);

              // Stop recording for this producer if recording is active
              const stopChannelParts = data.channelId.split(':');
              if (stopChannelParts.length >= 2) {
                const stopRoomSlug = stopChannelParts[0];
                const stopRoom = getRoomBySlug(stopRoomSlug);
                if (stopRoom && isRecording(stopRoom.id)) {
                  removeProducerFromRecording(stopRoom.id, prodId).catch(err => {
                    fastify.log.error(`Failed to remove producer from recording: ${err.message}`);
                  });
                  if (transcriptionRuntime && transcriptionRuntime.getRoomSession(stopRoom.id)) {
                    transcriptionRuntime.unregisterProducerStream(stopRoom.id, prodId);
                  }
                }
              }

              // Remove related consumers
              for (const [consumerId, consumer] of stopBroadcastChannel.consumers) {
                if (consumer.producerId === prodId) {
                  if (consumer.consumer) consumer.consumer.close();
                  stopBroadcastChannel.consumers.delete(consumerId);
                  if (consumer.clientId && clients.has(consumer.clientId)) {
                    const listenerClient = clients.get(consumer.clientId);
                    listenerClient.consumers = listenerClient.consumers.filter(c => c.id !== consumerId);
                    listenerClient.socket.send(JSON.stringify({ action: 'producer-stopped', data: { producerId: prodId } }));
                  }
                }
              }

              clientInfo.isPublisher = false;
              clientInfo.producer = null;
              clientInfo.transport = null;
            }

            // Notify all clients that the channel list has changed
            broadcastChannelList();

            // Notify admins about the publisher leaving
            notifyAdmins(data.channelId);

            // Send confirmation to the client
            connection.send(JSON.stringify({
              action: 'broadcasting-stopped',
              data: { channelId: data.channelId }
            }));

            fastify.log.info(`Publisher resources cleaned up for channel ${data.channelId}`);
          } catch (error) {
            fastify.log.error(`Error cleaning up publisher resources: ${error.message}`);
            connection.send(JSON.stringify({
              action: 'error',
              data: { message: `Error stopping broadcast: ${error.message}` }
            }));
          }
          break;

        case 'leave-channel':
          fastify.log.info(`Client ${clientId} leaving channel`);

          if (clientInfo.isListener && clientInfo.channelId && channels.has(clientInfo.channelId)) {
            const channel = channels.get(clientInfo.channelId);
            fastify.log.info(`Removing listener from channel ${clientInfo.channelId}`);

            // Remove all consumers for this listener
            for (const [consumerId, consumer] of channel.consumers) {
              if (consumer.clientId === clientId) {
                if (consumer.consumer) {
                  try { consumer.consumer.close(); } catch { }
                }
                channel.consumers.delete(consumerId);
              }
            }

            if (clientInfo.transport) {
              try { clientInfo.transport.close(); } catch { }
            }

            clientInfo.consumers = [];

            // Notify admins about the subscriber leaving
            notifyAdmins(clientInfo.channelId);
            notifyPublishersListenerCount(clientInfo.channelId);

            // Reset client info
            clientInfo.isListener = false;
            clientInfo.channelId = null;
            clientInfo.transport = null;
            clientInfo.consumers = [];
          }
          break;

        default:
          fastify.log.warn('Unknown action', action);
      }
    });

    // Handle WebSocket connection close
    connection.on('close', () => {
      fastify.log.info(`Connection closed: ${clientId}`);

      // Clean up resources
      if (clientInfo.transport) {
        clientInfo.transport.close();
      }

      if (clientInfo.isPublisher && clientInfo.channelId && channels.has(clientInfo.channelId)) {
        const channel = channels.get(clientInfo.channelId);

        if (clientInfo.producer) {
          const { id: prodId, producer } = clientInfo.producer;
          if (producer) {
            try { producer.close(); } catch { }
          }
          channel.producers.delete(prodId);

          // Stop recording for this producer if recording is active
          const closeChannelParts = clientInfo.channelId.split(':');
          if (closeChannelParts.length >= 2) {
            const closeRoomSlug = closeChannelParts[0];
            const closeRoom = getRoomBySlug(closeRoomSlug);
            if (closeRoom && isRecording(closeRoom.id)) {
              removeProducerFromRecording(closeRoom.id, prodId).catch(err => {
                fastify.log.error(`Failed to remove producer from recording on disconnect: ${err.message}`);
              });
              if (transcriptionRuntime && transcriptionRuntime.getRoomSession(closeRoom.id)) {
                transcriptionRuntime.unregisterProducerStream(closeRoom.id, prodId);
              }
            }

          }

          for (const [consumerId, consumer] of channel.consumers) {
            if (consumer.producerId === prodId) {
              if (consumer.consumer) {
                try { consumer.consumer.close(); } catch { }
              }
              if (consumer.clientId && clients.has(consumer.clientId)) {
                const listenerClient = clients.get(consumer.clientId);
                listenerClient.consumers = listenerClient.consumers.filter(c => c.id !== consumerId);
                listenerClient.socket.send(JSON.stringify({ action: 'producer-stopped', data: { producerId: prodId } }));
              }
              channel.consumers.delete(consumerId);
            }
          }
        }

        // Notify admins about the publisher disconnect
        notifyAdmins(clientInfo.channelId);
        // Notify remaining publishers about updated listener count
        notifyPublishersListenerCount(clientInfo.channelId);
      }

      if (clientInfo.isListener && clientInfo.channelId && channels.has(clientInfo.channelId)) {
        const channel = channels.get(clientInfo.channelId);

        // Remove consumer from channel
        for (const [consumerId, consumer] of channel.consumers) {
          if (consumer.clientId === clientId) {
            if (consumer.consumer) {
              try { consumer.consumer.close(); } catch { }
            }
            channel.consumers.delete(consumerId);
          }
        }
        clientInfo.consumers = [];

        // Notify admins about the listener disconnect
        notifyAdmins(clientInfo.channelId);
        notifyPublishersListenerCount(clientInfo.channelId);
      }

      // Remove client from clients map
      clients.delete(clientId);
    });
  });
}

// Room-based WebSocket endpoints
async function registerRoomWsRoutes(fastify) {
  // Listener endpoint: /ws/room/:slug/listen
  fastify.get('/ws/room/:slug/listen', { websocket: true }, (connection, req) => {
    const { slug } = req.params;
    const clientId = uuidv4();

    fastify.log.info(`New listener connection for room: ${slug}, client: ${clientId}`);

    // Verify room exists
    const room = getRoomBySlug(slug);

    if (!room) {
      fastify.log.warn(`Room not found: ${slug}`);
      connection.send(JSON.stringify({
        type: 'error',
        data: { message: 'Room not found' }
      }));
      connection.close();
      return;
    }

    const iceServers = DEFAULT_ICE_SERVERS;

    // Get available channels for this room
    const channels = getRoomLanguages(room.id);

    // Prepare configuration message with channels
    const config = {
      type: 'config',
      data: {
        iceServers: iceServers,
        channels: channels,
        roomSlug: slug
      }
    };

    // Handle messages (WebRTC signaling relay)
    connection.on('message', async (message) => {
      try {
        const payload = JSON.parse(message.toString());

        if (payload.type === 'get-config') {
          // Client requests config after handlers are ready (fixes iOS Safari timing issue)
          connection.send(JSON.stringify(config));
          fastify.log.info(`Config sent to listener ${clientId} for room ${slug}, channels: ${channels.join(', ')}`);
        } else if (payload.type === 'webrtc_signal') {
          // In a full implementation, this would relay to the SFU
          // For now, we just log it
          fastify.log.info(`WebRTC signal from listener ${clientId}: ${payload.data.payload.type}`);
        }
      } catch (e) {
        fastify.log.error(`Invalid message from listener ${clientId}: ${e.message}`);
      }
    });

    connection.on('close', () => {
      fastify.log.info(`Listener ${clientId} disconnected from room ${slug}`);
    });
  });

  // Publisher endpoint: /ws/room/:slug/publish?token=xxx
  fastify.get('/ws/room/:slug/publish', { websocket: true }, (connection, req) => {
    const { slug } = req.params;
    const token = req.query.token;
    const clientId = uuidv4();

    fastify.log.info(`New publisher connection for room: ${slug}, client: ${clientId}`);

    // Existing token links remain valid; the studio uses a room session and publisher ID.
    if (!token && !req.query.publisherId) {
      fastify.log.warn(`Missing publisher credentials for room ${slug}`);
      connection.send(JSON.stringify({
        type: 'error',
        data: { message: 'Sign in to the studio or use a publisher link' }
      }));
      connection.close();
      return;
    }

    // Verify publisher token
    const publisher = token ? verifyPublisherToken(token) : getPublisherById(Number(req.query.publisherId));

    if (!publisher || (!token && !canAccessRoom(currentSession(req), slug))) {
      fastify.log.warn(`Invalid token for publisher connection to room ${slug}`);
      connection.send(JSON.stringify({
        type: 'error',
        data: { message: 'Invalid token' }
      }));
      connection.close();
      return;
    }

    // Verify room exists and matches publisher's room
    const room = getRoomBySlug(slug);

    if (!room) {
      fastify.log.warn(`Room not found: ${slug}`);
      connection.send(JSON.stringify({
        type: 'error',
        data: { message: 'Room not found' }
      }));
      connection.close();
      return;
    }

    if (room.id !== publisher.room_id) {
      fastify.log.warn(`Publisher ${publisher.id} attempted to join wrong room ${slug}`);
      connection.send(JSON.stringify({
        type: 'error',
        data: { message: 'Token not valid for this room' }
      }));
      connection.close();
      return;
    }

    roomPublisherClients.set(publisher.id, {
      socket: connection,
      publisherId: publisher.id,
      publisherName: publisher.name,
      roomSlug: slug,
      roomId: room.id
    });

    const iceServers = DEFAULT_ICE_SERVERS;
    const transcriptionStatus = transcriptionRuntime ? transcriptionRuntime.getRoomTranscriptionStatus(room.id) : null;

    const channelsForRoom = getRoomLanguages(room.id);

    // Prepare configuration message with channel name
    const config = {
      type: 'config',
      data: {
        iceServers: iceServers,
        channels: channelsForRoom,
        channelName: publisher.channel_name,
        publisherId: publisher.id,
        isRecording: isRecording(room.id),
        transcriptionActive: Boolean(transcriptionStatus),
        transcriptionSessionId: transcriptionStatus?.transcriptionSessionId || null,
        eventName: getRecordingStatus(room.id)?.eventName || transcriptionStatus?.eventName || null,
        sidecarMode: transcriptionStatus?.sidecarMode || null,
        sidecarInstanceCount: transcriptionStatus?.sidecarInstanceCount || 0,
        sidecarCapacity: transcriptionStatus?.sidecarCapacity || null,
        sidecarOverflow: Boolean(transcriptionStatus?.sidecarOverflow)
      }
    };

    // Handle messages (WebRTC signaling relay)
    connection.on('message', async (message) => {
      try {
        if (!token && !canAccessRoom(currentSession(req), slug)) {
          connection.close(1008, 'Room session expired');
          return;
        }
        const payload = JSON.parse(message.toString());

        if (payload.type === 'get-config') {
          // Client requests config after handlers are ready (fixes iOS Safari timing issue)
          connection.send(JSON.stringify(config));
          fastify.log.info(`Config sent to publisher ${clientId} (${publisher.name}) for room ${slug}, channel: ${publisher.channel_name}`);
        } else if (payload.type === 'publisher-chat-history-request') {
          connection.send(JSON.stringify({
            type: 'publisher-chat-history',
            data: {
              messages: getPublisherChatHistory(publisher.id)
            }
          }));
        } else if (payload.type === 'publisher-chat-send') {
          const text = typeof payload?.data?.text === 'string' ? payload.data.text.trim() : '';
          if (!text) return;
          const chatMessage = {
            id: uuidv4(),
            roomSlug: slug,
            publisherId: publisher.id,
            publisherName: publisher.name,
            sender: 'publisher',
            text: text.slice(0, 1000),
            timestamp: new Date().toISOString()
          };
          pushPublisherChatMessage(publisher.id, chatMessage);
          connection.send(JSON.stringify({
            type: 'publisher-chat-message',
            data: chatMessage
          }));
          broadcastAdminMessage({
            type: 'publisher-chat-message',
            data: chatMessage
          });
        } else if (payload.type === 'room-chat-history-request') {
          connection.send(JSON.stringify({
            type: 'room-chat-history',
            data: { roomSlug: slug, messages: visibleRoomChatHistory(slug, { role: 'publisher', publisherId: publisher.id }) }
          }));
        } else if (payload.type === 'room-chat-send') {
          sendRoomChatMessage({
            roomSlug: slug,
            scope: payload?.data?.scope,
            text: payload?.data?.text,
            sender: 'publisher',
            senderName: publisher.name,
            senderPublisherId: publisher.id
          });
        } else if (payload.type === 'webrtc_signal') {
          // In a full implementation, this would relay to the SFU
          // For now, we just log it
          fastify.log.info(`WebRTC signal from publisher ${clientId}: ${payload.data.payload.type}`);
        }
      } catch (e) {
        fastify.log.error(`Invalid message from publisher ${clientId}: ${e.message}`);
      }
    });

    connection.on('close', () => {
      fastify.log.info(`Publisher ${clientId} (${publisher.name}) disconnected from room ${slug}`);
      if (roomPublisherClients.get(publisher.id)?.socket === connection) {
        roomPublisherClients.delete(publisher.id);
      }
    });
  });
}

// Admin WebSocket endpoint
async function registerAdminWsRoutes(fastify) {
  // Owner and room co-hosts receive live updates scoped to their access.
  fastify.get('/ws/admin', { websocket: true }, (connection, req) => {
    const session = currentSession(req);
    if (!session) {
      connection.close(1008, 'Sign in required');
      return;
    }
    fastify.log.info('Admin WebSocket connected');

    adminClients.set(connection, session);

    // Send initial channel stats
    const stats = session.role === 'admin' ? getAllChannelStats() : { [session.roomSlug]: getAllChannelStats()[session.roomSlug] || {} };
    connection.send(JSON.stringify({
      type: 'channel-stats',
      stats
    }));

    // Send initial recording status for all rooms
    const recordingStats = session.role === 'admin' ? getAllRecordingStatus() : { [session.roomSlug]: getAllRecordingStatus()[session.roomSlug] || {} };
    connection.send(JSON.stringify({
      type: 'recording-stats',
      stats: recordingStats
    }));

    connection.on('message', async (message) => {
      try {
        if (!currentSession(req)) {
          connection.close(1008, 'Session expired');
          return;
        }
        const payload = JSON.parse(message.toString());

        if (payload.type === 'refresh') {
          // Send updated stats
          const stats = session.role === 'admin' ? getAllChannelStats() : { [session.roomSlug]: getAllChannelStats()[session.roomSlug] || {} };
          connection.send(JSON.stringify({
            type: 'channel-stats',
            stats
          }));
          // Also send recording status
          const recordingStats = session.role === 'admin' ? getAllRecordingStatus() : { [session.roomSlug]: getAllRecordingStatus()[session.roomSlug] || {} };
          connection.send(JSON.stringify({
            type: 'recording-stats',
            stats: recordingStats
          }));
        } else if (payload.type === 'admin-chat-send') {
          const publisherId = Number(payload?.data?.publisherId);
          const roomSlug = typeof payload?.data?.roomSlug === 'string' ? payload.data.roomSlug : '';
          const text = typeof payload?.data?.text === 'string' ? payload.data.text.trim() : '';
          if (!publisherId || !roomSlug || !text) return;

          const room = getRoomBySlug(roomSlug);
          if (!room || !canAccessRoom(session, roomSlug)) return;

          const db = getDatabase();
          const pubStmt = db.prepare('SELECT id, name, room_id FROM publishers WHERE id = ?');
          const publisher = pubStmt.get(publisherId);
          if (!publisher || publisher.room_id !== room.id) return;

          const chatMessage = {
            id: uuidv4(),
            roomSlug,
            publisherId: publisher.id,
            publisherName: publisher.name,
            sender: 'admin',
            text: text.slice(0, 1000),
            timestamp: new Date().toISOString()
          };
          pushPublisherChatMessage(publisher.id, chatMessage);

          const publisherClient = roomPublisherClients.get(publisher.id);
          if (publisherClient) {
            try {
              publisherClient.socket.send(JSON.stringify({
                type: 'publisher-chat-message',
                data: chatMessage
              }));
            } catch (e) {
              fastify.log.error(`Failed sending admin chat message to publisher: ${e.message}`);
            }
          }

          broadcastAdminMessage({
            type: 'publisher-chat-message',
            data: chatMessage
          });
        } else if (payload.type === 'room-chat-send') {
          const roomSlug = typeof payload?.data?.roomSlug === 'string' ? payload.data.roomSlug : '';
          if (!getRoomBySlug(roomSlug) || !canAccessRoom(session, roomSlug)) return;
          const owner = session.role === 'admin';
          const name = typeof payload?.data?.senderName === 'string' ? payload.data.senderName.trim().slice(0, 80) : '';
          sendRoomChatMessage({
            roomSlug,
            scope: payload?.data?.scope,
            text: payload?.data?.text,
            sender: owner ? 'admin' : 'room',
            senderName: owner ? 'Admin' : (name || 'Room team'),
            senderSessionId: session.id
          });
        } else if (payload.type === 'room-chat-history-request') {
          // Studio feed: room/admin messages this session may see plus every publisher thread in the room.
          const roomSlug = typeof payload?.data?.roomSlug === 'string' ? payload.data.roomSlug : '';
          if (!getRoomBySlug(roomSlug) || !canAccessRoom(session, roomSlug)) return;
          const publisherMessages = [];
          for (const messages of publisherChatHistory.values()) {
            publisherMessages.push(...messages.filter(message => message.roomSlug === roomSlug));
          }
          connection.send(JSON.stringify({
            type: 'room-chat-history',
            data: {
              roomSlug,
              messages: visibleRoomChatHistory(roomSlug, { role: session.role, sessionId: session.id }),
              publisherMessages
            }
          }));
        } else if (payload.type === 'admin-chat-history-request') {
          const publisherId = Number(payload?.data?.publisherId);
          const roomSlug = typeof payload?.data?.roomSlug === 'string' ? payload.data.roomSlug : '';
          if (!publisherId || !roomSlug) return;

          const room = getRoomBySlug(roomSlug);
          if (!room || !canAccessRoom(session, roomSlug)) return;

          const db = getDatabase();
          const pubStmt = db.prepare('SELECT id, room_id FROM publishers WHERE id = ?');
          const publisher = pubStmt.get(publisherId);
          if (!publisher || publisher.room_id !== room.id) return;

          connection.send(JSON.stringify({
            type: 'publisher-chat-history',
            data: {
              roomSlug,
              publisherId,
              messages: getPublisherChatHistory(publisherId)
            }
          }));
        }
      } catch (e) {
        fastify.log.error(`Invalid message from admin: ${e.message}`);
      }
    });

    connection.on('close', () => {
      fastify.log.info('Admin WebSocket disconnected');
      adminClients.delete(connection);
    });
  });

}

// Register all WebSocket routes on a Fastify instance
function registerAllWsRoutes(fastifyInstance) {
  fastifyInstance.register(registerMainWsRoutes);
  fastifyInstance.register(registerRoomWsRoutes);
  fastifyInstance.register(registerAdminWsRoutes);
  if (transcriptionRuntime) {
    transcriptionRuntime.registerWsRoute(fastifyInstance);
  }
}

// Register WebSocket routes on HTTP server
registerAllWsRoutes(fastify);

const PORT = process.env.PORT || 3000;
const HTTPS_PORT = process.env.HTTPS_PORT || 3001;
const HOST = process.env.HOST || '0.0.0.0';

// TLS certificate paths
const TLS_KEY_PATH = process.env.TLS_KEY_PATH || './certs/server.key';
const TLS_CERT_PATH = process.env.TLS_CERT_PATH || './certs/server.crt';

// Create HTTPS Fastify instance if certificates exist
let fastifyHttps = null;

function createHttpsServer() {
  if (!fs.existsSync(TLS_KEY_PATH) || !fs.existsSync(TLS_CERT_PATH)) {
    console.log('TLS certificates not found, HTTPS server will not start');
    console.log(`  Key path: ${TLS_KEY_PATH}`);
    console.log(`  Cert path: ${TLS_CERT_PATH}`);
    return null;
  }

  const httpsOptions = {
    key: fs.readFileSync(TLS_KEY_PATH),
    cert: fs.readFileSync(TLS_CERT_PATH)
  };

  fastifyHttps = Fastify({
    logger: true,
    https: httpsOptions
  });

  // Register same plugins and routes for HTTPS server
  registerCaptivePortalRoutes(fastifyHttps);

  fastifyHttps.register(fastifyStatic, {
    root: publicDir,
    prefix: '/'
  });
  registerSharedHttpSurface(fastifyHttps);

  fastifyHttps.register(fastifyWebsocket, {
    options: {
      maxPayload: 1048576
    }
  });

  fastifyHttps.decorate('transcriptionRuntime', transcriptionRuntime);
  fastifyHttps.decorate('notifyRecordingStatusChange', notifyRecordingStatusChange);
  fastifyHttps.register(registerAuthRoutes);
  fastifyHttps.register(registerApiRoutes);

  // Register WebSocket routes on HTTPS server
  registerAllWsRoutes(fastifyHttps);

  // Room-specific HTML routes
  fastifyHttps.get('/room/:slug/publish', async (request, reply) => {
    const { slug } = request.params;
    const room = getRoomBySlug(slug);
    if (!room) {
      return reply.code(404).send('Room not found');
    }
    return reply.sendFile('room-publish.html');
  });

  fastifyHttps.get('/room/:slug/listen', async (request, reply) => {
    const { slug } = request.params;
    const room = getRoomBySlug(slug);
    if (!room) {
      return reply.code(404).send('Room not found');
    }
    return reply.sendFile('index.html');
  });

  fastifyHttps.get('/admin', { preHandler: requireAdmin }, async (request, reply) => {
    return reply.sendFile('admin.html');
  });
  fastifyHttps.get('/admin.html', { preHandler: requireAdmin }, async (request, reply) => reply.sendFile('admin.html'));

  fastifyHttps.get('/studio', async (request, reply) => reply.sendFile('studio.html'));

  return fastifyHttps;
}

/**
 * Get recording context for a producer
 * @param {number} roomId - Room ID
 * @param {string} producerId - Producer ID
 * @returns {object|null} Recording context or null
 */
function getRecordingContextForProducer(roomId, producerId) {
  if (!isRecording(roomId)) return null;

  const recordings = getActiveRecordings();
  const session = recordings.get(roomId);
  if (!session) return null;

  const track = session.tracks.get(producerId);
  if (!track) return null;

  // Extract baseFilename (remove .ogg extension)
  const baseFilename = path.basename(track.filePath, '.ogg');

  return {
    recordingId: session.recordingId,
    folderPath: session.folderPath,
    channelName: track.channelName,
    baseFilename
  };
}

// Main async entry point
async function main() {
  let shuttingDown = false;
  let httpsServer = null;
  const gracefulShutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    fastify.log.info({ signal }, 'Shutting down server');
    try {
      if (httpsServer) {
        await httpsServer.close();
      }
    } catch (error) {
      fastify.log.warn({ err: error }, 'Failed closing HTTPS server');
    }
    try {
      await fastify.close();
    } catch (error) {
      fastify.log.warn({ err: error }, 'Failed closing HTTP server');
    }
    await waitForRecordingFinalization({ log: fastify.log });
    process.exit(0);
  };

  process.once('SIGINT', () => {
    gracefulShutdown('SIGINT').catch((error) => {
      fastify.log.error({ err: error }, 'Shutdown failed');
      process.exit(1);
    });
  });
  process.once('SIGTERM', () => {
    gracefulShutdown('SIGTERM').catch((error) => {
      fastify.log.error({ err: error }, 'Shutdown failed');
      process.exit(1);
    });
  });

  // Create mediasoup Worker
  worker = await mediasoup.createWorker({
    rtcMinPort: mediasoupConfig.rtcMinPort,
    rtcMaxPort: mediasoupConfig.rtcMaxPort,
    logLevel: 'warn',
    logTags: ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp']
  });
  worker.on('died', () => {
    fastify.log.error('mediasoup worker died, exiting...');
    setTimeout(() => process.exit(1), 2000);
  });

  // Create Router
  router = await worker.createRouter({ mediaCodecs });

  // Initialize recorder module with notification callback
  initRecorder({
    router,
    channels,
    fastify,
    onStatusChange: notifyRecordingStatusChange
  });

  const recoveredRecordings = recoverRecordingSessions({ getRoomById });
  fastify.log.info({ ...recoveredRecordings }, 'Recording recovery summary');
  const recoveredTranscriptions = await transcriptionRuntime.recoverTranscriptionSessions();
  fastify.log.info({ ...recoveredTranscriptions }, 'Transcription recovery summary');

  // Decorate fastify with router and channels for API routes
  fastify.decorate('mediasoupRouter', router);
  fastify.decorate('mediasoupChannels', channels);
  fastify.decorate('transcriptionRuntime', transcriptionRuntime);
  fastify.decorate('notifyRecordingStatusChange', notifyRecordingStatusChange);
  fastify.addHook('onClose', async () => {
    if (transcriptionRuntime) {
      await transcriptionRuntime.shutdown();
    }
  });

  // Start HTTP server
  try {
    await fastify.listen({ port: PORT, host: HOST });
    fastify.log.info(`HTTP server listening on ${HOST}:${PORT}`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }

  // Start HTTPS server if certificates are available
  httpsServer = createHttpsServer();
  if (httpsServer) {
    try {
      await httpsServer.listen({ port: HTTPS_PORT, host: HOST });
      console.log(`HTTPS server listening on ${HOST}:${HTTPS_PORT}`);
    } catch (err) {
      console.error('Failed to start HTTPS server:', err);
    }
  }
}

main();
