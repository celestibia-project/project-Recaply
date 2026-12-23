const statusEl = document.getElementById('status');
const btnAllow = document.getElementById('btn-allow');

async function checkState() {
  try {
    const perm = await navigator.permissions.query({ name: 'microphone' });
    if (perm.state === 'granted') {
      statusEl.textContent = 'Microphone is enabled! You can close this tab and start recording.';
      statusEl.className = 'status ok';
      btnAllow.textContent = 'Close This Tab';
      btnAllow.onclick = () => window.close();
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
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    statusEl.textContent = 'Microphone enabled! You can close this tab and start recording.';
    statusEl.className = 'status ok';
    btnAllow.textContent = 'Close This Tab';
    btnAllow.onclick = () => window.close();
  } catch (err) {
    statusEl.textContent = `Permission denied: ${err.message}. Allow mic in Chrome site settings and retry.`;
    statusEl.className = 'status err';
  }
}

btnAllow.addEventListener('click', requestMic);
checkState().then((alreadyGranted) => {
  if (!alreadyGranted) requestMic();
});
