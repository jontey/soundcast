// Ports, directories and the ASR mode for a test run. Every value can be overridden by env.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { NEW_BUILD_DIR, STUB_SIDECAR_SCRIPT, REAL_SIDECAR_SCRIPT, findFreePort, findFreeBlock } from './server.mjs';

const env = process.env;
const int = (name, fallback) => (env[name] ? parseInt(env[name], 10) : fallback);

export const TMP_ROOT = env.SC_TEST_TMP || path.join(os.tmpdir(), 'soundcast-tests');
export const OLD_BUILD_DIR = env.SC_OLD_BUILD || '/tmp/sc-sharpen/old';

/**
 * ASR mode: 'stub' (default) runs tests/stub-sidecar, which speaks the sidecar's HTTP contract
 * and returns fixed text. 'real' runs the MLX sidecar (asr-sidecar/) with long timeouts.
 */
export const ASR_MODE = env.SC_ASR === 'real' ? 'real' : 'stub';

const BASE = {
  new: { port: int('SC_NEW_PORT', 15100), rtc: [int('SC_NEW_RTC_MIN', 47200), int('SC_NEW_RTC_MAX', 47299)], rtp: [int('SC_NEW_RTP_MIN', 52200), int('SC_NEW_RTP_MAX', 52299)], sidecar: int('SC_NEW_SIDECAR_PORT', 9500) },
  old: { port: int('SC_OLD_PORT', 15200), rtc: [int('SC_OLD_RTC_MIN', 47300), int('SC_OLD_RTC_MAX', 47399)], rtp: [int('SC_OLD_RTP_MIN', 52300), int('SC_OLD_RTP_MAX', 52399)], sidecar: int('SC_OLD_SIDECAR_PORT', 9600) }
};

export function timeouts(mode = ASR_MODE) {
  // The real sidecar loads its model on the first segment (40 s or more when cold).
  return mode === 'real'
    ? { transcriptMs: int('SC_TRANSCRIPT_TIMEOUT_MS', 240000), sidecarHealthMs: 180000 }
    : { transcriptMs: int('SC_TRANSCRIPT_TIMEOUT_MS', 60000), sidecarHealthMs: 30000 };
}

/** A fresh profile for one server; `label` names its work dir. */
export async function makeProfile(build, label, { asrMode = ASR_MODE, extraEnv = {} } = {}) {
  const base = BASE[build];
  const workDir = path.join(TMP_ROOT, `${label}-${build}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });
  return {
    build,
    buildDir: build === 'new' ? NEW_BUILD_DIR : OLD_BUILD_DIR,
    port: await findFreePort(base.port),
    rtc: base.rtc,
    rtp: base.rtp,
    sidecarPortStart: await findFreeBlock(base.sidecar),
    // Both builds ship the same sidecar; the new build's copy has the prepared venv.
    sidecarScript: asrMode === 'real' ? REAL_SIDECAR_SCRIPT : STUB_SIDECAR_SCRIPT,
    sidecarHealthTimeoutMs: timeouts(asrMode).sidecarHealthMs,
    asrMode,
    workDir,
    extraEnv
  };
}

/**
 * Microphone input for the fake capture device. The stub needs any audio, so a tone is
 * generated; the real sidecar needs speech, so SC_TEST_SPEECH_WAV (default /tmp/sc-test/speech.wav).
 */
export function audioFile(asrMode = ASR_MODE) {
  if (asrMode === 'real') {
    const speech = env.SC_TEST_SPEECH_WAV || '/tmp/sc-test/speech.wav';
    if (!fs.existsSync(speech)) throw new Error(`SC_ASR=real needs a spoken-English WAV at ${speech} (set SC_TEST_SPEECH_WAV)`);
    return speech;
  }
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const tone = path.join(TMP_ROOT, 'tone.wav');
  if (!fs.existsSync(tone)) {
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', tone]);
  }
  return tone;
}
