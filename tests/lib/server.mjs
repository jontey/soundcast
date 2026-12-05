// Start and stop one Soundcast build (`node src/server.js`) with its own ports, DB and recording dir.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const TESTS_DIR = path.resolve(here, '..');
export const NEW_BUILD_DIR = path.resolve(TESTS_DIR, '..');
export const STUB_SIDECAR_SCRIPT = path.join(TESTS_DIR, 'stub-sidecar', 'start.sh');
export const REAL_SIDECAR_SCRIPT = path.join(NEW_BUILD_DIR, 'scripts', 'start-transcription-sidecar.sh');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function portFree(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host: '0.0.0.0' }, () => server.close(() => resolve(true)));
  });
}

/** First port at or after `preferred` starting `count` consecutive free TCP ports (sidecars take one per channel). */
export async function findFreeBlock(preferred, count = 8) {
  for (let start = preferred; start < preferred + 400; start += count) {
    let ok = true;
    for (let port = start; port < start + count && ok; port++) ok = await portFree(port);
    if (ok) return start;
  }
  throw new Error(`No ${count} free ports near ${preferred}`);
}

/** First port at or after `preferred` where both it and port+1 (HTTPS) are free. */
export async function findFreePort(preferred) {
  for (let port = preferred; port < preferred + 200; port += 2) {
    if (await portFree(port) && await portFree(port + 1)) return port;
  }
  throw new Error(`No free port pair near ${preferred}`);
}

function udpFree(port) {
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', () => resolve(false));
    socket.bind(port, '0.0.0.0', () => socket.close(() => resolve(true)));
  });
}

/**
 * The longest run of free UDP ports in [min, max]. The recorder hands out RTP ports from the
 * bottom of its range and ffmpeg fails to open its input when one is already bound; the range
 * sits inside the OS ephemeral range, where browsers' WebRTC sockets land at random.
 */
export async function freeUdpRun(min, max) {
  let best = [min, min - 1];
  let runStart = null;
  for (let port = min; port <= max + 1; port++) {
    const free = port <= max && await udpFree(port);
    if (free && runStart === null) runStart = port;
    if (!free && runStart !== null) {
      if (port - 1 - runStart > best[1] - best[0]) best = [runStart, port - 1];
      runStart = null;
    }
  }
  if (best[0] % 2) best[0] += 1;
  return best;
}

/** Process ids listening on a TCP port (used to reap sidecars after a hard stop). */
function listeners(port) {
  try {
    return execFileSync('lsof', ['-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' })
      .split('\n').map(Number).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * profile: { buildDir, port, rtc: [min,max], rtp: [min,max], sidecarPortStart, sidecarScript, workDir }
 * The DB and recordings live under workDir so a restart reuses them.
 */
export class SoundcastServer {
  constructor(profile) {
    this.profile = profile;
    this.child = null;
    this.logPath = path.join(profile.workDir, 'server.log');
    this.dbPath = path.join(profile.workDir, 'soundcast.db');
    this.recordingDir = path.join(profile.workDir, 'recordings');
    this.base = `http://127.0.0.1:${profile.port}`;
    this.exits = [];
  }

  env() {
    const p = this.profile;
    const rtp = this.rtp || p.rtp;
    return {
      ...process.env,
      PORT: String(p.port),
      HTTPS_PORT: String(p.port + 1),
      HOST: '127.0.0.1',
      RTC_MIN_PORT: String(p.rtc[0]),
      RTC_MAX_PORT: String(p.rtc[1]),
      RECORDING_RTP_PORT_MIN: String(rtp[0]),
      RECORDING_RTP_PORT_MAX: String(rtp[1]),
      TRANSCRIPTION_SIDECAR_PORT_START: String(p.sidecarPortStart),
      TRANSCRIPTION_SIDECAR_LOG_PREFIX: path.join(p.workDir, 'asr'),
      TRANSCRIPTION_SIDECAR_START_SCRIPT: p.sidecarScript,
      TRANSCRIPTION_SIDECAR_HEALTH_TIMEOUT_MS: String(p.sidecarHealthTimeoutMs || 120000),
      STUB_SIDECAR_LOG: path.join(p.workDir, 'stub-sidecar.jsonl'),
      STUB_NODE: process.execPath,
      DB_PATH: this.dbPath,
      RECORDING_DIR: this.recordingDir,
      ADMIN_PASSWORD: 'ownerpass',
      TLS_KEY_PATH: '/nonexistent',
      TLS_CERT_PATH: '/nonexistent',
      ...(p.extraEnv || {})
    };
  }

  async start() {
    fs.mkdirSync(this.profile.workDir, { recursive: true });
    if (!(await portFree(this.profile.port))) throw new Error(`Port ${this.profile.port} is busy`);
    this.rtp = await freeUdpRun(...this.profile.rtp);
    if (this.rtp[1] - this.rtp[0] < 31) throw new Error(`Fewer than 32 free UDP ports in ${this.profile.rtp.join('-')} for recording`);
    const out = fs.openSync(this.logPath, 'a');
    fs.writeSync(out, `\n===== start ${new Date().toISOString()} =====\n`);
    this.child = spawn(process.execPath, ['src/server.js'], {
      cwd: this.profile.buildDir,
      env: this.env(),
      stdio: ['ignore', out, out]
    });
    fs.closeSync(out);
    const child = this.child;
    child.on('exit', (code, signal) => this.exits.push({ code, signal, at: Date.now() }));
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode) throw new Error(`Server exited during start; see ${this.logPath}`);
      try {
        const res = await fetch(`${this.base}/api/config`);
        if (res.ok) return this;
      } catch { }
      await sleep(250);
    }
    throw new Error(`Server did not start within 30s; see ${this.logPath}`);
  }

  alive() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.signalCode);
  }

  /** SIGTERM (graceful, as an operator would) and wait; SIGKILL after the timeout. */
  async stop({ timeoutMs = 30000 } = {}) {
    const child = this.child;
    if (!child) return;
    if (this.alive()) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      const ok = await Promise.race([exited.then(() => true), sleep(timeoutMs).then(() => false)]);
      if (!ok) {
        child.kill('SIGKILL');
        await exited;
      }
    }
    this.child = null;
    await this.reapSidecars();
  }

  /** ffmpeg recorders started by this server (their arguments name its recording dir). */
  ffmpegProcesses() {
    try {
      return execFileSync('pgrep', ['-f', `ffmpeg.*${this.recordingDir}`], { encoding: 'utf8' }).split('\n').map(Number).filter(Boolean);
    } catch {
      return [];
    }
  }

  killFfmpeg() {
    for (const pid of this.ffmpegProcesses()) {
      try { process.kill(pid, 'SIGKILL'); } catch { }
    }
  }

  /** Sidecars are spawned by the server; make sure none outlive it. */
  async reapSidecars() {
    const start = this.profile.sidecarPortStart;
    for (let port = start; port < start + 8; port++) {
      for (const pid of listeners(port)) {
        try { process.kill(pid, 'SIGTERM'); } catch { }
      }
    }
    await sleep(300);
    for (let port = start; port < start + 8; port++) {
      for (const pid of listeners(port)) {
        try { process.kill(pid, 'SIGKILL'); } catch { }
      }
    }
  }

  /** ffmpeg could not open its RTP input: almost always another process holding the recorder's UDP port. */
  ffmpegInputErrors() {
    return (this.log().match(/Error opening input: Invalid data found when processing input/g) || []).length;
  }

  log() {
    try { return fs.readFileSync(this.logPath, 'utf8'); } catch { return ''; }
  }
}
