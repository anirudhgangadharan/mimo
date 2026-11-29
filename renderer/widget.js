const widgetPill = document.getElementById('widgetPill');
const eyeDot = document.getElementById('eyeDot');
const eyeStatusText = document.getElementById('eyeStatusText');
const eyeToggle = document.getElementById('eyeToggle');
const recenterBtn = document.getElementById('recenterBtn');
const openStudioBtn = document.getElementById('openStudioBtn');
const gaugeL = document.getElementById('gaugeL');
const gaugeR = document.getElementById('gaugeR');

let clickFlashTimer = null;

function applyEyeState(payload) {
  if (!payload) return;

  if (payload.eye_open_l !== undefined && gaugeL) {
    const pctL = Math.round(payload.eye_open_l * 100);
    gaugeL.textContent = `L:${pctL}%`;
    gaugeL.classList.toggle('closed', payload.eye_open_l < 0.48);
  }
  if (payload.eye_open_r !== undefined && gaugeR) {
    const pctR = Math.round(payload.eye_open_r * 100);
    gaugeR.textContent = `R:${pctR}%`;
    gaugeR.classList.toggle('closed', payload.eye_open_r < 0.45);
  }

  if (payload.type === 'eye_click') {
    widgetPill.classList.add('click-flash');
    eyeStatusText.textContent = payload.button === 'right' ? 'Right Wink Click!' : 'Left Blink Click!';
    clearTimeout(clickFlashTimer);
    clickFlashTimer = setTimeout(() => {
      widgetPill.classList.remove('click-flash');
    }, 350);
    return;
  }

  const enabled = Boolean(payload.enabled);
  const state = payload.state || (enabled ? 'calibrating' : 'off');

  eyeToggle.checked = enabled;
  recenterBtn.disabled = !enabled;
  widgetPill.classList.toggle('active', enabled);
  eyeDot.className = `status-dot ${enabled ? state : ''}`;

  if (!enabled || state === 'off') {
    eyeStatusText.textContent = 'Off • Blink / Wink';
  } else if (state === 'calibrating') {
    eyeStatusText.textContent = '8-Axis Calibrating...';
  } else if (state === 'tracking') {
    const fps = payload.fps ? ` • ${Math.round(payload.fps)} fps` : '';
    eyeStatusText.textContent = `Tracking${fps}`;
  } else if (state === 'no_face') {
    eyeStatusText.textContent = 'Face not detected';
  } else if (state === 'error') {
    eyeStatusText.textContent = payload.message || 'Camera unavailable';
  }
}

eyeToggle.addEventListener('change', async () => {
  if (window.api && window.api.setEyeControl) {
    const res = await window.api.setEyeControl(eyeToggle.checked);
    applyEyeState(res);
  }
});

recenterBtn.addEventListener('click', async () => {
  if (window.api && window.api.recenterEye) {
    await window.api.recenterEye();
  }
});

openStudioBtn.addEventListener('click', async () => {
  if (window.api && window.api.showMainWindow) {
    await window.api.showMainWindow();
  }
});

if (window.api) {
  window.api.onEyeStatus(applyEyeState);
  if (window.api.getEyeState) {
    window.api.getEyeState().then(applyEyeState);
  }
}
