// Stub ASR sidecar: the HTTP contract of asr-sidecar/app.py without the model, so tests are
// deterministic and need no MLX, Python or model download.
//   GET  /health                    -> { ready: true, model }
//   POST /api/v1/transcribe/stream  -> NDJSON lines {type:'partial'|'final', text}; 400 on empty audio / wrong model
//   GET  /api/v1/transcribe/sse     -> SSE "data: {type:'final', text}" for each ~second of FIFO PCM
// Every request is appended as one JSON line to $STUB_SIDECAR_LOG, so tests can check what was sent.
import http from 'node:http';
import fs from 'node:fs';

const PORT = Number(process.env.PORT || 8765);
const HOST = process.env.HOST === '0.0.0.0' ? '127.0.0.1' : (process.env.HOST || '127.0.0.1');
const MODEL_ID = process.env.ASR_MODEL_ID || 'mlx-community/Qwen3-ASR-0.6B-8bit';
const LOG = process.env.STUB_SIDECAR_LOG || '';
let segmentCount = 0;

function log(entry) {
  if (!LOG) return;
  try { fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), port: PORT, ...entry }) + '\n'); } catch { }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function transcribeStream(req, res) {
  const body = await readBody(req);
  const form = await new Request('http://stub/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] || '' }, body }).formData();
  const model = form.get('model') || MODEL_ID;
  const audio = form.get('audio');
  if (model !== MODEL_ID) return json(res, 400, { error: `Unsupported model '${model}'. This sidecar is pinned to '${MODEL_ID}'.` });
  const bytes = audio && typeof audio.arrayBuffer === 'function' ? Buffer.from(await audio.arrayBuffer()) : Buffer.alloc(0);
  if (!bytes.length) return json(res, 400, { error: 'Empty audio payload' });
  const ogg = bytes.subarray(0, 4).toString('latin1') === 'OggS';
  segmentCount += 1;
  const text = ogg ? `stub transcript segment ${segmentCount}` : '';
  log({ kind: 'stream', filename: audio.name, bytes: bytes.length, ogg, text, language: form.get('language') || null });
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  if (!ogg) res.write(JSON.stringify({ type: 'error', error: 'not an ogg payload' }) + '\n');
  if (text) res.write(JSON.stringify({ type: 'partial', text }) + '\n');
  res.end(JSON.stringify({ type: 'final', text }) + '\n');
}

function transcribeSse(req, res, url) {
  const fifoPath = url.searchParams.get('fifo_path') || process.env.FIFO_PATH;
  if (!fifoPath) return json(res, 400, { error: 'No FIFO path provided. Pass ?fifo_path=... or set FIFO_PATH env var.' });
  if (!fs.existsSync(fifoPath)) return json(res, 404, { error: `FIFO does not exist: ${fifoPath}` });
  log({ kind: 'sse', fifoPath });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const bytesPerSecond = 16000 * 2;
  let pending = 0;
  let count = 0;
  const stream = fs.createReadStream(fifoPath);
  stream.on('data', chunk => {
    pending += chunk.length;
    while (pending >= bytesPerSecond) {
      pending -= bytesPerSecond;
      count += 1;
      res.write(`data: ${JSON.stringify({ type: 'final', text: `stub streaming second ${count}` })}\n\n`);
    }
  });
  const end = () => { try { res.end(); } catch { } };
  stream.on('end', end);
  stream.on('error', error => { try { res.write(`data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`); } catch { } end(); });
  req.on('close', () => stream.destroy());
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'stub'}`);
  if (req.method === 'GET' && url.pathname === '/health') {
    return json(res, 200, { ready: true, model: MODEL_ID, stub: true, ...(process.env.FIFO_PATH ? { fifo_path: process.env.FIFO_PATH, fifo_mode: true } : {}) });
  }
  if (req.method === 'GET' && url.pathname === '/') return json(res, 200, { service: 'soundcast-asr-stub', model: MODEL_ID });
  if (req.method === 'POST' && url.pathname === '/api/v1/transcribe/stream') {
    return transcribeStream(req, res).catch(error => json(res, 500, { error: error.message }));
  }
  if (req.method === 'GET' && url.pathname === '/api/v1/transcribe/sse') return transcribeSse(req, res, url);
  json(res, 404, { error: 'not found' });
});

server.listen(PORT, HOST, () => log({ kind: 'listening' }));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { server.close(); process.exit(0); });
