import { S3MultipartUploader } from '../lib/s3-uploader.js';

let activeSession = null;
let cachedRnnoiseWasm = null;

function pickMimeType(videoEnabled) {
  // Prefer VP8 before VP9: VP8 uses ~70% less CPU during 2+ participant Google Meet video calls
  const candidates = videoEnabled
    ? [
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=vp9,opus',
        'video/webm',
      ]
    : ['audio/webm;codecs=opus', 'audio/webm'];
  return candidates.find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

function getVideoConstraints(sourceType, resolution, streamId) {
  const dims =
    resolution === '720p'
      ? { maxWidth: 1280, maxHeight: 720 }
      : { maxWidth: 1920, maxHeight: 1080 };
  return {
    mandatory: {
      chromeMediaSource: sourceType,
      chromeMediaSourceId: streamId,
      maxWidth: dims.maxWidth,
      maxHeight: dims.maxHeight,
      maxFrameRate: 24,
    },
  };
}

function sendToBackground(type, payload = {}) {
  chrome.runtime.sendMessage({ target: 'background', type, payload }).catch(() => {});
}

async function getRnnoiseWasmBinary() {
  if (cachedRnnoiseWasm) return cachedRnnoiseWasm;
  const res = await fetch(chrome.runtime.getURL('src/offscreen/vendor/rnnoise.wasm'));
  if (!res.ok) throw new Error('Failed to load RNNoise WASM');
  cachedRnnoiseWasm = await res.arrayBuffer();
  return cachedRnnoiseWasm;
}

async function createRnnoiseNode(audioCtx) {
  const wasmBuf = await getRnnoiseWasmBinary();
  await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('src/offscreen/rnnoise-worklet.js'));
  // Slice buffer so each AudioWorklet instance gets its own transferable copy
  const node = new AudioWorkletNode(audioCtx, 'recaply-rnnoise-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    processorOptions: { wasmBinary: wasmBuf.slice(0) },
  });
  return node;
}

function applyMeetingMicState(muted, detected = true) {
  if (!activeSession) return;
  activeSession.meetingMicMuted = Boolean(muted);
  activeSession.meetingMicDetected = Boolean(detected);

  if (activeSession.micMuteGain && activeSession.audioCtx) {
    const now = activeSession.audioCtx.currentTime;
    const shouldMute = Boolean(activeSession.meetingMicSync && activeSession.meetingMicMuted);
    activeSession.micMuteGain.gain.cancelScheduledValues(now);
    activeSession.micMuteGain.gain.setTargetAtTime(shouldMute ? 0 : 1.0, now, 0.015);
  }
}

async function startCapture(config) {
  if (activeSession) {
    throw new Error('A recording session is already active');
  }

  const {
    captureMode = 'tab',
    tabStreamId = '',
    desktopStreamId = '',
    useTabAudio = true,
    useDesktopAudio = false,
    captureVideo = true,
    captureMic = true,
    meetingMicSync = true,
    aiNoiseSuppression = true,
    micDeviceId = '',
    initialMeetingMicMuted = false,
    initialMeetingMicDetected = false,
    videoResolution = '1080p',
    apiBaseUrl,
    authToken,
    chunkSizeMb = 5,
    keyTemplate,
    meeting,
  } = config;

  const isAudioOnly = !captureVideo || videoResolution === 'audio';
  let tabStream = null;
  let desktopStream = null;

  // 1. Acquire video + digital meeting audio depending on capture mode
  if (captureMode === 'screen' && desktopStreamId) {
    // Full Screen / Shared Window mode: captures screen shares, slides, code, and meeting windows
    desktopStream = await navigator.mediaDevices.getUserMedia({
      video: !isAudioOnly ? getVideoConstraints('desktop', videoResolution, desktopStreamId) : false,
      audio: useDesktopAudio
        ? {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: desktopStreamId,
            },
          }
        : false,
    });

    // Also pull 100% digital meeting audio from Google Meet / Zoom / Teams tab when available
    if (useTabAudio && tabStreamId) {
      try {
        tabStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            mandatory: {
              chromeMediaSource: 'tab',
              chromeMediaSourceId: tabStreamId,
            },
          },
          video: false,
        });
      } catch {
        tabStream = null;
      }
    }
  } else {
    // Meeting Tab mode: single-click capture of active Chrome meeting tab video + digital audio
    tabStream = await navigator.mediaDevices.getUserMedia({
      audio: useTabAudio && tabStreamId
        ? {
            mandatory: {
              chromeMediaSource: 'tab',
              chromeMediaSourceId: tabStreamId,
            },
          }
        : false,
      video: !isAudioOnly && tabStreamId ? getVideoConstraints('tab', videoResolution, tabStreamId) : false,
    });
  }

  // 2. Capture user's microphone cleanly (autoGainControl ON so voice never drops; RNNoise strips room noise!)
  let micStream = null;
  let micWarning = null;
  if (captureMic) {
    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    };
    if (micDeviceId) {
      audioConstraints.deviceId = { ideal: micDeviceId };
    }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false,
      });
    } catch {
      if (micDeviceId) {
        try {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              channelCount: 1,
            },
            video: false,
          });
        } catch {
          micWarning = 'Microphone access is off — recording meeting audio only. Allow mic to include your voice.';
        }
      } else {
        micWarning = 'Microphone access is off — recording meeting audio only. Allow mic to include your voice.';
      }
    }
  }

  // 3. Create 48kHz AudioContext (exact sample rate for RNNoise WASM + Opus) and force resume
  const audioCtx = new AudioContext({ sampleRate: 48000 });
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume().catch(() => {});
  }

  const mixDestination = audioCtx.createMediaStreamDestination();

  // Transparent brickwall peak safety limiter + -1.7 dB headroom ceiling (prevents 0 dB clipping from Chrome makeup gain)
  const safetyLimiter = audioCtx.createDynamicsCompressor();
  safetyLimiter.threshold.value = -3;
  safetyLimiter.knee.value = 3;
  safetyLimiter.ratio.value = 20;
  safetyLimiter.attack.value = 0.001;
  safetyLimiter.release.value = 0.05;

  const masterHeadroom = audioCtx.createGain();
  masterHeadroom.gain.value = 0.82;

  safetyLimiter.connect(masterHeadroom);
  masterHeadroom.connect(mixDestination);

  const tabAnalyser = audioCtx.createAnalyser();
  tabAnalyser.fftSize = 128;
  tabAnalyser.smoothingTimeConstant = 0.7;

  const micPostAnalyser = audioCtx.createAnalyser();
  micPostAnalyser.fftSize = 128;
  micPostAnalyser.smoothingTimeConstant = 0.7;

  // 4. Digital Meeting Audio routing (tab audio OR system audio from desktopCapture)
  const tabAudioTracks = tabStream ? tabStream.getAudioTracks() : [];
  const desktopAudioTracks = desktopStream ? desktopStream.getAudioTracks() : [];
  const hasTabAudio = tabAudioTracks.length > 0;
  const hasDesktopAudio = !hasTabAudio && desktopAudioTracks.length > 0;
  const hasMeetingAudio = hasTabAudio || hasDesktopAudio;

  if (hasTabAudio) {
    for (const track of tabAudioTracks) track.enabled = true;
    const tabSource = audioCtx.createMediaStreamSource(tabStream);
    const tabGain = audioCtx.createGain();
    tabGain.gain.value = 1.0;

    tabSource.connect(tabGain);
    tabGain.connect(tabAnalyser);
    // chrome.tabCapture mutes the tab natively, so play back cleanly to user's headphones/speakers
    tabGain.connect(audioCtx.destination);
    tabGain.connect(safetyLimiter);
  } else if (hasDesktopAudio) {
    for (const track of desktopAudioTracks) track.enabled = true;
    const desktopAudioStream = new MediaStream(desktopAudioTracks);
    const sysSource = audioCtx.createMediaStreamSource(desktopAudioStream);
    const sysGain = audioCtx.createGain();
    sysGain.gain.value = 1.0;

    sysSource.connect(sysGain);
    sysGain.connect(tabAnalyser);
    // Do NOT route desktop system audio back to audioCtx.destination (already playing in speakers -> avoids echo!)
    sysGain.connect(safetyLimiter);
  }

  // 5. Microphone routing with RNNoise Neural Denoiser + Guaranteed Meeting Mute Sync
  //    micStream -> highPass(90Hz) -> rnnoiseNode (ML speech denoiser) -> micMuteGain -> micPostAnalyser -> mixDestination
  const micAudioTracks = micStream ? micStream.getAudioTracks() : [];
  const hasMicAudio = micAudioTracks.length > 0;
  let micMuteGain = null;
  let rnnoiseNode = null;
  let rnnoiseActive = false;

  if (hasMicAudio) {
    for (const track of micAudioTracks) track.enabled = true;
    const micSource = audioCtx.createMediaStreamSource(micStream);

    const highPass = audioCtx.createBiquadFilter();
    highPass.type = 'highpass';
    highPass.frequency.value = 90;
    highPass.Q.value = 0.707;

    micMuteGain = audioCtx.createGain();
    const startMuted = Boolean(meetingMicSync && initialMeetingMicMuted);
    micMuteGain.gain.value = startMuted ? 0 : 1.0;

    micSource.connect(highPass);

    if (aiNoiseSuppression && audioCtx.audioWorklet) {
      try {
        rnnoiseNode = await createRnnoiseNode(audioCtx);
        highPass.connect(rnnoiseNode);
        rnnoiseNode.connect(micMuteGain);
        rnnoiseActive = true;
      } catch {
        // Graceful fallback if AudioWorklet/WASM fails
        rnnoiseNode = null;
        highPass.connect(micMuteGain);
      }
    } else {
      highPass.connect(micMuteGain);
    }

    micMuteGain.connect(micPostAnalyser);
    // NEVER connect mic to audioCtx.destination (zero self-echo)
    micMuteGain.connect(safetyLimiter);
  }

  if (audioCtx.state !== 'running') {
    await audioCtx.resume().catch(() => {});
  }

  // 6. Assemble final MediaStream tracks (Desktop video when in Screen mode, else Tab video)
  const tracks = [];
  const videoTracks = !isAudioOnly
    ? (desktopStream ? desktopStream.getVideoTracks() : tabStream ? tabStream.getVideoTracks() : [])
    : [];
  for (const vt of videoTracks) {
    tracks.push(vt);
    // If user clicks Chrome's native "Stop sharing" bar, cleanly save & finish recording
    vt.addEventListener('ended', () => {
      if (activeSession) {
        sendToBackground('CAPTURE_TRACK_ENDED');
      }
    });
  }

  if (hasMeetingAudio || hasMicAudio) {
    if (audioCtx.state === 'running') {
      for (const at of mixDestination.stream.getAudioTracks()) {
        tracks.push(at);
      }
    } else if (hasTabAudio) {
      for (const at of tabAudioTracks) tracks.push(at);
    } else if (hasDesktopAudio) {
      for (const at of desktopAudioTracks) tracks.push(at);
    } else if (hasMicAudio) {
      for (const at of micAudioTracks) tracks.push(at);
    }
  }

  const combinedStream = new MediaStream(tracks);
  const mimeType = pickMimeType(!isAudioOnly && videoTracks.length > 0);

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
    videoBitsPerSecond: videoResolution === '720p' ? 1_200_000 : 1_800_000,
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

  // 7. Truthful live dual-channel audio telemetry (200ms)
  const tabBins = new Uint8Array(tabAnalyser.frequencyBinCount);
  const micBins = new Uint8Array(micPostAnalyser.frequencyBinCount);

  const telemetryTimer = setInterval(() => {
    if (!activeSession) return;
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    tabAnalyser.getByteFrequencyData(tabBins);
    micPostAnalyser.getByteFrequencyData(micBins);

    const tabBars = [];
    const micBars = [];
    let energySum = 0;

    for (let i = 0; i < 24; i++) {
      const tVal = hasMeetingAudio ? (tabBins[i] || 0) / 255 : 0;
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
      meetingMicMuted: activeSession.meetingMicMuted,
      meetingMicDetected: activeSession.meetingMicDetected,
      rnnoiseActive: activeSession.rnnoiseActive,
    });
  }, 250);

  recorder.start(4000);

  activeSession = {
    recorder,
    uploader,
    tabStream,
    desktopStream,
    micStream,
    audioCtx,
    micMuteGain,
    rnnoiseNode,
    rnnoiseActive,
    telemetryTimer,
    meeting,
    captureMode,
    startedAt: Date.now(),
    micActive: hasMicAudio,
    tabAudioActive: hasMeetingAudio,
    meetingMicSync: Boolean(meetingMicSync),
    meetingMicMuted: Boolean(initialMeetingMicMuted),
    meetingMicDetected: Boolean(initialMeetingMicDetected),
  };

  return {
    recordingId: uploader.recordingId,
    bucket: uploader.bucket,
    key: uploader.key,
    mode: uploader.mode,
    captureMode,
    micActive: hasMicAudio,
    tabAudioActive: hasMeetingAudio,
    rnnoiseActive,
    meetingMicMuted: activeSession.meetingMicMuted,
    meetingMicDetected: activeSession.meetingMicDetected,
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

  if (session.rnnoiseNode) {
    try {
      session.rnnoiseNode.port.postMessage({ type: 'DESTROY' });
      session.rnnoiseNode.disconnect();
    } catch {
      // ignore
    }
  }

  if (session.desktopStream) {
    for (const t of session.desktopStream.getTracks()) t.stop();
  }
  if (session.tabStream) {
    for (const t of session.tabStream.getTracks()) t.stop();
  }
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
        case 'OFFSCREEN_MEETING_MIC_STATE': {
          applyMeetingMicState(msg.payload?.muted, msg.payload?.detected);
          sendResponse({ ok: true });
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
