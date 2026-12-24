import { S3MultipartUploader } from '../lib/s3-uploader.js';

let activeSession = null;

// Voice-activity noise gate thresholds (time-domain RMS on 0..1 scale)
const GATE_OPEN_RMS = 0.018;   // ~ -35 dBFS: opens cleanly on human speech
const GATE_CLOSE_RMS = 0.011;  // hysteresis floor to prevent chatter
const GATE_HOLD_MS = 450;      // keep gate open smoothly between words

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

function computeRms(timeDomainBytes) {
  let sumSq = 0;
  for (let i = 0; i < timeDomainBytes.length; i++) {
    const centered = (timeDomainBytes[i] - 128) / 128;
    sumSq += centered * centered;
  }
  return Math.sqrt(sumSq / timeDomainBytes.length);
}

function applyMeetingMicState(muted, detected = true) {
  if (!activeSession) return;
  activeSession.meetingMicMuted = Boolean(muted);
  activeSession.meetingMicDetected = Boolean(detected);

  if (activeSession.micGateGain && activeSession.audioCtx) {
    const now = activeSession.audioCtx.currentTime;
    if (activeSession.meetingMicSync && activeSession.meetingMicMuted) {
      activeSession.micGateOpen = false;
      activeSession.micGateGain.gain.cancelScheduledValues(now);
      activeSession.micGateGain.gain.setTargetAtTime(0, now, 0.015);
    }
  }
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
    meetingMicSync = true,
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

  // 1. Capture active meeting tab video + ALL digital tab audio (remote team voices + shared audio)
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

  // 2. Capture user's microphone cleanly (NO autoGainControl so room noise is never boosted)
  let micStream = null;
  let micWarning = null;
  if (captureMic) {
    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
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
      // If a previously saved headset device is unplugged, gracefully retry default mic once
      if (micDeviceId) {
        try {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: false,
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

  // 3. Create AudioContext and force resume (MV3 offscreen contexts start suspended)
  const audioCtx = new AudioContext({ sampleRate: 48000 });
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume().catch(() => {});
  }

  const mixDestination = audioCtx.createMediaStreamDestination();

  const tabAnalyser = audioCtx.createAnalyser();
  tabAnalyser.fftSize = 128;
  tabAnalyser.smoothingTimeConstant = 0.7;

  const micPreAnalyser = audioCtx.createAnalyser();
  micPreAnalyser.fftSize = 256;
  micPreAnalyser.smoothingTimeConstant = 0.5;

  const micPostAnalyser = audioCtx.createAnalyser();
  micPostAnalyser.fftSize = 128;
  micPostAnalyser.smoothingTimeConstant = 0.7;

  // 4. Official Chrome MV3 tabCapture routing:
  //    tabStream -> tabSource -> tabGain -> audioCtx.destination (user hears call normally)
  //                                     -> mixDestination        (recorded digitally with zero room noise)
  const tabAudioTracks = tabStream.getAudioTracks();
  const hasTabAudio = tabAudioTracks.length > 0;
  if (hasTabAudio) {
    for (const track of tabAudioTracks) {
      track.enabled = true;
    }
    const tabSource = audioCtx.createMediaStreamSource(tabStream);
    const tabGain = audioCtx.createGain();
    tabGain.gain.value = 1.0;

    tabSource.connect(tabGain);
    tabGain.connect(tabAnalyser);
    tabGain.connect(audioCtx.destination);
    tabGain.connect(mixDestination);
  }

  // 5. Meeting-Synced + Voice-Gated Microphone routing:
  //    micStream -> highPass(100Hz) -> micPreAnalyser -> micGateGain -> micPostAnalyser -> mixDestination
  //    (NEVER routed to audioCtx.destination so zero self-echo)
  const micAudioTracks = micStream ? micStream.getAudioTracks() : [];
  const hasMicAudio = micAudioTracks.length > 0;
  let micGateGain = null;

  if (hasMicAudio) {
    for (const track of micAudioTracks) {
      track.enabled = true;
    }
    const micSource = audioCtx.createMediaStreamSource(micStream);

    // Strip low-frequency AC/fan/desk rumble (< 100 Hz)
    const highPass = audioCtx.createBiquadFilter();
    highPass.type = 'highpass';
    highPass.frequency.value = 100;
    highPass.Q.value = 0.707;

    micGateGain = audioCtx.createGain();
    // Start closed (0) so ambient room noise never bleeds in before speech or while muted in call
    micGateGain.gain.value = 0;

    micSource.connect(highPass);
    highPass.connect(micPreAnalyser);
    micPreAnalyser.connect(micGateGain);
    micGateGain.connect(micPostAnalyser);
    micGateGain.connect(mixDestination);
  }

  if (audioCtx.state !== 'running') {
    await audioCtx.resume().catch(() => {});
  }

  // 6. Assemble final MediaStream for MediaRecorder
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

  // 7. Fast 40ms Voice-Activity Noise Gate loop (enforces meeting mute + blocks room noise)
  const micTimeDomain = new Uint8Array(micPreAnalyser.fftSize);
  let lastVoiceAt = 0;

  const gateTimer = hasMicAudio
    ? setInterval(() => {
        if (!activeSession || !activeSession.micGateGain) return;
        const nowMs = Date.now();
        const nowCtx = audioCtx.currentTime;

        // Hard mute whenever muted in Google Meet / Zoom / Teams
        if (activeSession.meetingMicSync && activeSession.meetingMicMuted) {
          if (activeSession.micGateOpen) {
            activeSession.micGateOpen = false;
            activeSession.micGateGain.gain.setTargetAtTime(0, nowCtx, 0.015);
          }
          return;
        }

        micPreAnalyser.getByteTimeDomainData(micTimeDomain);
        const rms = computeRms(micTimeDomain);

        if (rms >= GATE_OPEN_RMS) {
          lastVoiceAt = nowMs;
          if (!activeSession.micGateOpen) {
            activeSession.micGateOpen = true;
            activeSession.micGateGain.gain.setTargetAtTime(1.0, nowCtx, 0.012);
          }
        } else if (activeSession.micGateOpen && rms < GATE_CLOSE_RMS && nowMs - lastVoiceAt > GATE_HOLD_MS) {
          activeSession.micGateOpen = false;
          activeSession.micGateGain.gain.setTargetAtTime(0, nowCtx, 0.045);
        }
      }, 40)
    : null;

  // 8. Real-time dual-channel telemetry (200ms) — reads post-gate mic so meter reflects true recorded audio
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
      meetingMicMuted: activeSession.meetingMicMuted,
      meetingMicDetected: activeSession.meetingMicDetected,
      micGateOpen: activeSession.micGateOpen,
    });
  }, 200);

  recorder.start(4000);

  activeSession = {
    recorder,
    uploader,
    tabStream,
    micStream,
    audioCtx,
    micGateGain,
    gateTimer,
    telemetryTimer,
    meeting,
    startedAt: Date.now(),
    micActive: hasMicAudio,
    tabAudioActive: hasTabAudio,
    meetingMicSync: Boolean(meetingMicSync),
    meetingMicMuted: Boolean(initialMeetingMicMuted),
    meetingMicDetected: Boolean(initialMeetingMicDetected),
    micGateOpen: false,
  };

  return {
    recordingId: uploader.recordingId,
    bucket: uploader.bucket,
    key: uploader.key,
    mode: uploader.mode,
    micActive: hasMicAudio,
    tabAudioActive: hasTabAudio,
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

  if (session.gateTimer) clearInterval(session.gateTimer);
  clearInterval(session.telemetryTimer);

  await new Promise((resolve) => {
    if (session.recorder.state === 'inactive') return resolve();
    session.recorder.onstop = () => resolve();
    session.recorder.stop();
  });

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
