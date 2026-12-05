import { spawn, execSync } from 'child_process';
import fs from 'fs';
import dgram from 'dgram';
import path from 'path';
import { fileURLToPath } from 'url';
import { getPublisherById } from '../db/models/publisher.js';
import {
  createRecording,
  getActiveRecording as getActiveDbRecording,
  listActiveRecordings,
  getRecordingById,
  updateRecordingStatus,
  createRecordingTrack,
  updateRecordingTrackStatus,
  listTracksByRecordingId,
  stopAllTracksForRecording
} from '../db/models/recording.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Configuration
const RECORDING_DIR = process.env.RECORDING_DIR || path.join(process.cwd(), 'recordings');
// Below the OS ephemeral ranges (Linux 32768+, macOS 49152+), so other apps' outgoing
// sockets do not take these ports and silently cost a track.
const RTP_PORT_MIN = parseInt(process.env.RECORDING_RTP_PORT_MIN || '30000');
const RTP_PORT_MAX = parseInt(process.env.RECORDING_RTP_PORT_MAX || '30999');
const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';
const RECORDING_SEGMENT_SECONDS = parseInt(process.env.RECORDING_SEGMENT_SECONDS || '5');
const RECORDING_MERGE_ON_STOP = process.env.RECORDING_MERGE_ON_STOP !== 'false';
const SESSION_LOCK_VERSION = 1;
const SESSION_LOCK_FILENAME = 'session.lock.json';

// Dependencies injected from server.js
let router = null;
let channels = null;
let fastify = null;
let onStatusChange = null; // Callback for status change notifications

// The one active recording session (or null), and a recording owned by another live process.
let activeRecording = null;
let blockedRecording = null; // { recordingId, folderName, startedAt, reason }
const recordingFinalizations = new Map(); // id -> { label, startedAt, promise }

// Port allocation tracking
const usedPorts = new Set();
// Ports recently released are kept out of circulation briefly so the OS has
// time to reclaim the underlying UDP socket before FFmpeg tries to bind it again.
const coolingPorts = new Map();
const PORT_COOLDOWN_MS = 5000;

/**
 * Initialize the recorder module with dependencies from server.js
 * @param {object} deps - Dependencies
 * @param {object} deps.router - mediasoup router
 * @param {Map} deps.channels - channels Map
 * @param {object} deps.fastify - fastify instance
 * @param {function} deps.onStatusChange - Callback when recording status changes (status)
 */
export function initRecorder(deps) {
  router = deps.router;
  channels = deps.channels;
  fastify = deps.fastify;
  onStatusChange = deps.onStatusChange || null;

  // Ensure recordings directory exists
  if (!fs.existsSync(RECORDING_DIR)) {
    fs.mkdirSync(RECORDING_DIR, { recursive: true });
  }

  console.log(`Recorder initialized. Recordings directory: ${RECORDING_DIR}`);
}

function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readJsonFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  fs.renameSync(tmpPath, filePath);
}

const FFMPEG_STOP_TIMEOUT_MS = 5000;

/**
 * Ask a child process to stop with SIGINT and wait until it has exited, force-killing it
 * after timeoutMs. ChildProcess.killed only means a signal was sent, so exit state is
 * read from exitCode/signalCode instead.
 */
async function stopProcess(proc, timeoutMs) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise(resolve => proc.once('exit', resolve));
  proc.stdin?.end();
  proc.kill('SIGINT');
  const timedOut = await Promise.race([exited.then(() => false), new Promise(resolve => setTimeout(() => resolve(true), timeoutMs))]);
  if (timedOut && proc.exitCode === null && proc.signalCode === null) {
    proc.kill('SIGKILL');
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 1000))]);
  }
}

function trackRecordingFinalization(label, operation) {
  const id = Symbol(label);
  const entry = {
    label,
    startedAt: new Date().toISOString(),
    promise: null
  };
  const promise = Promise.resolve()
    .then(operation)
    .finally(() => {
      recordingFinalizations.delete(id);
    });
  entry.promise = promise;
  recordingFinalizations.set(id, entry);
  return promise;
}

export async function waitForRecordingFinalization({ log = null } = {}) {
  while (recordingFinalizations.size > 0) {
    const pending = Array.from(recordingFinalizations.values());
    if (log) {
      log.info({
        pending: pending.map(({ label, startedAt }) => ({ label, startedAt }))
      }, 'Waiting for recording finalization to complete before shutdown');
    }
    await Promise.allSettled(pending.map((entry) => entry.promise));
  }
}

function getSessionLockPath(folderPath) {
  return path.join(folderPath, SESSION_LOCK_FILENAME);
}

function serializeSessionLock(session, status = 'recording') {
  const tracks = {};
  for (const [producerId, track] of session.tracks.entries()) {
    tracks[producerId] = {
      channelName: track.channelName,
      producerName: track.producerName,
      segmentPattern: track.segmentPattern,
      mergedFilePath: track.mergedFilePath,
      publisherId: track.publisherId || null,
      lastSeenAt: new Date().toISOString()
    };
  }
  return {
    version: SESSION_LOCK_VERSION,
    pid: process.pid,
    startedAt: session.startedAt.toISOString(),
    updatedAt: new Date().toISOString(),
    recordingId: session.recordingId,
    folderName: path.basename(session.folderPath),
    status,
    tracks
  };
}

function persistSessionLock(session, status = 'recording') {
  if (!session?.folderPath) return;
  const lockPath = getSessionLockPath(session.folderPath);
  atomicWriteJson(lockPath, serializeSessionLock(session, status));
}

function removeSessionLock(session) {
  if (!session?.folderPath) return;
  const lockPath = getSessionLockPath(session.folderPath);
  if (fs.existsSync(lockPath)) {
    fs.unlinkSync(lockPath);
  }
}

export function recoverRecordingSessions() {
  const active = listActiveRecordings();
  const now = new Date().toISOString();
  const result = { recovered: 0, failed: 0, blocked: 0 };
  for (const recording of active) {
    if (activeRecording || blockedRecording) {
      updateRecordingStatus(recording.id, 'error', now);
      stopAllTracksForRecording(recording.id);
      result.failed += 1;
      fastify?.log?.warn({ recordingId: recording.id, reason: 'another_recording_active' }, 'Recording recovery failed');
      continue;
    }

    const folderPath = path.join(RECORDING_DIR, recording.folder_name);
    const lockPath = getSessionLockPath(folderPath);
    const lock = readJsonFile(lockPath);
    if (!lock || lock.version !== SESSION_LOCK_VERSION || lock.recordingId !== recording.id) {
      updateRecordingStatus(recording.id, 'error', now);
      stopAllTracksForRecording(recording.id);
      result.failed += 1;
      fastify?.log?.warn({ recordingId: recording.id, reason: 'resume_state_missing' }, 'Recording recovery failed');
      continue;
    }

    const lockPid = parseInt(lock.pid, 10);
    if (lockPid && lockPid !== process.pid && isPidAlive(lockPid)) {
      blockedRecording = {
        recordingId: recording.id,
        folderName: recording.folder_name,
        startedAt: recording.started_at,
        reason: 'session_in_use'
      };
      result.blocked += 1;
      fastify?.log?.warn({ recordingId: recording.id, pid: lockPid, reason: 'session_in_use' }, 'Recording recovery blocked');
      continue;
    }

    if (!fs.existsSync(folderPath)) {
      updateRecordingStatus(recording.id, 'error', now);
      stopAllTracksForRecording(recording.id);
      result.failed += 1;
      fastify?.log?.warn({ recordingId: recording.id, reason: 'recording_folder_missing' }, 'Recording recovery failed');
      continue;
    }

    const session = new RecordingSession(recording.id, folderPath);
    session.startedAt = new Date(recording.started_at || lock.startedAt || now);
    session.recovered = true;
    activeRecording = session;
    persistSessionLock(session, 'recording');
    result.recovered += 1;
    fastify?.log?.info({ recordingId: recording.id, recovered: true }, 'Recording session recovered');
  }
  return result;
}

/**
 * Allocate a free UDP port for RTP
 * @returns {number} Available port
 */
// True if a UDP socket can bind this port on 127.0.0.1 right now.
function udpPortFree(port) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', () => { socket.close(); resolve(false); });
    socket.bind(port, '127.0.0.1', () => socket.close(() => resolve(true)));
  });
}

async function allocatePort() {
  // Reserve RTP/RTCP as a pair (port + 1) to avoid collisions between
  // concurrent FFmpeg inputs that may bind both sockets.
  const now = Date.now();
  for (const [p, ts] of coolingPorts) {
    if (now - ts > PORT_COOLDOWN_MS) {
      coolingPorts.delete(p);
    }
  }
  const start = RTP_PORT_MIN % 2 === 0 ? RTP_PORT_MIN : RTP_PORT_MIN + 1;
  for (let port = start; port <= RTP_PORT_MAX - 1; port += 2) {
    if (
      !usedPorts.has(port) &&
      !usedPorts.has(port + 1) &&
      !coolingPorts.has(port) &&
      !coolingPorts.has(port + 1)
    ) {
      // Reserve before probing so concurrent tracks never pick the same pair.
      usedPorts.add(port);
      usedPorts.add(port + 1);
      if (await udpPortFree(port) && await udpPortFree(port + 1)) return port;
      // Taken by another process: skip it for a while and try the next pair.
      usedPorts.delete(port);
      usedPorts.delete(port + 1);
      coolingPorts.set(port, Date.now());
      coolingPorts.set(port + 1, Date.now());
      console.warn(`Recording RTP ports ${port}-${port + 1} are in use by another process, skipping`);
    }
  }
  throw new Error('No available RTP ports for recording');
}

/**
 * Release a UDP port
 * @param {number} port - Port to release
 */
function releasePort(port) {
  usedPorts.delete(port);
  coolingPorts.set(port, Date.now());
}

/**
 * Generate a unique folder name for a recording
 * @returns {string} Folder name
 */
function generateFolderName() {
  const now = new Date();
  const timestamp = now.toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '_')
    .replace(/\.\d{3}Z$/, '');
  return `soundcast_${timestamp}`;
}

/**
 * Sanitize a name for use as a filename
 * @param {string} name - Name to sanitize
 * @returns {string} Sanitized name
 */
function sanitizeName(name) {
  return (name || 'unknown')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .substring(0, 50);
}

/**
 * Recording session class
 */
class RecordingSession {
  constructor(recordingId, folderPath) {
    this.recordingId = recordingId;
    this.folderPath = folderPath;
    this.tracks = new Map(); // producerId -> TrackRecorder
    this.startedAt = new Date();
    this.recovered = false;
  }
}

/**
 * Track recorder class - manages a single producer's recording
 */
class TrackRecorder {
  constructor(producerId, channelName, producerName, segmentPattern, mergedFilePath, trackId, publisherId = null) {
    this.producerId = producerId;
    this.channelName = channelName;
    this.producerName = producerName;
    this.segmentPattern = segmentPattern;
    this.mergedFilePath = mergedFilePath;
    this.trackId = trackId;
    this.publisherId = publisherId;
    this.segmentPlainTransport = null;
    this.segmentConsumer = null;
    this.segmentRtpPort = null;
    this.segmentSdpPath = null;
    this.ffmpegProcess = null;
    this.pcmPlainTransport = null;
    this.pcmConsumer = null;
    this.pcmRtpPort = null;
    this.pcmSdpPath = null;
    this.ffmpegPcmProcess = null;
    this.fifoPath = null;
  }

  toMetadata() {
    return {
      trackId: this.trackId,
      producerId: this.producerId,
      producerName: this.producerName,
      channelName: this.channelName,
      segmentPattern: this.segmentPattern,
      mergedFilePath: this.mergedFilePath,
      fifoPath: this.fifoPath,
      publisherId: this.publisherId
    };
  }

  async start(producer) {
    try {
      // Ensure output directory exists BEFORE writing any files
      const outputDir = path.dirname(this.segmentPattern);
      if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
      }

      // Create two independent PlainTransport/Consumer pairs: one for the segment
      // recorder and one for the real-time PCM stream. Each FFmpeg input binds to
      // its own UDP port, so a failure or blocking write on one path does not
      // starve the other.
      await this._startSegmentPath(producer);
      await this._startPcmPath(producer);

      console.log(`Started recording track: ${this.producerName} -> ${this.segmentPattern}`);
      if (this.fifoPath) {
        console.log(`Started PCM stream: ${this.producerName} -> ${this.fifoPath}`);
      }
      return true;
    } catch (err) {
      console.error(`Failed to start track recording: ${err.message}`);
      await this.stop();
      throw err;
    }
  }

  async _startSegmentPath(producer) {
    this.segmentRtpPort = await allocatePort();

    this.segmentPlainTransport = await router.createPlainTransport({
      listenIp: { ip: '127.0.0.1', announcedIp: null },
      rtcpMux: true,
      comedia: false
    });

    await this.segmentPlainTransport.connect({
      ip: '127.0.0.1',
      port: this.segmentRtpPort
    });

    this.segmentConsumer = await this.segmentPlainTransport.consume({
      producerId: producer.id,
      rtpCapabilities: router.rtpCapabilities,
      paused: false
    });

    if (this.segmentConsumer.paused) {
      await this.segmentConsumer.resume();
    }

    this.segmentSdpPath = this.segmentPattern.replace(/%03d\.ogg$/, 'sdp');
    const sdpContent = this.generateSdp(this.segmentConsumer, this.segmentRtpPort);
    this._atomicWriteSdp(this.segmentSdpPath, sdpContent);
    console.log(`Segment SDP for ${this.producerName}:\n${sdpContent}`);

    this.ffmpegProcess = spawn(FFMPEG_PATH, [
      '-protocol_whitelist', 'file,rtp,udp',
      '-analyzeduration', '10000000',
      '-probesize', '5000000',
      '-fflags', '+genpts+discardcorrupt',
      '-i', this.segmentSdpPath,
      '-c:a', 'copy',
      '-f', 'segment',
      '-segment_time', String(RECORDING_SEGMENT_SECONDS),
      '-reset_timestamps', '1',
      '-y',
      this.segmentPattern
    ], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    this.ffmpegProcess.on('error', (err) => {
      console.error(`FFmpeg error for ${this.producerName}: ${err.message}`);
    });

    this.ffmpegProcess.stderr.on('data', (data) => {
      const output = data.toString();
      if (output.includes('error') || output.includes('Error')) {
        console.error(`FFmpeg stderr: ${output}`);
      }
    });

    this.ffmpegProcess.on('close', (code) => {
      console.log(`FFmpeg process exited with code ${code} for ${this.producerName}`);
      if (this.segmentSdpPath && fs.existsSync(this.segmentSdpPath)) {
        fs.unlinkSync(this.segmentSdpPath);
      }
    });
  }

  async _startPcmPath(producer) {
    this.pcmRtpPort = await allocatePort();

    this.pcmPlainTransport = await router.createPlainTransport({
      listenIp: { ip: '127.0.0.1', announcedIp: null },
      rtcpMux: true,
      comedia: false
    });

    await this.pcmPlainTransport.connect({
      ip: '127.0.0.1',
      port: this.pcmRtpPort
    });

    this.pcmConsumer = await this.pcmPlainTransport.consume({
      producerId: producer.id,
      rtpCapabilities: router.rtpCapabilities,
      paused: false
    });

    if (this.pcmConsumer.paused) {
      await this.pcmConsumer.resume();
    }

    this.pcmSdpPath = this.segmentPattern.replace(/_%03d\.ogg$/, '_pcm.sdp');
    const sdpContent = this.generateSdp(this.pcmConsumer, this.pcmRtpPort);
    this._atomicWriteSdp(this.pcmSdpPath, sdpContent);
    console.log(`PCM SDP for ${this.producerName}:\n${sdpContent}`);

    this.fifoPath = this.segmentPattern.replace(/_%03d\.ogg$/, '.fifo');
    if (process.platform !== 'win32') {
      try {
        if (fs.existsSync(this.fifoPath)) {
          fs.unlinkSync(this.fifoPath);
        }
        execSync(`mkfifo "${this.fifoPath}"`);
      } catch (err) {
        console.warn(`Failed to create FIFO ${this.fifoPath}: ${err.message}`);
        this.fifoPath = null;
      }
    } else {
      this.fifoPath = null;
    }

    if (this.fifoPath) {
      this.ffmpegPcmProcess = spawn(FFMPEG_PATH, [
        '-protocol_whitelist', 'file,rtp,udp',
        '-analyzeduration', '10000000',
        '-probesize', '5000000',
        '-fflags', '+genpts+discardcorrupt',
        '-i', this.pcmSdpPath,
        '-f', 's16le',
        '-ar', '16000',
        '-ac', '1',
        '-y',
        this.fifoPath
      ], {
        stdio: ['ignore', 'pipe', 'pipe']
      });

      this.ffmpegPcmProcess.on('error', (err) => {
        console.error(`FFmpeg PCM error for ${this.producerName}: ${err.message}`);
      });

      this.ffmpegPcmProcess.stderr.on('data', (data) => {
        const output = data.toString();
        if (output.includes('error') || output.includes('Error')) {
          console.error(`FFmpeg PCM stderr: ${output}`);
        }
      });

      this.ffmpegPcmProcess.on('close', (code) => {
        console.log(`FFmpeg PCM process exited with code ${code} for ${this.producerName}`);
        if (this.pcmSdpPath && fs.existsSync(this.pcmSdpPath)) {
          fs.unlinkSync(this.pcmSdpPath);
        }
      });
    }
  }

  _atomicWriteSdp(sdpPath, sdpContent) {
    const tmpSdpPath = `${sdpPath}.tmp`;
    fs.writeFileSync(tmpSdpPath, sdpContent);
    const sdpFd = fs.openSync(tmpSdpPath, 'r+');
    fs.fsyncSync(sdpFd);
    fs.closeSync(sdpFd);
    fs.renameSync(tmpSdpPath, sdpPath);
  }

  generateSdp(consumer, rtpPort) {
    const rtpParams = consumer.rtpParameters;
    const codec = rtpParams.codecs[0];
    const payloadType = codec.payloadType;

    // Get SSRC from RTP parameters
    const ssrc = rtpParams.encodings?.[0]?.ssrc || 0;

    // SDP requires CRLF line endings
    const lines = [
      'v=0',
      'o=- 0 0 IN IP4 127.0.0.1',
      's=FFmpeg',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      `m=audio ${rtpPort} RTP/AVP ${payloadType}`,
      `a=rtpmap:${payloadType} opus/48000/2`,
      `a=fmtp:${payloadType} sprop-stereo=1; stereo=1; useinbandfec=1`,
      'a=recvonly'
    ];

    // Add SSRC if available
    if (ssrc) {
      lines.push(`a=ssrc:${ssrc} cname:recording`);
    }

    // Join with CRLF as per SDP spec
    return lines.join('\r\n') + '\r\n';
  }

  async stop() {
    const now = new Date().toISOString();

    // Stop PCM FFmpeg first so the FIFO writer closes and the reader gets EOF.
    await stopProcess(this.ffmpegPcmProcess, FFMPEG_STOP_TIMEOUT_MS);
    // Then the segment writer; merging waits until it has exited and closed its last segment.
    await stopProcess(this.ffmpegProcess, FFMPEG_STOP_TIMEOUT_MS);

    // Clean up FIFO if it exists.
    if (this.fifoPath && fs.existsSync(this.fifoPath)) {
      try {
        fs.unlinkSync(this.fifoPath);
      } catch (err) {
        console.warn(`Failed to remove FIFO ${this.fifoPath}: ${err.message}`);
      }
      this.fifoPath = null;
    }

    let mergedOk = true;
    if (RECORDING_MERGE_ON_STOP) {
      try {
        mergedOk = await this.mergeSegments();
      } catch (err) {
        mergedOk = false;
        console.error(`Failed to merge segments for ${this.producerName}: ${err.message}`);
      }
    }

    // Close consumers
    if (this.segmentConsumer && !this.segmentConsumer.closed) {
      this.segmentConsumer.close();
    }
    if (this.pcmConsumer && !this.pcmConsumer.closed) {
      this.pcmConsumer.close();
    }

    // Close transports
    if (this.segmentPlainTransport && !this.segmentPlainTransport.closed) {
      this.segmentPlainTransport.close();
    }
    if (this.pcmPlainTransport && !this.pcmPlainTransport.closed) {
      this.pcmPlainTransport.close();
    }

    // Release ports
    if (this.segmentRtpPort) {
      releasePort(this.segmentRtpPort);
      releasePort(this.segmentRtpPort + 1); // RTCP port
    }
    if (this.pcmRtpPort) {
      releasePort(this.pcmRtpPort);
      releasePort(this.pcmRtpPort + 1); // RTCP port
    }

    // Clean up SDP files in case the close handlers did not run.
    if (this.segmentSdpPath && fs.existsSync(this.segmentSdpPath)) {
      try { fs.unlinkSync(this.segmentSdpPath); } catch {}
    }
    if (this.pcmSdpPath && fs.existsSync(this.pcmSdpPath)) {
      try { fs.unlinkSync(this.pcmSdpPath); } catch {}
    }

    // Update database
    if (this.trackId) {
      updateRecordingTrackStatus(this.trackId, mergedOk ? 'stopped' : 'error', now);
    }

    console.log(`Stopped recording track: ${this.producerName}`);
  }

  async mergeSegments() {
    const outputDir = path.dirname(this.segmentPattern);
    const baseName = path.basename(this.segmentPattern).replace(/_%03d\.ogg$/, '');
    const segmentRegex = new RegExp(`^${baseName}_(\\d{3})\\.ogg$`);
    const entries = fs.readdirSync(outputDir)
      .filter(name => segmentRegex.test(name))
      .sort()
      .filter(name => {
        const filePath = path.join(outputDir, name);
        try {
          const stat = fs.statSync(filePath);
          return stat.isFile() && stat.size > 0;
        } catch {
          return false;
        }
      });

    if (entries.length === 0) {
      console.warn(`No segments found for ${this.producerName}, skip merge`);
      return false;
    }

    const listPath = path.join(outputDir, `${baseName}_concat.txt`);
    const listContent = entries.map(name => `file '${path.join(outputDir, name)}'`).join('\n') + '\n';
    fs.writeFileSync(listPath, listContent);

    await new Promise((resolve, reject) => {
      const proc = spawn(FFMPEG_PATH, [
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        '-c', 'copy',
        '-y',
        this.mergedFilePath
      ], { stdio: ['ignore', 'pipe', 'pipe'] });

      let stderr = '';
      proc.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(stderr || `ffmpeg concat exited with code ${code}`));
      });
    });

    if (fs.existsSync(listPath)) {
      fs.unlinkSync(listPath);
    }

    let deletedCount = 0;
    for (const name of entries) {
      const segmentPath = path.join(outputDir, name);
      if (fs.existsSync(segmentPath)) {
        fs.unlinkSync(segmentPath);
        deletedCount += 1;
      }
    }
    console.log(`Deleted ${deletedCount} segment chunks for ${this.producerName} after merge`);

    return true;
  }
}

/**
 * Start recording every producer on every channel
 * @param {string} eventName - Normalized, non-empty event name
 * @returns {object} Recording session info
 */
export async function startRecording(eventName) {
  if (blockedRecording) {
    throw new Error('Recording session is currently owned by another live process');
  }

  if (activeRecording || getActiveDbRecording()) {
    throw new Error('Recording already in progress');
  }

  // Generate folder name and create directory
  const folderName = generateFolderName();
  const folderPath = path.join(RECORDING_DIR, folderName);
  fs.mkdirSync(folderPath, { recursive: true });

  // Create recording in database
  const recording = createRecording(folderName, eventName);

  // Create session
  const session = new RecordingSession(recording.id, folderPath);
  activeRecording = session;
  persistSessionLock(session, 'recording');

  // Start recording every active producer on every channel
  let tracksStarted = 0;
  const tracks = [];

  for (const [channelName, channel] of channels) {
    for (const [producerId, producerInfo] of channel.producers) {
      try {
        const trackInfo = await addProducerToRecording(producerId, channelName, producerInfo, session);
        if (trackInfo) tracks.push(trackInfo);
        tracksStarted++;
      } catch (err) {
        console.error(`Failed to start recording for producer ${producerId}: ${err.message}`);
      }
    }
  }

  // Write initial metadata
  writeMetadata(session);
  persistSessionLock(session, 'recording');

  console.log(`Started recording ${folderName}: ${tracksStarted} track(s)`);

  const result = {
    recordingId: recording.id,
    folderName,
    startedAt: recording.started_at,
    trackCount: tracksStarted,
    recovered: false,
    tracks,
    eventName: recording.event_name
  };

  // Notify about recording status change
  if (onStatusChange) {
    onStatusChange({
      isRecording: true,
      ...result
    });
  }

  return result;
}

/**
 * Add a producer to the active recording session
 * @param {string} producerId - Producer ID (our internal UUID)
 * @param {string} channelName - Channel name
 * @param {object} producerInfo - Producer info with { transport, producer, clientId }
 * @param {RecordingSession} session - Optional session (defaults to the active one)
 */
export async function addProducerToRecording(producerId, channelName, producerInfo, session = null) {
  session = session || activeRecording;
  if (!session) return;

  // Skip if already recording this producer
  if (session.tracks.has(producerId)) {
    return session.tracks.get(producerId).toMetadata();
  }

  const producer = producerInfo.producer;
  if (!producer || producer.closed) return;

  // Use publisher's configured channel as the source of truth when available.
  // This prevents misrouting if a client sends an incorrect channelId during signaling.
  let resolvedChannelName = channelName;
  if (producerInfo.publisherId) {
    const publisher = getPublisherById(producerInfo.publisherId);
    if (publisher?.channel_name) {
      resolvedChannelName = publisher.channel_name;
    }
  }

  // Get producer name from client info or use generic name
  const producerName = producerInfo.name || `producer_${Date.now()}`;
  const sanitizedName = sanitizeName(producerName);
  const sanitizedChannel = sanitizeName(resolvedChannelName);

  // Create output path
  const baseName = `${sanitizedName}_${Date.now()}`;
  const channelDir = path.join(session.folderPath, sanitizedChannel);
  const segmentPattern = path.join(channelDir, `${baseName}_%03d.ogg`);
  const mergedFilePath = path.join(channelDir, `${baseName}.ogg`);
  const relativePath = path.join(sanitizedChannel, `${baseName}.ogg`);

  // Create track in database
  const track = createRecordingTrack(
    session.recordingId,
    resolvedChannelName,
    producerId,
    producerName,
    relativePath
  );

  // Create and start track recorder
  const trackRecorder = new TrackRecorder(
    producerId,
    resolvedChannelName,
    producerName,
    segmentPattern,
    mergedFilePath,
    track.id,
    producerInfo.publisherId || null
  );

  try {
    await trackRecorder.start(producer);
    session.tracks.set(producerId, trackRecorder);

    // Update metadata
    writeMetadata(session);
    persistSessionLock(session, 'recording');
    return trackRecorder.toMetadata();
  } catch (err) {
    updateRecordingTrackStatus(track.id, 'error', new Date().toISOString());
    throw err;
  }
}

/**
 * Remove a producer from the active recording
 * @param {string} producerId - Producer ID
 */
export async function removeProducerFromRecording(producerId) {
  return trackRecordingFinalization(`remove producer ${producerId} from recording`, async () => {
    const session = activeRecording;
    if (!session) return;

    const trackRecorder = session.tracks.get(producerId);
    if (!trackRecorder) return;

    await trackRecorder.stop();
    session.tracks.delete(producerId);

    // Update metadata
    writeMetadata(session);
    persistSessionLock(session, 'recording');

    console.log(`Removed producer ${producerId} from recording ${path.basename(session.folderPath)}`);
  });
}

/**
 * Server shutdown: stop and merge every track so no audio is left unmerged, but keep the
 * recording itself open (status and lock file) so it resumes when the server starts again.
 */
export async function suspendRecordingForShutdown() {
  return trackRecordingFinalization('suspend recording for shutdown', async () => {
    const session = activeRecording;
    if (!session) return;
    for (const trackRecorder of session.tracks.values()) {
      await trackRecorder.stop();
    }
    session.tracks.clear();
    writeMetadata(session);
    persistSessionLock(session, 'recording');
    console.log(`Suspended recording ${path.basename(session.folderPath)} for shutdown; it resumes on restart`);
  });
}

/**
 * Stop the active recording
 * @returns {object} Recording summary
 */
export async function stopRecording() {
  return trackRecordingFinalization('stop recording', async () => {
    const session = activeRecording;
    if (!session && blockedRecording) {
      throw new Error('Recording session is currently owned by another live process');
    }
    if (!session) {
      throw new Error('No active recording');
    }

    // Stop all tracks
    const trackCount = session.tracks.size;
    for (const trackRecorder of session.tracks.values()) {
      await trackRecorder.stop();
    }
    session.tracks.clear();

    // Update database
    const now = new Date().toISOString();
    stopAllTracksForRecording(session.recordingId);
    const recording = updateRecordingStatus(session.recordingId, 'stopped', now);

    // Final metadata update
    writeMetadata(session, true);
    persistSessionLock(session, 'stopped');
    removeSessionLock(session);

    // Clear session
    if (activeRecording === session) activeRecording = null;

    console.log(`Stopped recording ${recording.folder_name}: ${trackCount} track(s)`);

    const result = {
      recordingId: recording.id,
      folderName: recording.folder_name,
      startedAt: recording.started_at,
      stoppedAt: recording.stopped_at,
      trackCount,
      recovered: Boolean(session.recovered),
      eventName: recording.event_name
    };

    // Notify about recording status change
    if (onStatusChange) {
      onStatusChange({
        isRecording: false,
        ...result
      });
    }

    return result;
  });
}

/**
 * Write metadata JSON file for a recording session
 * @param {RecordingSession} session - Recording session
 * @param {boolean} final - Is this the final write (recording stopped)
 */
function writeMetadata(session, final = false) {
  const tracks = listTracksByRecordingId(session.recordingId);

  // Organize tracks by channel
  const channelTracks = {};
  for (const track of tracks) {
    if (!channelTracks[track.channel_name]) {
      channelTracks[track.channel_name] = [];
    }
    channelTracks[track.channel_name].push({
      producerName: track.producer_name,
      fileName: path.basename(track.file_path),
      status: track.status,
      startedAt: track.started_at,
      stoppedAt: track.stopped_at
    });
  }

  const metadata = {
    recordingId: session.recordingId,
    startedAt: session.startedAt.toISOString(),
    stoppedAt: final ? new Date().toISOString() : null,
    status: final ? 'stopped' : 'recording',
    channels: channelTracks
  };

  const metadataPath = path.join(session.folderPath, 'metadata.json');
  fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));
}

/**
 * Check if a recording is in progress (here or in another live process)
 * @returns {boolean}
 */
export function isRecording() {
  return Boolean(activeRecording || blockedRecording);
}

/**
 * Get the current recording status
 * @returns {object|null} Recording status or null if not recording
 */
export function getRecordingStatus() {
  if (blockedRecording) {
    const dbRecording = getRecordingById(blockedRecording.recordingId);
    if (!dbRecording || dbRecording.status !== 'recording') {
      blockedRecording = null;
    } else {
      return {
        isRecording: true,
        recordingId: blockedRecording.recordingId,
        folderName: blockedRecording.folderName,
        startedAt: blockedRecording.startedAt,
        trackCount: 0,
        tracks: [],
        recovered: false,
        unavailable: true,
        unavailableReason: blockedRecording.reason,
        eventName: dbRecording.event_name
      };
    }
  }

  const session = activeRecording;
  if (!session) {
    return null;
  }

  return {
    isRecording: true,
    recordingId: session.recordingId,
    folderName: path.basename(session.folderPath),
    startedAt: session.startedAt.toISOString(),
    trackCount: session.tracks.size,
    recovered: Boolean(session.recovered),
    tracks: Array.from(session.tracks.values()).map(t => ({
      channelName: t.channelName,
      producerName: t.producerName
    })),
    eventName: getRecordingById(session.recordingId)?.event_name ?? null
  };
}

/**
 * Get the active recording session
 * @returns {RecordingSession|null}
 */
export function getActiveRecording() {
  return activeRecording;
}
