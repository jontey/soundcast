// Real WebRTC publishers and listeners in Chromium, driven over the /ws signalling protocol
// shared by both builds. Each actor is its own browser context so it can carry its own session.
import { chromium, webkit } from 'playwright';

const HARNESS_PATH = '/__sc_test_harness__';

// Runs in the page. Only the signalling actions both builds share are used.
const HARNESS_SCRIPT = `
window.harness = (() => {
  let socket = null;
  const waiters = [];
  const pushed = [];
  let device = null;
  let sendTransport = null;
  let recvTransport = null;
  let producer = null;
  let producedId = null;
  const consumers = new Map();

  function open() {
    if (socket && socket.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('ws error'));
      socket.onclose = event => { window.__wsClosed = { code: event.code, reason: event.reason }; for (const w of waiters.splice(0)) w.reject(new Error('ws closed')); };
      socket.onmessage = event => {
        let message; try { message = JSON.parse(event.data); } catch { return; }
        const action = message.action || message.type;
        if (action === 'error') {
          const w = waiters.shift();
          if (w) return w.reject(new Error(message.data && message.data.message || 'error'));
          pushed.push(message); return;
        }
        const index = waiters.findIndex(w => w.responses.includes(action));
        if (index !== -1) return waiters.splice(index, 1)[0].resolve(message);
        pushed.push(message);
        if (action === 'consumer-created' && recvTransport) addConsumers(message.data);
        if (action === 'producer-stopped') consumers.delete(message.data && message.data.producerId);
      };
    });
  }

  function request(action, data, responses) {
    return new Promise((resolve, reject) => {
      const w = { responses: [].concat(responses), resolve, reject };
      waiters.push(w);
      setTimeout(() => { const i = waiters.indexOf(w); if (i !== -1) { waiters.splice(i, 1); reject(new Error(action + ' timed out')); } }, 12000);
      socket.send(JSON.stringify({ action, data }));
    });
  }

  async function loadDevice() {
    if (device) return;
    const caps = await request('get-rtpCapabilities', {}, 'rtpCapabilities');
    device = new mediasoupClient.Device();
    await device.load({ routerRtpCapabilities: caps.data });
  }

  async function addConsumers(data) {
    for (const item of [].concat(data || [])) {
      if (!item || consumers.has(item.producerId)) continue;
      const consumer = await recvTransport.consume(item);
      consumers.set(item.producerId, consumer);
      const audio = new Audio(); audio.srcObject = new MediaStream([consumer.track]); audio.play().catch(() => {});
    }
  }

  return {
    pushed,
    async publish(channelId, publisherId) {
      await open(); await loadDevice();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const created = await request('create-publisher-transport', { channelId, publisherId }, 'publisher-transport-created');
      sendTransport = device.createSendTransport(created.data);
      sendTransport.on('connect', ({ dtlsParameters }, cb, eb) => request('connect-publisher-transport', { dtlsParameters }, 'publisher-transport-connected').then(() => cb(), eb));
      sendTransport.on('produce', ({ rtpParameters }, cb, eb) => request('produce-audio', { channelId, rtpParameters }, 'produced').then(m => { producedId = m.data.id; cb({ id: m.data.id }); }, eb));
      producer = await sendTransport.produce({ track: stream.getAudioTracks()[0] });
      return { producerId: producedId };
    },
    async stopPublishing(channelId) {
      const res = await request('stop-broadcasting', { channelId }, 'broadcasting-stopped');
      try { producer && producer.close(); sendTransport && sendTransport.close(); } catch {}
      return res.action;
    },
    async listen(channelId) {
      await open(); await loadDevice();
      const created = await request('create-listener-transport', { channelId, displayName: 'test listener' }, 'listener-transport-created');
      recvTransport = device.createRecvTransport(created.data);
      recvTransport.on('connect', ({ dtlsParameters }, cb, eb) => request('connect-listener-transport', { dtlsParameters }, 'listener-transport-connected').then(() => cb(), eb));
      const res = await request('consume-audio', { rtpCapabilities: device.rtpCapabilities }, ['consumer-created', 'waiting-for-publisher']);
      if (res.action === 'consumer-created') await addConsumers(res.data);
      return res.action;
    },
    async listenerStats() {
      const out = [];
      for (const [producerId, consumer] of consumers) {
        let bytesReceived = 0;
        const stats = await consumer.getStats();
        stats.forEach(s => { if (s.type === 'inbound-rtp') bytesReceived += s.bytesReceived || 0; });
        out.push({ producerId, kind: consumer.track.kind, readyState: consumer.track.readyState, bytesReceived });
      }
      return out;
    },
    async publisherStats() {
      if (!producer) return null;
      let bytesSent = 0;
      const stats = await producer.getStats();
      stats.forEach(s => { if (s.type === 'outbound-rtp') bytesSent += s.bytesSent || 0; });
      return { readyState: producer.track && producer.track.readyState, bytesSent };
    },
    pushedMessages() { return pushed.map(m => ({ action: m.action || m.type, data: m.data })); },
    send(raw) { socket.send(raw); },
    async ping() { await open(); const r = await request('get-rtpCapabilities', {}, 'rtpCapabilities'); return Boolean(r.data); },
    socketClosed() { return window.__wsClosed || null; },
    close() { try { socket.close(); } catch {} }
  };
})();
`;

const HARNESS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>harness</title>
<script src="/js/bundles/mediasoup-client.js"></script>
<script>${HARNESS_SCRIPT}</script></head><body>harness</body></html>`;

export class MediaLab {
  static async launch({ audioFile }) {
    const lab = new MediaLab();
    const args = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
    if (audioFile) args.push(`--use-file-for-fake-audio-capture=${audioFile}`);
    lab.browser = await chromium.launch({ args });
    return lab;
  }

  /**
   * A page on `base` loaded with the harness; `cookie` is "soundcast_session=..." or ''.
   * engine 'webkit' gives a Safari-engine listener (no fake microphone, so it cannot publish).
   */
  async actor(base, cookie = '', { engine = 'chromium' } = {}) {
    if (engine === 'webkit' && !this.webkit) this.webkit = await webkit.launch();
    const context = engine === 'webkit'
      ? await this.webkit.newContext()
      : await this.browser.newContext({ permissions: ['microphone'] });
    if (cookie) {
      const [name, value] = cookie.split('=');
      await context.addCookies([{ name, value, url: base, httpOnly: true, sameSite: 'Strict' }]);
    }
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route(base + HARNESS_PATH, route => route.fulfill({ status: 200, contentType: 'text/html', body: HARNESS_HTML }));
    await page.goto(base + HARNESS_PATH);
    await page.waitForFunction(() => window.mediasoupClient && window.harness);
    const call = (method, ...args) => page.evaluate(([m, a]) => window.harness[m](...a), [method, args]);
    return { page, context, errors, call, close: () => context.close().catch(() => { }) };
  }

  async close() {
    await this.browser?.close().catch(() => { });
    await this.webkit?.close().catch(() => { });
  }
}

/** Poll a listener until it has `count` live tracks that are receiving bytes. */
export async function waitForLiveAudio(actor, { count = 1, timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let stats = [];
  while (Date.now() < deadline) {
    stats = await actor.call('listenerStats');
    if (stats.length >= count && stats.every(s => s.readyState === 'live' && s.bytesReceived > 0)) return stats;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return stats;
}
