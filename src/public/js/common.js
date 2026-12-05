// Listener page helpers: ICE server selection and the playback level meter.

// Default STUN servers, used when the server config lists none.
function getIceServers() {
  return [
    { urls: ['stun:stun.l.google.com:19302'] },
    { urls: ['stun:stun1.l.google.com:19302'] },
    // Add your TURN server here if needed for production
    // { urls: ['turn:turn.example.com:443'], username: 'username', credential: 'credential' }
  ];
}

// ICE servers from the listener config, falling back to the defaults.
function getIceServersFromConfig(config) {
  if (config && Array.isArray(config.iceServers) && config.iceServers.length > 0) {
    return config.iceServers;
  }
  // Fallback to default STUN servers
  return getIceServers();
}

// Create a simple audio meter
function createAudioMeter(audioContext, clipLevel = 0.98, averaging = 0.95, clipLag = 750) {
  const processor = audioContext.createScriptProcessor(512);
  processor.onaudioprocess = volumeAudioProcess;
  processor.clipping = false;
  processor.lastClip = 0;
  processor.volume = 0;
  processor.clipLevel = clipLevel;
  processor.averaging = averaging;
  processor.clipLag = clipLag;

  // This will have no effect, since we don't copy the input to the output,
  // but works around a current Chrome bug.
  processor.connect(audioContext.destination);

  processor.checkClipping = function() {
    if (!this.clipping) return false;
    if ((this.lastClip + this.clipLag) < window.performance.now()) this.clipping = false;
    return this.clipping;
  };

  processor.shutdown = function() {
    this.disconnect();
    this.onaudioprocess = null;
  };

  return processor;
}

function volumeAudioProcess(event) {
  const buf = event.inputBuffer.getChannelData(0);
  const bufLength = buf.length;
  let sum = 0;
  let x;

  // Do a root-mean-square on the samples: sum up the squares...
  for (let i = 0; i < bufLength; i++) {
    x = buf[i];
    if (Math.abs(x) >= this.clipLevel) {
      this.clipping = true;
      this.lastClip = window.performance.now();
    }
    sum += x * x;
  }

  // ... then take the square root of the sum.
  const rms = Math.sqrt(sum / bufLength);

  // Now smooth this out with the averaging factor applied
  // to the previous sample - take the max here because we
  // want "fast attack, slow release."
  this.volume = Math.max(rms, this.volume * this.averaging);
}

// Update audio meter UI
function updateAudioMeter(meter, meterElement) {
  if (!meter || !meterElement) return;
  
  const volume = meter.volume * 100;
  meterElement.style.width = volume + '%';
  
  if (meter.checkClipping()) {
    meterElement.style.backgroundColor = '#e74c3c';
  } else {
    meterElement.style.backgroundColor = '#3498db';
  }
}
