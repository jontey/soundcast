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
import { initDatabase } from './db/database.js';
import { registerApiRoutes, recordingStatusWithTranscription } from './routes/api.js';
import { getPublisherById } from './db/models/publisher.js';
import { getChannels } from './db/models/settings.js';
import { initRecorder, recoverRecordingSessions, isRecording, addProducerToRecording, removeProducerFromRecording, getRecordingStatus, waitForRecordingFinalization, suspendRecordingForShutdown } from './recording/recorder.js';
import TranscriptionRuntime from './transcription/runtime.js';
import { registerAuthRoutes, currentSession, isSessionActive, bindSocketToSession } from './auth.js';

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

// RNNoise (publisher noise suppression) loads its worklet and wasm from the venue server, so it works offline.
function getRnnoiseAssetsDir() {
  const candidates = [
    path.join(__dirname, '..', 'node_modules', '@sapphi-red', 'web-noise-suppressor', 'dist'),
    path.join(process.cwd(), 'node_modules', '@sapphi-red', 'web-noise-suppressor', 'dist')
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) || null;
}

// Create fastify instance
const fastify = Fastify({
  logger: true
});

let transcriptionRuntime = null;

const CAPTIVE_SUCCESS_BODY = '<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>';
const CAPTIVE_RELEASE_TTL_MS = Number.parseInt(process.env.CAPTIVE_RELEASE_TTL_MS || '600000', 10);
const CAPTIVE_PORTAL_PATH = process.env.CAPTIVE_PORTAL_PATH || '/';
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

// Pages: the listener at / and the studio. Only the plain-HTTP server moves studio visitors to
// HTTPS; httpsRedirectTarget cannot tell a direct TLS request apart, so the HTTPS server must not.
function registerPageRoutes(fastifyInstance, { redirectStudioToHttps }) {
  fastifyInstance.get('/', async (request, reply) => reply.sendFile('index.html'));
  fastifyInstance.get('/studio', redirectStudioToHttps ? { preHandler: requireSecureContext } : {},
    async (request, reply) => reply.sendFile('studio.html'));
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

// No TURN/STUN servers are configured; clients use host candidates.
const DEFAULT_ICE_SERVERS = [];

// Transcription runtime (sidecar + Yjs) is shared across HTTP/HTTPS servers.
transcriptionRuntime = new TranscriptionRuntime({ fastify });

// Fastify setup - serve static files
const publicDir = getPublicDir();
console.log('Serving static files from:', publicDir);
registerCaptivePortalRoutes(fastify);
fastify.register(fastifyStatic, {
  root: publicDir,
  prefix: '/' // optional: default '/'
});
const rnnoiseAssetsDir = getRnnoiseAssetsDir();
if (rnnoiseAssetsDir) {
  fastify.register(fastifyStatic, { root: rnnoiseAssetsDir, prefix: '/vendor/web-noise-suppressor/', decorateReply: false });
} else {
  console.warn('RNNoise assets not found in node_modules. Publisher noise suppression falls back to the browser\'s own.');
}
registerPageRoutes(fastify, { redirectStudioToHttps: true });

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
// Team chat. scope 'everyone' reaches everyone signed in to the studio;
// scope 'admin' reaches owner sessions plus the sender.
const CHAT_SCOPES = new Set(['everyone', 'admin']);
const chatHistory = [];

function canSeeChat(session, message) {
  return message.scope === 'everyone' || session.role === 'admin' || session.id === message.senderSessionId;
}

function publicChatMessage(message) {
  const { senderSessionId, ...visible } = message;
  return visible;
}

function visibleChatHistory(session) {
  return chatHistory.filter(message => canSeeChat(session, message)).map(publicChatMessage);
}

function sendChatMessage({ scope, text, sender, senderName, senderSessionId }) {
  const body = typeof text === 'string' ? text.trim().slice(0, 1000) : '';
  if (!body || !CHAT_SCOPES.has(scope)) return;
  const message = { id: uuidv4(), scope, sender, senderName, senderSessionId, text: body, timestamp: new Date().toISOString() };
  chatHistory.push(message);
  if (chatHistory.length > 200) chatHistory.splice(0, chatHistory.length - 200);

  const payload = JSON.stringify({ type: 'chat-message', data: publicChatMessage(message) });
  for (const [socket, session] of adminClients) {
    if (!isSessionActive(session) || !canSeeChat(session, message)) continue;
    try { socket.send(payload); } catch (e) { fastify.log.error(`Failed sending chat to studio: ${e.message}`); }
  }
}

// A listener counts from the moment it opens a channel, even before anyone broadcasts there,
// so the studio can show people waiting on a channel nobody is speaking on.
function countUniqueListeners(channelName) {
  let count = 0;
  for (const client of clients.values()) {
    if (client.isListener && client.channelId === channelName) count++;
  }
  return count;
}

function channelStats(channelName) {
  const channel = channels.get(channelName);
  return { publishers: countActivePublishers(channel), subscribers: countUniqueListeners(channelName) };
}

function isChannelLive(channelName) {
  return countActivePublishers(channels.get(channelName)) > 0;
}

// Live counts for every configured channel, plus any channel still broadcasting after its language was removed.
function getAllChannelStats() {
  const stats = {};
  for (const name of getChannels()) stats[name] = channelStats(name);
  for (const name of channels.keys()) {
    if (!stats[name] && isChannelLive(name)) stats[name] = channelStats(name);
  }
  return stats;
}

function sendToStudio(payload) {
  const message = JSON.stringify(payload);
  for (const [socket, session] of adminClients) {
    if (!isSessionActive(session)) continue;
    try { socket.send(message); } catch (e) { fastify.log.error(`Failed sending studio update: ${e.message}`); }
  }
}

function notifyRecordingStatusChange(status) {
  sendToStudio({ type: 'recording-status', ...recordingStatusWithTranscription(status, transcriptionRuntime) });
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

// Stop recording and transcription for producers that left while a recording runs.
async function stopRecordingProducers(producerIds) {
  if (!isRecording()) return;
  for (const producerId of producerIds) {
    try {
      await removeProducerFromRecording(producerId);
    } catch (err) {
      fastify.log.error(`Failed to remove producer from recording: ${err.message}`);
    }
    if (transcriptionRuntime?.getSession()) transcriptionRuntime.unregisterProducerStream(producerId);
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

// Everyone broadcasting right now, with the noise suppression setting their browser reported.
function getLivePublishers() {
  const live = [];
  for (const client of clients.values()) {
    const producer = client.producer?.producer;
    if (!client.isPublisher || !producer || producer.closed) continue;
    live.push({
      clientId: client.id,
      publisherId: client.publisherId,
      name: client.publisherName || 'Publisher',
      channelName: client.channelId,
      noiseSuppression: client.noiseSuppression === true
    });
  }
  return live;
}

function sendToOwners(payload) {
  const message = JSON.stringify(payload);
  for (const [socket, session] of adminClients) {
    if (!isSessionActive(session) || session.role !== 'admin') continue;
    try { socket.send(message); } catch (e) { fastify.log.error(`Failed sending owner update: ${e.message}`); }
  }
}

function notifyLivePublishers() {
  if (adminClients.size === 0) return;
  sendToOwners({ type: 'live-publishers', publishers: getLivePublishers() });
}

// Push a channel's live counts to the studio.
function notifyAdmins(channelName) {
  if (adminClients.size === 0) return;
  sendToStudio({ type: 'channel-update', channelName, ...channelStats(channelName) });
  notifyLivePublishers();
}

// Notify publishers in a channel about listener count changes
function notifyPublishersListenerCount(channelId) {
  const channel = channels.get(channelId);
  if (!channel) return;

  const listenerCount = countUniqueListeners(channelId);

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
      noiseSuppression: false,
      transport: null,
      producer: null,
      consumers: [],
      rtpCapabilities: null
    };

    // Add to clients map
    clients.set(clientId, clientInfo);
    // Studio users' sockets close when they sign out; anonymous listeners have no session.
    if (session && !bindSocketToSession(session, connection)) return;

    const handleMessage = async (message) => {
      let payload;
      try {
        payload = JSON.parse(message.toString());
      } catch (e) {
        fastify.log.error('Invalid JSON', e);
        return;
      }

      const action = payload?.action;
      const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
      fastify.log.info(`Received action: ${action} from ${clientId}`);

      switch (action) {
        case 'get-rtpCapabilities':
          connection.send(JSON.stringify({
            action: 'rtpCapabilities',
            data: router.rtpCapabilities
          }));
          break;

        case 'create-publisher-transport':
          {
            const publisherId = Number(data.publisherId);
            const publisher = publisherId && getPublisherById(publisherId);
            // Signed-in studio users broadcast as one of the publishers, on that publisher's channel.
            if (!isSessionActive(session) || !publisher || data.channelId !== publisher.channel_name) {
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
          clientInfo.noiseSuppression = data.noiseSuppression === true;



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
              await stopRecordingProducers(removedProducers.map(removed => removed.producerId));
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

            // Notify admins about the new publisher
            notifyAdmins(clientInfo.channelId);

            // Join an active recording (and its transcription) when one is running
            if (isRecording()) {
              try {
                const trackInfo = await addProducerToRecording(producerId, clientInfo.channelId, producerInfo);
                if (trackInfo && transcriptionRuntime?.getSession()) {
                  await transcriptionRuntime.registerProducerStream(trackInfo);
                }
                fastify.log.info(`Added producer ${producerId} to active recording`);
              } catch (err) {
                fastify.log.error(`Failed to add producer to recording: ${err.message}`);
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
          if (!getChannels().includes(data.channelId) && !isChannelLive(data.channelId)) {
            connection.send(JSON.stringify({ action: 'error', data: { message: 'Unknown channel' } }));
            break;
          }

          // Auto-create channel if it doesn't exist (listener will wait for publisher)
          if (!channels.has(data.channelId)) {
            channels.set(data.channelId, {
              producers: new Map(),
              consumers: new Map()
            });
            fastify.log.info(`Auto-created channel for listener: ${data.channelId}`);
          }

          const listenerChannel = channels.get(data.channelId);

          try {
            // Create transport
            fastify.log.info(`Creating listener transport for client ${clientId}`);
            const listenerTransport = await createWebRtcTransport();

            // Store transport
            const previousChannel = clientInfo.isListener ? clientInfo.channelId : null;
            clientInfo.transport = listenerTransport.transport;
            clientInfo.isListener = true;
            clientInfo.channelId = data.channelId;
            clientInfo.displayName = data.displayName || 'Anonymous';
            if (previousChannel && previousChannel !== data.channelId) {
              notifyAdmins(previousChannel);
              notifyPublishersListenerCount(previousChannel);
            }
            notifyAdmins(data.channelId);
            notifyPublishersListenerCount(data.channelId);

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

        // The publisher's browser reports its noise suppression setting after it changes.
        case 'noise-suppression-state':
          if (!clientInfo.isPublisher) break;
          clientInfo.noiseSuppression = data.enabled === true;
          notifyLivePublishers();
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

              stopRecordingProducers([prodId]);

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

            // Reset client info before counting, so the leaver is no longer a listener.
            const leftChannel = clientInfo.channelId;
            clientInfo.isListener = false;
            clientInfo.channelId = null;
            clientInfo.transport = null;
            clientInfo.consumers = [];

            notifyAdmins(leftChannel);
            notifyPublishersListenerCount(leftChannel);
          }
          // The studio monitor waits for this before it switches or stops.
          connection.send(JSON.stringify({ action: 'left-channel' }));
          break;

        default:
          fastify.log.warn('Unknown action', action);
      }
    };
    // A bad message must never take the server down.
    connection.on('message', (message) => {
      handleMessage(message).catch((error) => {
        fastify.log.error(`Failed handling ${clientId} message: ${error.message}`);
        try { connection.send(JSON.stringify({ action: 'error', data: { message: 'Request failed' } })); } catch { }
      });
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

          stopRecordingProducers([prodId]);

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

        // Stop counting this listener before telling the studio and publishers.
        const leftChannel = clientInfo.channelId;
        clientInfo.isListener = false;
        notifyAdmins(leftChannel);
        notifyPublishersListenerCount(leftChannel);
      }

      // Remove client from clients map
      clients.delete(clientId);
    });
  });
}

// Listener config: the channels to offer and ICE servers.
async function registerListenerWsRoutes(fastify) {
  fastify.get('/ws/listen', { websocket: true }, (connection) => {
    connection.on('message', (message) => {
      try {
        const payload = JSON.parse(message.toString());
        // Sent once the client's handlers are ready (fixes an iOS Safari timing issue).
        if (payload.type === 'get-config') {
          connection.send(JSON.stringify({ type: 'config', data: { iceServers: DEFAULT_ICE_SERVERS, channels: getChannels() } }));
        }
      } catch (e) {
        fastify.log.error(`Invalid message from listener: ${e.message}`);
      }
    });
  });
}

// Studio live feed: channel counts, recording status and team chat for signed-in sessions.
async function registerAdminWsRoutes(fastify) {
  fastify.get('/ws/studio', { websocket: true }, (connection, req) => {
    const session = currentSession(req);
    if (!session) {
      connection.close(1008, 'Sign in required');
      return;
    }
    if (!bindSocketToSession(session, connection)) return;
    adminClients.set(connection, session);

    const sendSnapshot = () => {
      connection.send(JSON.stringify({ type: 'channel-stats', stats: getAllChannelStats() }));
      connection.send(JSON.stringify({ type: 'recording-status', ...recordingStatusWithTranscription(getRecordingStatus(), transcriptionRuntime) }));
      if (session.role === 'admin') connection.send(JSON.stringify({ type: 'live-publishers', publishers: getLivePublishers() }));
    };
    sendSnapshot();

    connection.on('message', (message) => {
      try {
        if (!currentSession(req)) {
          connection.close(1008, 'Session expired');
          return;
        }
        const payload = JSON.parse(message.toString());
        if (payload.type === 'refresh') {
          sendSnapshot();
        } else if (payload.type === 'chat-send') {
          const owner = session.role === 'admin';
          const name = typeof payload?.data?.senderName === 'string' ? payload.data.senderName.trim().slice(0, 80) : '';
          sendChatMessage({
            scope: payload?.data?.scope,
            text: payload?.data?.text,
            sender: owner ? 'admin' : 'team',
            senderName: owner ? 'Admin' : (name || 'Team'),
            senderSessionId: session.id
          });
        } else if (payload.type === 'set-noise-suppression') {
          // The owner switches a live publisher's noise suppression; that publisher's browser applies it.
          if (session.role !== 'admin') return;
          const target = clients.get(payload?.data?.clientId);
          if (!target?.isPublisher) return;
          target.socket.send(JSON.stringify({ action: 'noise-suppression', data: { enabled: payload.data.enabled === true } }));
        } else if (payload.type === 'chat-history-request') {
          connection.send(JSON.stringify({ type: 'chat-history', data: { messages: visibleChatHistory(session) } }));
        }
      } catch (e) {
        fastify.log.error(`Invalid message from studio: ${e.message}`);
      }
    });

    connection.on('close', () => adminClients.delete(connection));
  });
}

// Register all WebSocket routes on a Fastify instance
function registerAllWsRoutes(fastifyInstance) {
  fastifyInstance.register(registerMainWsRoutes);
  fastifyInstance.register(registerListenerWsRoutes);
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
  registerPageRoutes(fastifyHttps, { redirectStudioToHttps: false });

  fastifyHttps.register(fastifyWebsocket, {
    options: {
      maxPayload: 1048576
    }
  });

  fastifyHttps.decorate('transcriptionRuntime', transcriptionRuntime);
  fastifyHttps.decorate('notifyRecordingStatusChange', notifyRecordingStatusChange);
  fastifyHttps.decorate('isChannelLive', isChannelLive);
  fastifyHttps.register(registerAuthRoutes);
  fastifyHttps.register(registerApiRoutes);

  // Register WebSocket routes on HTTPS server
  registerAllWsRoutes(fastifyHttps);

  return fastifyHttps;
}

// Main async entry point
async function main() {
  let shuttingDown = false;
  let httpsServer = null;
  const gracefulShutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    fastify.log.info({ signal }, 'Shutting down server');
    // Finish and merge every track first, while publishers are still connected.
    try {
      await suspendRecordingForShutdown();
    } catch (error) {
      fastify.log.warn({ err: error }, 'Failed finishing recording tracks before shutdown');
    }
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

  const recoveredRecordings = recoverRecordingSessions();
  fastify.log.info({ ...recoveredRecordings }, 'Recording recovery summary');
  const recoveredTranscriptions = await transcriptionRuntime.recoverTranscriptionSessions();
  fastify.log.info({ ...recoveredTranscriptions }, 'Transcription recovery summary');

  // Decorate fastify with router and channels for API routes
  fastify.decorate('mediasoupRouter', router);
  fastify.decorate('mediasoupChannels', channels);
  fastify.decorate('transcriptionRuntime', transcriptionRuntime);
  fastify.decorate('notifyRecordingStatusChange', notifyRecordingStatusChange);
  fastify.decorate('isChannelLive', isChannelLive);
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
