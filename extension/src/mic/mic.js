const statusEl = document.getElementById('status');
const btnAllow = document.getElementById('btn-allow');
const pickerBox = document.getElementById('picker-box');
const micSelect = document.getElementById('mic-select');

function send(type, payload = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, ...payload }, (res) => resolve(res || { ok: false }));
  });
}

async function populateMicDevices() {
  try {
    const [devices, stateRes] = await Promise.all([
      navigator.mediaDevices.enumerateDevices(),
      send('GET_FULL_STATE'),
    ]);
    const savedId = stateRes?.settings?.micDeviceId || '';
    const inputs = devices.filter((d) => d.kind === 'audioinput' && d.deviceId);

    micSelect.innerHTML = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = 'System Default (Recommended if headset is default)';
    micSelect.appendChild(autoOpt);

    for (const dev of inputs) {
      if (dev.deviceId === 'default' || dev.deviceId === 'communications') continue;
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      opt.textContent = dev.label || `Microphone (${dev.deviceId.slice(0, 6)})`;
      micSelect.appendChild(opt);
    }

    micSelect.value = savedId;
    pickerBox.classList.remove('hidden');
  } catch {
    pickerBox.classList.add('hidden');
  }
}

micSelect.addEventListener('change', async () => {
  const deviceId = micSelect.value;
  const label = deviceId ? micSelect.options[micSelect.selectedIndex]?.textContent || '' : '';
  await send('SAVE_SETTINGS', {
    settings: { micDeviceId: deviceId, micDeviceLabel: label },
  });
  statusEl.textContent = deviceId
    ? `Saved meeting mic: ${label}`
    : 'Saved: using system default microphone (Meeting-Synced).';
  statusEl.className = 'status ok';
});

async function checkState() {
  try {
    const perm = await navigator.permissions.query({ name: 'microphone' });
    if (perm.state === 'granted') {
      statusEl.textContent = 'Microphone is enabled & Meeting-Synced! Pick your headset below or close this tab.';
      statusEl.className = 'status ok';
      btnAllow.textContent = 'Done — Close Tab';
      btnAllow.onclick = () => window.close();
      await populateMicDevices();
      return true;
    }
  } catch {
    // ignore
  }
  statusEl.textContent = 'Click below and choose "Allow" in Chrome’s prompt.';
  statusEl.className = 'status';
  return false;
}

async function requestMic() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
    });
    for (const track of stream.getTracks()) track.stop();
    statusEl.textContent = 'Microphone enabled & Meeting-Synced! Pick your headset below or close this tab.';
    statusEl.className = 'status ok';
    btnAllow.textContent = 'Done — Close Tab';
    btnAllow.onclick = () => window.close();
    await populateMicDevices();
  } catch (err) {
    statusEl.textContent = `Permission denied: ${err.message}. Allow mic in Chrome site settings and retry.`;
    statusEl.className = 'status err';
  }
}

btnAllow.addEventListener('click', requestMic);
checkState().then((alreadyGranted) => {
  if (!alreadyGranted) requestMic();
});
