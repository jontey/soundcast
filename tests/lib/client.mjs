// HTTP client with one session cookie, and a WebSocket client that records every message.

export class HttpClient {
  constructor(base) {
    this.base = base;
    this.cookie = '';
  }

  async request(method, url, body) {
    const headers = {};
    if (this.cookie) headers.cookie = this.cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(this.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const match = setCookie.match(/soundcast_session=([^;]*)/);
      if (match) this.cookie = match[1] ? `soundcast_session=${match[1]}` : '';
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { }
    return { status: res.status, body: json, text, headers: res.headers };
  }

  get(url) { return this.request('GET', url); }
  post(url, body = {}) { return this.request('POST', url, body); }
  put(url, body = {}) { return this.request('PUT', url, body); }
}

/** A recorded WebSocket. `messages` holds parsed JSON frames (binary frames as {binary: n bytes}). */
export class RecordedSocket {
  static open(url, { cookie = '' } = {}) {
    return new Promise((resolve, reject) => {
      const rs = new RecordedSocket(url, cookie);
      const timer = setTimeout(() => reject(new Error(`WebSocket ${url} did not open`)), 10000);
      rs.ws.addEventListener('open', () => { clearTimeout(timer); resolve(rs); }, { once: true });
      rs.ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`WebSocket ${url} failed`)); }, { once: true });
    });
  }

  constructor(url, cookie) {
    this.url = url;
    this.messages = [];
    this.closed = null;
    this.waiters = [];
    this.closeWaiters = [];
    // Node's built-in WebSocket (undici) accepts extra headers, which carries the session cookie.
    this.ws = new WebSocket(url, { headers: cookie ? { cookie } : {} });
    this.ws.binaryType = 'arraybuffer';
    this.ws.addEventListener('message', event => {
      let message;
      if (typeof event.data !== 'string') message = { binary: event.data.byteLength };
      else {
        try { message = JSON.parse(event.data); } catch { message = { unparsed: event.data }; }
      }
      this.messages.push(message);
      this.flush();
    });
    this.ws.addEventListener('close', event => {
      this.closed = { code: event.code, reason: event.reason };
      for (const resolve of this.closeWaiters.splice(0)) resolve(this.closed);
      this.flush();
    });
    this.ws.addEventListener('error', () => { });
  }

  flush() {
    for (const waiter of [...this.waiters]) {
      const found = waiter.check();
      if (found !== undefined) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(found);
      }
    }
  }

  /** Resolve with the first message (from index `from`) matching `predicate`, or null on timeout. */
  waitFor(predicate, { timeoutMs = 10000, from = 0 } = {}) {
    return new Promise(resolve => {
      const waiter = {
        check: () => this.messages.slice(from).find(predicate),
        resolve,
        timer: null
      };
      const now = waiter.check();
      if (now !== undefined) return resolve(now);
      waiter.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        resolve(null);
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  waitClosed(timeoutMs = 10000) {
    return new Promise(resolve => {
      if (this.closed) return resolve(this.closed);
      const timer = setTimeout(() => resolve(null), timeoutMs);
      this.closeWaiters.push(closed => { clearTimeout(timer); resolve(closed); });
    });
  }

  send(payload) {
    this.ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
  }

  close() {
    try { this.ws.close(); } catch { }
  }
}
