import { S3MultipartUploader } from '../lib/s3-uploader.js';

let activeSession = null;

function pickMimeType(videoEnabled) {
  const candidates = videoEnabled
    ? [
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm',
      ]
    : ['audio/webm;codecs=opus', 'audio/webm'];
  return candidates.find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

function getVideoConstraints(resolution, streamId) {
  const dims =
    resolution === '720p'
      ? { maxWidth: 1280, maxHeight: 720 }
      : { maxWidth: 1920, maxHeight: 1080 };
  return {
    mandatory: {
      chromeMediaSource: 'tab',
      chromeMediaSourceId: streamId,
      maxWidth: dims.maxWidth,
      maxHeight: dims.maxHeight,
      maxFrameRate: 30,
    },
  };
}

function sendToBackground(type, payload = {}) {
  chrome.runtime.sendMessage({ target: 'background', type, payload }).catch(() => {});
}

async function startCapture(config) {
  if (activeSession) {
    throw new Error('A recording session is already active');
  }

  const {
    streamId,
    captureVideo = true,
    captureTabAudio = true,
    captureMic = true,
    videoResolution = '1080p',
    apiBaseUrl,
    authToken,
    chunkSizeMb = 5,
    keyTemplate,
    meeting,
  } = config;

  const isAudioOnly = !captureVideo || videoResolution === 'audio';

  // Capture active tab video + ALL tab audio (remote team members even when using headphones)
  const tabStream = await navigator.mediaDevices.getUserMedia({
    audio: captureTabAudio
      ? {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId,
          },
        }
      : false,
    video: !isAudioOnly ? getVideoConstraints(videoResolution, streamId) : false,
  });

  // Capture user's own microphone (headset mic / system mic)
  let micStream = null;
  let micWarning = null;
  if (captureMic) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch {
      micWarning = 'Microphone access is off — recording meeting audio only. Allow mic in Settings to include your voice.';
    }
  }

  // Create AudioContext and FORCE resume (critical in MV3 Offscreen Documents where it starts suspended!)
  const audioCtx = new AudioContext({ sampleRate: 48000 });
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume().catch(() => {});
  }

  const mixDestination = audioCtx.createMediaStreamDestination();
  const compressor = audioCtx.createDynamicsCompressor();
  compressor.threshold.value = -18;
  compressor.knee.value = 18;
  compressor.ratio.value = 4;
  compressor.attack.value = 0.005;
  compressor.release.value = 0.15;
  compressor.connect(mixDestination);

  const tabAnalyser = audioCtx.createAnalyser();
  tabAnalyser.fftSize = 128;
  const micAnalyser = audioCtx.createAnalyser();
  micAnalyser.fftSize = 128;

  const tabAudioTracks = tabStream.getAudioTracks();
  const hasTabAudio = tabAudioTracks.length > 0;
  let tabPlaybackEl = null;

  if (hasTabAudio) {
    // Ensure tab audio track is enabled
    for (const track of tabAudioTracks) {
      track.enabled = true;
    }

    const tabAudioOnlyStream = new MediaStream(tabAudioTracks);

    // Pump WebRTC tab audio through a real <audio> element so:
    // 1. User hears all teammates clearly in headphones/speakers (chrome.tabCapture mutes the tab natively)
    // 2. Chromium actively pulls decoded WebRTC remote audio frames into MediaStreamAudioSourceNode (crbug.com/933677)
    tabPlaybackEl = document.createElement('audio');
    tabPlaybackEl.srcObject = tabAudioOnlyStream;
    tabPlaybackEl.autoplay = true;
    tabPlaybackEl.volume = 1.0;

    let playbackStarted = false;
    try {
      await tabPlaybackEl.play();
      playbackStarted = true;
    } catch {
      playbackStarted = false;
    }

    const tabSource = audioCtx.createMediaStreamSource(tabAudioOnlyStream);
    const tabGain = audioCtx.createGain();
    tabGain.gain.value = 1.0;
    tabSource.connect(tabGain);
    tabGain.connect(tabAnalyser);
    tabGain.connect(compressor);

    // Fallback speaker output if <audio>.play() was blocked
    if (!playbackStarted) {
      tabGain.connect(audioCtx.destination);
    }
  }

  const micAudioTracks = micStream ? micStream.getAudioTracks() : [];
  const hasMicAudio = micAudioTracks.length > 0;
  if (hasMicAudio) {
    for (const track of micAudioTracks) {
      track.enabled = true;
    }
    const micSource = audioCtx.createMediaStreamSource(micStream);
    const micGain = audioCtx.createGain();
    micGain.gain.value = 1.15;
    micSource.connect(micGain);
    micGain.connect(micAnalyser);
    // Connect mic ONLY to recording mix (never to speakers/headphones so zero self-echo)
    micGain.connect(compressor);
  }

  // Re-verify AudioContext is running before attaching mix tracks
  if (audioCtx.state !== 'running') {
    await audioCtx.resume().catch(() => {});
  }

  // Assemble final MediaStream tracks
  const tracks = [];
  if (!isAudioOnly) {
    for (const vt of tabStream.getVideoTracks()) {
      tracks.push(vt);
    }
  }

  if (hasTabAudio || hasMicAudio) {
    if (audioCtx.state === 'running') {
      for (const at of mixDestination.stream.getAudioTracks()) {
        tracks.push(at);
      }
    } else if (hasTabAudio) {
      // Ultimate fallback: pass raw tab audio directly if AudioContext could not resume
      for (const at of tabAudioTracks) {
        tracks.push(at);
      }
    } else if (hasMicAudio) {
      for (const at of micAudioTracks) {
        tracks.push(at);
      }
    }
  }

  const combinedStream = new MediaStream(tracks);
  const mimeType = pickMimeType(!isAudioOnly);

  const uploader = new S3MultipartUploader({
    apiBaseUrl,
    authToken,
    chunkSizeMb,
    onProgress: (progress) => {
      sendToBackground('UPLOAD_PROGRESS', progress);
    },
  });

  await uploader.init({
    platform: meeting.platform || 'meet',
    title: meeting.title || 'Untitled Meeting',
    keyTemplate,
    contentType: mimeType || 'video/webm',
  });

  const recorder = new MediaRecorder(combinedStream, {
    ...(mimeType ? { mimeType } : {}),
    videoBitsPerSecond: videoResolution === '720p' ? 1_800_000 : 3_000_000,
    audioBitsPerSecond: 128_000,
  });

  recorder.ondataavailable = (evt) => {
    if (evt.data && evt.data.size > 0) {
      uploader.appendBlob(evt.data);
    }
  };

  recorder.onerror = (evt) => {
    sendToBackground('RECORDING_ERROR', { message: evt.error?.message || 'MediaRecorder error' });
  };

  // Real-time dual-channel RMS & frequency telemetry (200ms)
  const tabBins = new Uint8Array(tabAnalyser.frequencyBinCount);
  const micBins = new Uint8Array(micAnalyser.frequencyBinCount);

  const telemetryTimer = setInterval(() => {
    if (!activeSession) return;
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    tabAnalyser.getByteFrequencyData(tabBins);
    micAnalyser.getByteFrequencyData(micBins);

    const tabBars = [];
    const micBars = [];
    let energySum = 0;

    for (let i = 0; i < 24; i++) {
      const tVal = hasTabAudio ? (tabBins[i] || 0) / 255 : 0;
      const mVal = hasMicAudio ? (micBins[i] || 0) / 255 : 0;
      tabBars.push(Number(tVal.toFixed(2)));
      micBars.push(Number(mVal.toFixed(2)));
      energySum += Math.max(tVal, mVal);
    }
    const avg = energySum / 24;
    const db = avg > 0.002 ? Math.max(-60, Math.round(20 * Math.log10(avg))) : -60;
    sendToBackground('AUDIO_TELEMETRY', {
      bars: tabBars.map((v, idx) => Number(Math.max(v, micBars[idx]).toFixed(2))),
      tabBars,
      micBars,
      db,
    });
  }, 200);

  recorder.start(4000);

  activeSession = {
    recorder,
    uploader,
    tabStream,
    micStream,
    audioCtx,
    tabPlaybackEl,
    telemetryTimer,
    meeting,
    startedAt: Date.now(),
    micActive: hasMicAudio,
    tabAudioActive: hasTabAudio,
  };

  return {
    recordingId: uploader.recordingId,
    bucket: uploader.bucket,
    key: uploader.key,
    mode: uploader.mode,
    micActive: hasMicAudio,
    tabAudioActive: hasTabAudio,
    audioContextState: audioCtx.state,
    micWarning,
  };
}

function pauseCapture() {
  if (activeSession?.recorder?.state === 'recording') {
    activeSession.recorder.pause();
  }
}

function resumeCapture() {
  if (activeSession?.recorder?.state === 'paused') {
    activeSession.recorder.resume();
  }
}

async function stopCapture(finalMetadata = {}) {
  const session = activeSession;
  if (!session) return null;
  activeSession = null;

  clearInterval(session.telemetryTimer);

  await new Promise((resolve) => {
    if (session.recorder.state === 'inactive') return resolve();
    session.recorder.onstop = () => resolve();
    session.recorder.stop();
  });

  if (session.tabPlaybackEl) {
    session.tabPlaybackEl.pause();
    session.tabPlaybackEl.srcObject = null;
  }

  for (const t of session.tabStream.getTracks()) t.stop();
  if (session.micStream) {
    for (const t of session.micStream.getTracks()) t.stop();
  }
  await session.audioCtx.close().catch(() => {});

  const recording = await session.uploader.finalize({
    ...session.meeting,
    ...finalMetadata,
    startedAt: new Date(session.startedAt).toISOString(),
  });
  return recording;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;

  (async () => {
    try {
      switch (msg.type) {
        case 'OFFSCREEN_START': {
          const info = await startCapture(msg.payload);
          sendResponse({ ok: true, data: info });
          break;
        }
        case 'OFFSCREEN_PAUSE':
          pauseCapture();
          sendResponse({ ok: true });
          break;
        case 'OFFSCREEN_RESUME':
          resumeCapture();
          sendResponse({ ok: true });
          break;
        case 'OFFSCREEN_STOP': {
          const recording = await stopCapture(msg.payload);
          sendResponse({ ok: true, data: recording });
          break;
        }
        default:
          sendResponse({ ok: false, error: `Unknown offscreen message: ${msg.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  })();

  return true;
});
