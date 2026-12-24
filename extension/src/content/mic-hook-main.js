(() => {
  if (window.__RECAPLY_RTC_MIC_HOOK__) return;
  window.__RECAPLY_RTC_MIC_HOOK__ = true;

  const activePCs = new Set();
  const NativeRTCPeerConnection = window.RTCPeerConnection;
  if (!NativeRTCPeerConnection) return;

  function registerPC(pc) {
    if (!pc || activePCs.has(pc)) return;
    activePCs.add(pc);
    const cleanup = () => {
      if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
        activePCs.delete(pc);
      }
    };
    pc.addEventListener?.('connectionstatechange', cleanup);
    pc.addEventListener?.('signalingstatechange', cleanup);
  }

  const origAddTrack = NativeRTCPeerConnection.prototype.addTrack;
  if (typeof origAddTrack === 'function') {
    NativeRTCPeerConnection.prototype.addTrack = function (...args) {
      registerPC(this);
      return origAddTrack.apply(this, args);
    };
  }

  const origAddTransceiver = NativeRTCPeerConnection.prototype.addTransceiver;
  if (typeof origAddTransceiver === 'function') {
    NativeRTCPeerConnection.prototype.addTransceiver = function (...args) {
      registerPC(this);
      return origAddTransceiver.apply(this, args);
    };
  }

  function updateRtcMicState() {
    let sawAudioSender = false;
    let anyLiveUnmutedAudio = false;

    for (const pc of Array.from(activePCs)) {
      if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
        activePCs.delete(pc);
        continue;
      }
      if (pc.connectionState !== 'connected' && pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') {
        continue;
      }
      let senders = [];
      try {
        senders = pc.getSenders ? pc.getSenders() : [];
      } catch {
        continue;
      }
      for (const sender of senders) {
        const track = sender?.track;
        if (track && track.kind === 'audio') {
          sawAudioSender = true;
          if (track.readyState === 'live' && track.enabled && !track.muted) {
            anyLiveUnmutedAudio = true;
          }
        }
      }
    }

    const root = document.documentElement;
    if (!root) return;
    if (!sawAudioSender) {
      root.dataset.recaplyRtcMicMuted = 'unknown';
    } else {
      root.dataset.recaplyRtcMicMuted = anyLiveUnmutedAudio ? 'false' : 'true';
    }
  }

  setInterval(updateRtcMicState, 250);
})();
