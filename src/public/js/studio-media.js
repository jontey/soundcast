/* Native microphone and monitor controls for the shared studio.
 *
 * Uses window.SoundcastSignaling.SignalingChannel for the WebSocket and adds
 * a generation counter so a stale getUserMedia cannot attach after stop().
 * stop() is the recoverable pause; dispose() is the terminal teardown.
 */
(function () {
  const { SignalingChannel } = window.SoundcastSignaling;

  const iceServers = [
    { urls: ['stun:stun.l.google.com:19302'] },
    { urls: ['stun:stun1.l.google.com:19302'] }
  ];

  const RNNOISE_BASE = '/vendor/web-noise-suppressor';
  let rnnoiseModule = null;
  let rnnoiseWasm = null;
  const workletContexts = new WeakSet();

  // RNNoise needs a 48 kHz context. Returns null when the browser cannot run it.
  async function createRnnoiseNode(context) {
    if (typeof AudioWorkletNode === 'undefined' || context.sampleRate !== 48000) return null;
    rnnoiseModule ||= import(`${RNNOISE_BASE}/index.js`);
    const { RnnoiseWorkletNode, loadRnnoise } = await rnnoiseModule;
    rnnoiseWasm ||= loadRnnoise({ url: `${RNNOISE_BASE}/rnnoise.wasm`, simdUrl: `${RNNOISE_BASE}/rnnoise_simd.wasm` });
    const wasmBinary = await rnnoiseWasm;
    if (!workletContexts.has(context)) {
      await context.audioWorklet.addModule(`${RNNOISE_BASE}/rnnoise/workletProcessor.js`);
      workletContexts.add(context);
    }
    return new RnnoiseWorkletNode(context, { wasmBinary, maxChannels: 1 });
  }

  class PublisherMedia {
    constructor({ onStatus, onDevices, onLevel, onListeners, onNoiseSuppression, onRemoteNoiseSuppression }) {
      this.onStatus = onStatus;
      this.onDevices = onDevices;
      this.onLevel = onLevel;
      this.onListeners = onListeners;
      // Called with the setting actually in effect; onRemoteNoiseSuppression when the owner asked for it.
      this.onNoiseSuppression = onNoiseSuppression || (() => {});
      this.onRemoteNoiseSuppression = onRemoteNoiseSuppression || (() => {});
      this.noiseSuppression = false;
      this.muted = false;
      this.source = null;
      this.analyser = null;
      this.rnnoise = null;
      this.denoised = null;
      this.socket = null;
      this.transport = null;
      this.producer = null;
      this.stream = null;
      this.audioContext = null;
      this.meterTimer = null;
      this.active = false;
      this.stopping = false;
      this.disposed = false;
      this.generation = 0;
      this.channelId = null;
    }

    async start({ publisherId, channelName, deviceId, noiseSuppression = this.noiseSuppression, muted = false }) {
      await this.stop();
      if (this.disposed) throw new Error('Publisher disposed');
      this.stopping = false;
      const generation = ++this.generation;
      this.channelId = channelName;
      this.noiseSuppression = noiseSuppression;
      this.muted = muted;
      try {
        this.onStatus('Requesting microphone…');
        // The browser's own suppression stays off: RNNoise does the work, or the browser's is switched on as the fallback.
        const constraints = { echoCancellation: true, noiseSuppression: false, autoGainControl: true };
        if (deviceId) constraints.deviceId = { ideal: deviceId };
        const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
        if (generation !== this.generation) { stream.getTracks().forEach((t) => t.stop()); return; }
        this.stream = stream;
        await this.refreshDevices();
        this.startMeter();
        await this.applyNoiseSuppression();
        if (generation !== this.generation) return;
        this.onNoiseSuppression(this.noiseSuppression);

        this.onStatus('Connecting microphone…');
        this.socket = await SignalingChannel.open('/ws');
        if (generation !== this.generation) { this.socket.dispose(); return; }
        this.socket.onEvent = (message) => {
          if (message.action === 'listener-count') this.onListeners(message.data?.count || 0);
          if (message.action === 'noise-suppression') {
            const enabled = message.data?.enabled === true;
            this.onRemoteNoiseSuppression(enabled);
            this.setNoiseSuppression(enabled).catch(() => {});
          }
          if (message.action === 'error') this.onStatus(message.data?.message || 'Broadcast error');
        };
        this.socket.onClose = () => {
          if (this.active && !this.stopping) {
            this.stopping = true;
            this.releaseLocal();
            this.onStatus('Disconnected. Press Go live to reconnect.');
          }
        };

        const caps = await this.socket.request('get-rtpCapabilities', {}, 'rtpCapabilities');
        const device = new mediasoupClient.Device();
        await device.load({ routerRtpCapabilities: caps.data });
        const created = await this.socket.request('create-publisher-transport', {
          channelId: this.channelId,
          publisherId,
          noiseSuppression: this.noiseSuppression
        }, 'publisher-transport-created');
        this.transport = device.createSendTransport({ ...created.data, iceServers });
        this.transport.on('connect', ({ dtlsParameters }, callback, errback) => {
          this.socket.request('connect-publisher-transport', { dtlsParameters }, 'publisher-transport-connected')
            .then(callback, errback);
        });
        this.transport.on('produce', ({ rtpParameters }, callback, errback) => {
          this.socket.request('produce-audio', { channelId: this.channelId, rtpParameters }, 'produced')
            .then((message) => callback({ id: message.data.id }), errback);
        });
        this.transport.on('connectionstatechange', (state) => {
          if ((state === 'failed' || state === 'closed') && !this.stopping) {
            this.stop().catch(() => {});
            this.onStatus('Connection lost. Press Go live to retry.');
          }
        });
        this.producer = await this.transport.produce({ track: this.outgoingTrack() });
        if (generation !== this.generation) { this.producer.close(); return; }
        this.active = true;
        this.onStatus(`Broadcasting to ${channelName}`);
      } catch (error) {
        await this.stop();
        this.onStatus(error.message);
        throw error;
      }
    }

    async refreshDevices() {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const selectedId = this.stream?.getAudioTracks()[0]?.getSettings()?.deviceId;
      this.onDevices(devices.filter((device) => device.kind === 'audioinput'), selectedId);
    }

    // The meter reads what listeners hear, so it shows the effect of noise suppression.
    startMeter() {
      try {
        try {
          this.audioContext = new AudioContext({ sampleRate: 48000 });
          this.source = this.audioContext.createMediaStreamSource(this.stream);
        } catch {
          // Firefox will not mix a 44.1 kHz mic into a 48 kHz context; meter only, no RNNoise.
          this.audioContext?.close().catch(() => {});
          this.audioContext = new AudioContext();
          this.source = this.audioContext.createMediaStreamSource(this.stream);
        }
        this.analyser = this.audioContext.createAnalyser();
        this.analyser.fftSize = 512;
        this.source.connect(this.analyser);
        const samples = new Uint8Array(this.analyser.frequencyBinCount);
        this.meterTimer = setInterval(() => {
          this.analyser.getByteFrequencyData(samples);
          const average = samples.reduce((sum, value) => sum + value, 0) / samples.length;
          this.onLevel(Math.min(100, Math.round(average * 1.2)));
        }, 100);
      } catch { this.onLevel(0); }
    }

    outgoingTrack() {
      return (this.denoised || this.stream).getAudioTracks()[0];
    }

    // Wire the mic straight through, or through RNNoise. Falls back to the browser's suppression.
    // Returns the previous RNNoise output so the caller can stop it once the producer has switched.
    async applyNoiseSuppression() {
      const raw = this.stream?.getAudioTracks()[0];
      const previous = this.denoised;
      if (!raw) return previous;
      this.source?.disconnect();
      this.rnnoise?.disconnect();
      this.rnnoise?.destroy?.();
      this.rnnoise = null;
      this.denoised = null;
      let browserSuppression = false;
      if (this.noiseSuppression) {
        try {
          if (!this.audioContext || !this.source) throw new Error('No audio graph');
          if (this.audioContext.state === 'suspended') await this.audioContext.resume();
          this.rnnoise = await createRnnoiseNode(this.audioContext);
        } catch (error) {
          console.warn('RNNoise unavailable, using browser noise suppression', error);
          this.rnnoise = null;
        }
        browserSuppression = !this.rnnoise;
      }
      await raw.applyConstraints({ noiseSuppression: browserSuppression }).catch(() => {});
      if (this.rnnoise) {
        const destination = this.audioContext.createMediaStreamDestination();
        this.source.connect(this.rnnoise);
        this.rnnoise.connect(destination);
        this.rnnoise.connect(this.analyser);
        this.denoised = destination.stream;
      } else if (this.source && this.analyser) {
        this.source.connect(this.analyser);
      }
      this.setMuted(this.muted);
      return previous;
    }

    async setNoiseSuppression(enabled) {
      if (this.busyNoise) await this.busyNoise.catch(() => {});
      const run = (async () => {
        this.noiseSuppression = enabled;
        if (this.stream) {
          const previous = await this.applyNoiseSuppression();
          if (this.producer && !this.producer.closed) await this.producer.replaceTrack({ track: this.outgoingTrack() });
          previous?.getTracks().forEach((track) => track.stop());
          if (this.socket?.socket.readyState === WebSocket.OPEN) {
            this.socket.socket.send(JSON.stringify({ action: 'noise-suppression-state', data: { enabled } }));
          }
        }
        this.onNoiseSuppression(enabled);
      })();
      this.busyNoise = run;
      try { await run; } finally { if (this.busyNoise === run) this.busyNoise = null; }
    }

    setMuted(muted) {
      this.muted = muted;
      for (const track of [...(this.stream?.getAudioTracks() || []), ...(this.denoised?.getAudioTracks() || [])]) track.enabled = !muted;
    }

    releaseLocal() {
      this.active = false;
      this.producer?.close();
      this.transport?.close();
      this.stream?.getTracks().forEach((track) => track.stop());
      this.denoised?.getTracks().forEach((track) => track.stop());
      this.rnnoise?.destroy?.();
      if (this.meterTimer) clearInterval(this.meterTimer);
      this.audioContext?.close().catch(() => {});
      this.producer = null;
      this.transport = null;
      this.stream = null;
      this.denoised = null;
      this.rnnoise = null;
      this.source = null;
      this.analyser = null;
      this.audioContext = null;
      this.meterTimer = null;
      this.onLevel(0);
      this.onListeners(0);
    }

    // Recoverable pause. Keeps the instance reusable.
    async stop() {
      this.stopping = true;
      this.generation++;
      if (this.socket?.socket.readyState === WebSocket.OPEN && this.active) {
        await this.socket.request('stop-broadcasting', { channelId: this.channelId }, 'broadcasting-stopped').catch(() => {});
      }
      this.releaseLocal();
      this.socket?.dispose();
      this.socket = null;
      this.channelId = null;
    }

    // Terminal teardown. Idempotent. The instance must not be reused.
    async dispose() {
      if (this.disposed) return;
      this.disposed = true;
      await this.stop();
    }
  }

  class ListenerMedia {
    constructor({ audio, onStatus, onTracks }) {
      this.audio = audio;
      this.onStatus = onStatus;
      this.onTracks = onTracks;
      this.socket = null;
      this.transport = null;
      this.consumers = new Map();
      this.stream = null;
      this.active = false;
      this.stopping = false;
      this.disposed = false;
      this.generation = 0;
    }

    async start({ channelName }) {
      await this.stop();
      if (this.disposed) throw new Error('Listener disposed');
      this.stopping = false;
      const generation = ++this.generation;
      try {
        this.onStatus(`Connecting to ${channelName}…`);
        this.socket = await SignalingChannel.open('/ws');
        if (generation !== this.generation) { this.socket.dispose(); return; }
        this.socket.onEvent = (message) => {
          if (message.action === 'consumer-created') this.addConsumers(message.data).catch((error) => this.onStatus(error.message));
          if (message.action === 'producer-stopped') this.removeProducer(message.data?.producerId);
          if (message.action === 'error') this.onStatus(message.data?.message || 'Monitor error');
        };
        this.socket.onClose = () => {
          if (this.active && !this.stopping) {
            this.stopping = true;
            this.releaseLocal();
            this.onStatus('Monitor disconnected. Press Start listening to reconnect.');
          }
        };
        const caps = await this.socket.request('get-rtpCapabilities', {}, 'rtpCapabilities');
        const device = new mediasoupClient.Device();
        await device.load({ routerRtpCapabilities: caps.data });
        const created = await this.socket.request('create-listener-transport', {
          channelId: channelName,
          displayName: 'Studio monitor'
        }, 'listener-transport-created');
        this.transport = device.createRecvTransport({ ...created.data, iceServers });
        this.transport.on('connect', ({ dtlsParameters }, callback, errback) => {
          this.socket.request('connect-listener-transport', { dtlsParameters }, 'listener-transport-connected')
            .then(callback, errback);
        });
        this.transport.on('connectionstatechange', (state) => {
          if ((state === 'failed' || state === 'closed') && !this.stopping) {
            this.stop().catch(() => {});
            this.onStatus('Monitor connection lost. Press Start listening to retry.');
          }
        });
        this.stream = new MediaStream();
        this.audio.srcObject = this.stream;
        this.active = true;
        const response = await this.socket.request('consume-audio', {
          rtpCapabilities: device.rtpCapabilities
        }, ['consumer-created', 'waiting-for-publisher']);
        if (generation !== this.generation) return;
        if (response.action === 'consumer-created') await this.addConsumers(response.data);
        else this.onStatus(`Waiting for a publisher on ${channelName}`);
      } catch (error) {
        await this.stop();
        this.onStatus(error.message);
        throw error;
      }
    }

    async addConsumers(data) {
      for (const item of Array.isArray(data) ? data : [data]) {
        if (!item || this.consumers.has(item.producerId)) continue;
        const consumer = await this.transport.consume(item);
        this.consumers.set(item.producerId, consumer);
        this.stream.addTrack(consumer.track);
      }
      this.onTracks(this.consumers.size);
      if (this.consumers.size) {
        this.onStatus(`Listening to ${this.consumers.size} publisher${this.consumers.size === 1 ? '' : 's'}`);
        this.audio.play().catch(() => this.onStatus('Press play to hear the monitor'));
      }
    }

    removeProducer(producerId) {
      const consumer = this.consumers.get(producerId);
      if (!consumer) return;
      consumer.close();
      this.stream?.removeTrack(consumer.track);
      this.consumers.delete(producerId);
      this.onTracks(this.consumers.size);
      if (!this.consumers.size) this.onStatus('Waiting for publisher');
    }

    releaseLocal() {
      this.active = false;
      for (const consumer of this.consumers.values()) consumer.close();
      this.consumers.clear();
      this.transport?.close();
      this.transport = null;
      this.stream = null;
      this.audio.srcObject = null;
      this.onTracks(0);
    }

    async stop() {
      this.stopping = true;
      this.generation++;
      if (this.socket?.socket.readyState === WebSocket.OPEN && this.active) {
        await this.socket.request('leave-channel', {}, 'left-channel').catch(() => {});
      }
      this.releaseLocal();
      this.socket?.dispose();
      this.socket = null;
    }

    async dispose() {
      if (this.disposed) return;
      this.disposed = true;
      await this.stop();
    }
  }

  window.SoundcastStudioMedia = { PublisherMedia, ListenerMedia };
})();
