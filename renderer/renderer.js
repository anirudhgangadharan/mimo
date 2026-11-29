// DOM Elements
const elapsedVal = document.getElementById('elapsedVal');
const samplesVal = document.getElementById('samplesVal');
const mouseSpeedVal = document.getElementById('mouseSpeedVal');
const mouseDistVal = document.getElementById('mouseDistVal');
const mouseJerkVal = document.getElementById('mouseJerkVal');
const mousePosVal = document.getElementById('mousePosVal');
const clicksVal = document.getElementById('clicksVal');
const clicksBreakdownVal = document.getElementById('clicksBreakdownVal');
const scrollSpeedVal = document.getElementById('scrollSpeedVal');
const scrollSubVal = document.getElementById('scrollSubVal');
const keysVal = document.getElementById('keysVal');
const dwellFlightMeanVal = document.getElementById('dwellFlightMeanVal');
const lastKeyMetric = document.getElementById('lastKeyMetric');

const statusIndicator = document.getElementById('statusIndicator');
const modeBadge = document.getElementById('modeBadge');
const rateBadge = document.getElementById('rateBadge');
const exportStatus = document.getElementById('exportStatus');
const viewTitle = document.getElementById('viewTitle');
const viewSubtitle = document.getElementById('viewSubtitle');
const logsDirLabel = document.getElementById('logsDirLabel');
const logsTableBody = document.getElementById('logsTableBody');

const pauseBtn = document.getElementById('pauseBtn');
const exportBtn = document.getElementById('exportBtn');
const exportJsonBtn = document.getElementById('exportJsonBtn');
const folderBtn = document.getElementById('folderBtn');
const quitBtn = document.getElementById('quitBtn');
const refreshLogsBtn = document.getElementById('refreshLogsBtn');
const openFolderBtn2 = document.getElementById('openFolderBtn2');
const trayHint = document.getElementById('trayHint');
const sidebarEyeState = document.getElementById('sidebarEyeState');
const sidebarEyeBtn = document.getElementById('sidebarEyeBtn');
const sidebarRecenterBtn = document.getElementById('sidebarRecenterBtn');
const sidebarWidgetBtn = document.getElementById('sidebarWidgetBtn');

// Channel toggles
const chSpeed = document.getElementById('chSpeed');
const chAcc = document.getElementById('chAcc');
const chJerk = document.getElementById('chJerk');
const chScroll = document.getElementById('chScroll');
const chClicks = document.getElementById('chClicks');

// Canvases
const typingCanvas = document.getElementById('typingChart');
const typingCtx = typingCanvas.getContext('2d');
const typingTooltip = document.getElementById('typingTooltip');
const trailCanvas = document.getElementById('trailCanvas');
const trailCtx = trailCanvas.getContext('2d');
const mouseCanvas = document.getElementById('mouseChart');
const mouseCtx = mouseCanvas.getContext('2d');
const phaseCanvas = document.getElementById('phaseChart');
const phaseCtx = phaseCanvas.getContext('2d');

let isPaused = false;
let isDirty = true;
let activeView = 'live';
let prevTotalClicks = null;
let hoverTypingIndex = -1;

// Rolling telemetry state
const MAX_MOUSE_POINTS = 100;
const mouseSpeedHistory = new Array(MAX_MOUSE_POINTS).fill(0);
const mouseAccHistory = new Array(MAX_MOUSE_POINTS).fill(0);
const mouseJerkHistory = new Array(MAX_MOUSE_POINTS).fill(0);
const mouseScrollHistory = new Array(MAX_MOUSE_POINTS).fill(0);
const mouseClickHistory = new Array(MAX_MOUSE_POINTS).fill(0);

let recentDwells = [];
let recentFlights = [];
let recentTrail = [];
let avgDwell = 0;
let avgFlight = 0;

const MODE_LABELS = {
  '1MS_SMART': { badge: '1000 Hz • 1 ms Smart', pill: '1000 Hz Smart Engine' },
  '1MS_RAW': { badge: '1000 Hz • 1 ms Raw', pill: '1000 Hz Fixed Engine' },
  '4MS': { badge: '250 Hz • 4 ms Balanced', pill: '250 Hz Balanced Engine' },
  '10MS': { badge: '100 Hz • 10 ms Eco', pill: '100 Hz Eco Engine' }
};

const VIEW_META = {
  live: ['Live Telemetry', 'Sub-millisecond hook capture • 1 ms mouse kinematics • 1s buffered disk writes'],
  analytics: ['Kinematics Deep-Dive', 'Typing fluency cluster plot and literature-backed sampling rate benchmarks'],
  logs: ['Logs & Export', 'Daily CSV sessions with zero-overhead streaming JSON export']
};

function setActiveModeUI(mode) {
  const info = MODE_LABELS[mode] || MODE_LABELS['1MS_SMART'];
  modeBadge.textContent = info.badge;
  rateBadge.textContent = info.pill;
  document.querySelectorAll('.mode-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
}

function setPausedUI(paused) {
  isPaused = paused;
  pauseBtn.textContent = paused ? 'Resume Logging' : 'Pause Logging';
  pauseBtn.className = paused ? 'btn btn-primary btn-full' : 'btn btn-secondary btn-full';
  statusIndicator.classList.toggle('paused', paused);
}

// Navigation
document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.view;
    activeView = target;
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${target}`));
    const meta = VIEW_META[target] || VIEW_META.live;
    viewTitle.textContent = meta[0];
    viewSubtitle.textContent = meta[1];
    setTimeout(resizeCanvases, 20);
    if (target === 'logs') loadLogFiles();
  });
});

// Mode switching
document.querySelectorAll('.mode-pill').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.mode;
    setActiveModeUI(mode);
    if (window.api && window.api.setSamplingMode) {
      await window.api.setSamplingMode(mode);
    } else {
      await fetch(`/api/mode?mode=${encodeURIComponent(mode)}`, { method: 'POST' });
    }
    showStatus(`Switched sampling mode to ${mode}`);
  });
});

[chSpeed, chAcc, chJerk, chScroll, chClicks].forEach((el) => {
  if (el) el.addEventListener('change', () => { isDirty = true; });
});

function resizeCanvas(canvas) {
  if (!canvas || !canvas.parentElement) return;
  const rect = canvas.parentElement.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }
}

function resizeCanvases() {
  resizeCanvas(typingCanvas);
  resizeCanvas(trailCanvas);
  resizeCanvas(mouseCanvas);
  resizeCanvas(phaseCanvas);
  isDirty = true;
}

window.addEventListener('resize', resizeCanvases);
setTimeout(resizeCanvases, 40);

function formatTime(ms) {
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function showStatus(msg, duration = 3500) {
  exportStatus.textContent = msg;
  if (duration > 0) {
    setTimeout(() => {
      if (exportStatus.textContent === msg) exportStatus.textContent = '';
    }, duration);
  }
}

function handleTelemetry(data) {
  if (!data) return;

  if (data.type === 'mode' && data.mode) {
    setActiveModeUI(data.mode);
    return;
  }

  if (data.type !== 'telemetry') return;

  if (data.mode) setActiveModeUI(data.mode);

  const ticks = data.ticks || data.samples;
  elapsedVal.textContent = formatTime(data.elapsedMs);
  samplesVal.textContent = `${data.samples.toLocaleString()} logged • ${ticks.toLocaleString()} ticks`;

  // Mouse
  mouseSpeedVal.innerHTML = `${Math.round(data.mouse.speed).toLocaleString()} <span class="unit">px/s</span>`;
  mouseDistVal.textContent = `Acc: ${Math.round(data.mouse.acc).toLocaleString()} • Total: ${Math.round(data.mouse.distance).toLocaleString()} px`;

  const jerkVal = data.mouse.jerk || 0;
  mouseJerkVal.innerHTML = `${(jerkVal / 1000).toFixed(1)} <span class="unit">k px/s³</span>`;
  mousePosVal.textContent = `Cursor: (${data.mouse.x}, ${data.mouse.y})`;

  // Clicks
  const totalClicks = data.mouse.clicks || 0;
  const clickRate = data.mouse.clickRate || 0;
  clicksVal.innerHTML = `${totalClicks.toLocaleString()} <span class="unit">(${clickRate.toFixed(1)} cps)</span>`;
  clicksBreakdownVal.textContent = `L: ${data.mouse.leftClicks || 0} • R: ${data.mouse.rightClicks || 0} • M: ${data.mouse.middleClicks || 0}`;

  const clickBurst = prevTotalClicks === null ? 0 : Math.max(0, totalClicks - prevTotalClicks);
  prevTotalClicks = totalClicks;

  // Scroll
  const scrollSpeed = data.mouse.scrollSpeed || 0;
  const scrollNotchesPerSec = data.mouse.scrollNotchesPerSec || 0;
  const totalScrollNotches = data.mouse.totalScrollNotches || 0;
  scrollSpeedVal.innerHTML = `${scrollNotchesPerSec.toFixed(1)} <span class="unit">notches/s</span>`;
  scrollSubVal.textContent = `${Math.round(scrollSpeed)} u/s • Total: ${totalScrollNotches.toFixed(1)}`;

  // Typing
  const wpm = data.typing.wpm || 0;
  avgDwell = data.typing.avgDwell || 0;
  avgFlight = data.typing.avgFlight || 0;
  keysVal.innerHTML = `${data.typing.keys.toLocaleString()} <span class="unit">(${Math.round(wpm)} WPM)</span>`;
  dwellFlightMeanVal.textContent = `Mean Dwell: ${avgDwell.toFixed(1)} ms • Flight: ${avgFlight.toFixed(1)} ms`;
  lastKeyMetric.textContent = `Last: ${data.typing.lastDwell.toFixed(1)} / ${data.typing.lastFlight.toFixed(1)} ms`;

  recentDwells = data.typing.recentDwells || [];
  recentFlights = data.typing.recentFlights || [];
  recentTrail = data.mouse.trail || [];

  mouseSpeedHistory.shift();
  mouseSpeedHistory.push(data.mouse.speed);
  mouseAccHistory.shift();
  mouseAccHistory.push(data.mouse.acc);
  mouseJerkHistory.shift();
  mouseJerkHistory.push(jerkVal);
  mouseScrollHistory.shift();
  mouseScrollHistory.push(scrollSpeed);
  mouseClickHistory.shift();
  mouseClickHistory.push(clickBurst);

  isDirty = true;
}

// Typing Chart Hover Inspection
typingCanvas.addEventListener('mousemove', (e) => {
  const count = Math.max(recentDwells.length, recentFlights.length);
  if (count === 0) return;
  const rect = typingCanvas.getBoundingClientRect();
  const relX = e.clientX - rect.left;
  const slotWidth = rect.width / (count + 1);
  const idx = Math.round(relX / slotWidth) - 1;
  if (idx >= 0 && idx < count) {
    hoverTypingIndex = idx;
    const d = recentDwells[idx] || 0;
    const f = recentFlights[idx] || 0;
    const diff = Math.abs(f - d);
    typingTooltip.style.display = 'block';
    typingTooltip.style.left = `${Math.min(rect.width - 155, Math.max(8, relX + 10))}px`;
    typingTooltip.style.top = '10px';
    typingTooltip.innerHTML = `<b>Key #${idx + 1}</b><br>Dwell: ${d.toFixed(1)} ms<br>Flight: ${f.toFixed(1)} ms<br>Δ Gap: ${diff.toFixed(1)} ms`;
    isDirty = true;
  }
});

typingCanvas.addEventListener('mouseleave', () => {
  hoverTypingIndex = -1;
  typingTooltip.style.display = 'none';
  isDirty = true;
});

function drawGrid(ctx, w, h, rows = 4) {
  ctx.strokeStyle = 'rgba(51, 65, 85, 0.32)';
  ctx.lineWidth = 1;
  for (let i = 1; i < rows; i++) {
    const y = (h / rows) * i;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
}

function drawTypingChart() {
  const w = typingCanvas.width;
  const h = typingCanvas.height;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  typingCtx.clearRect(0, 0, w, h);
  drawGrid(typingCtx, w, h, 4);

  const count = Math.max(recentDwells.length, recentFlights.length);
  if (count === 0) {
    typingCtx.fillStyle = '#64748b';
    typingCtx.font = `${12.5 * dpr}px "Segoe UI", sans-serif`;
    typingCtx.textAlign = 'center';
    typingCtx.fillText('Type anywhere to visualize sub-ms keystroke dwell & flight kinematics...', w / 2, h / 2);
    return;
  }

  const maxVal = Math.max(280, ...recentDwells, ...recentFlights);
  const plotH = h - 22 * dpr;
  const barWidth = Math.max(4 * dpr, (w / (count + 2)) * 0.34);
  const slotWidth = w / (count + 1);

  // Mean baseline reference lines
  if (avgDwell > 0) {
    const yMeanD = h - (avgDwell / maxVal) * plotH - 8 * dpr;
    typingCtx.strokeStyle = 'rgba(6, 182, 212, 0.35)';
    typingCtx.setLineDash([4 * dpr, 4 * dpr]);
    typingCtx.beginPath();
    typingCtx.moveTo(0, yMeanD);
    typingCtx.lineTo(w, yMeanD);
    typingCtx.stroke();
  }
  if (avgFlight > 0) {
    const yMeanF = h - (avgFlight / maxVal) * plotH - 8 * dpr;
    typingCtx.strokeStyle = 'rgba(168, 85, 247, 0.35)';
    typingCtx.setLineDash([4 * dpr, 4 * dpr]);
    typingCtx.beginPath();
    typingCtx.moveTo(0, yMeanF);
    typingCtx.lineTo(w, yMeanF);
    typingCtx.stroke();
  }
  typingCtx.setLineDash([]);

  for (let i = 0; i < count; i++) {
    const dwell = recentDwells[i] || 0;
    const flight = recentFlights[i] || 0;
    const xCenter = (i + 1) * slotWidth;
    const dwellH = (dwell / maxVal) * plotH;
    const flightH = (flight / maxVal) * plotH;
    const yDwell = h - dwellH - 8 * dpr;
    const yFlight = h - flightH - 8 * dpr;

    if (i === hoverTypingIndex) {
      typingCtx.fillStyle = 'rgba(56, 189, 248, 0.08)';
      typingCtx.fillRect(xCenter - slotWidth * 0.45, 0, slotWidth * 0.9, h);
    }

    typingCtx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
    typingCtx.beginPath();
    typingCtx.moveTo(xCenter - barWidth * 0.5, yDwell);
    typingCtx.lineTo(xCenter + barWidth * 0.5, yFlight);
    typingCtx.stroke();

    typingCtx.fillStyle = 'rgba(6, 182, 212, 0.88)';
    typingCtx.fillRect(xCenter - barWidth - 1, yDwell, barWidth, dwellH);

    typingCtx.fillStyle = 'rgba(168, 85, 247, 0.88)';
    typingCtx.fillRect(xCenter + 1, yFlight, barWidth, flightH);
  }
}

function drawTrailPad() {
  const w = trailCanvas.width;
  const h = trailCanvas.height;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  trailCtx.clearRect(0, 0, w, h);

  // Subtle radar crosshair
  trailCtx.strokeStyle = 'rgba(51, 65, 85, 0.32)';
  trailCtx.lineWidth = 1;
  trailCtx.beginPath();
  trailCtx.moveTo(w / 2, 0); trailCtx.lineTo(w / 2, h);
  trailCtx.moveTo(0, h / 2); trailCtx.lineTo(w, h / 2);
  trailCtx.stroke();

  if (recentTrail.length < 2) {
    trailCtx.fillStyle = '#64748b';
    trailCtx.font = `${12 * dpr}px "Segoe UI", sans-serif`;
    trailCtx.textAlign = 'center';
    trailCtx.fillText('Move mouse to render trajectory...', w / 2, h / 2);
    return;
  }

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const pt of recentTrail) {
    if (pt[0] < minX) minX = pt[0];
    if (pt[0] > maxX) maxX = pt[0];
    if (pt[1] < minY) minY = pt[1];
    if (pt[1] > maxY) maxY = pt[1];
  }
  const spanX = Math.max(120, maxX - minX);
  const spanY = Math.max(120, maxY - minY);
  const pad = 18 * dpr;
  const scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanY);
  const offsetX = (w - spanX * scale) / 2;
  const offsetY = (h - spanY * scale) / 2;

  for (let i = 1; i < recentTrail.length; i++) {
    const p0 = recentTrail[i - 1];
    const p1 = recentTrail[i];
    const x0 = offsetX + (p0[0] - minX) * scale;
    const y0 = offsetY + (p0[1] - minY) * scale;
    const x1 = offsetX + (p1[0] - minX) * scale;
    const y1 = offsetY + (p1[1] - minY) * scale;
    const spd = p1[2];

    const alpha = 0.25 + 0.75 * (i / recentTrail.length);
    let color = `rgba(20, 184, 166, ${alpha})`; // Slow
    if (spd > 1800) color = `rgba(244, 63, 94, ${alpha})`; // Fast ballistic
    else if (spd > 600) color = `rgba(245, 158, 11, ${alpha})`; // Medium glide

    trailCtx.strokeStyle = color;
    trailCtx.lineWidth = 2.2 * dpr;
    trailCtx.beginPath();
    trailCtx.moveTo(x0, y0);
    trailCtx.lineTo(x1, y1);
    trailCtx.stroke();
  }

  // Highlight latest point
  const last = recentTrail[recentTrail.length - 1];
  const lx = offsetX + (last[0] - minX) * scale;
  const ly = offsetY + (last[1] - minY) * scale;
  trailCtx.fillStyle = '#f8fafc';
  trailCtx.beginPath();
  trailCtx.arc(lx, ly, 3.8 * dpr, 0, Math.PI * 2);
  trailCtx.fill();
}

function drawSeries(ctx, series, maxVal, strokeColor, fillColor, lineWidth, w, h) {
  const dpr = window.devicePixelRatio || 1;
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = lineWidth * dpr;
  ctx.beginPath();
  for (let i = 0; i < series.length; i++) {
    const x = (i / (series.length - 1)) * w;
    const y = h - (series[i] / maxVal) * (h - 20 * dpr) - 8 * dpr;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  if (fillColor) {
    ctx.lineTo(w, h - 8 * dpr);
    ctx.lineTo(0, h - 8 * dpr);
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();
  }
}

function drawMouseChart() {
  const w = mouseCanvas.width;
  const h = mouseCanvas.height;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  mouseCtx.clearRect(0, 0, w, h);
  drawGrid(mouseCtx, w, h, 4);

  if (chSpeed.checked) {
    const maxSpeed = Math.max(800, ...mouseSpeedHistory);
    drawSeries(mouseCtx, mouseSpeedHistory, maxSpeed, '#14b8a6', 'rgba(20, 184, 166, 0.12)', 2, w, h);
  }
  if (chAcc.checked) {
    const maxAcc = Math.max(5000, ...mouseAccHistory);
    drawSeries(mouseCtx, mouseAccHistory, maxAcc, 'rgba(245, 158, 11, 0.8)', null, 1.5, w, h);
  }
  if (chJerk.checked) {
    const maxJerk = Math.max(50000, ...mouseJerkHistory);
    drawSeries(mouseCtx, mouseJerkHistory, maxJerk, 'rgba(129, 140, 248, 0.85)', null, 1.4, w, h);
  }
  if (chScroll.checked) {
    const maxScroll = Math.max(480, ...mouseScrollHistory);
    drawSeries(mouseCtx, mouseScrollHistory, maxScroll, 'rgba(56, 189, 248, 0.9)', 'rgba(56, 189, 248, 0.10)', 1.8, w, h);
  }

  if (chClicks.checked) {
    mouseCtx.fillStyle = '#f43f5e';
    mouseCtx.strokeStyle = 'rgba(244, 63, 94, 0.45)';
    mouseCtx.lineWidth = 1.5 * dpr;
    for (let i = 0; i < MAX_MOUSE_POINTS; i++) {
      if (mouseClickHistory[i] > 0) {
        const x = (i / (MAX_MOUSE_POINTS - 1)) * w;
        mouseCtx.beginPath();
        mouseCtx.moveTo(x, h - 8 * dpr);
        mouseCtx.lineTo(x, 12 * dpr);
        mouseCtx.stroke();
        mouseCtx.beginPath();
        mouseCtx.arc(x, 12 * dpr, Math.min(6, 2.5 + mouseClickHistory[i]) * dpr, 0, Math.PI * 2);
        mouseCtx.fill();
      }
    }
  }
}

function drawPhaseChart() {
  if (activeView !== 'analytics') return;
  const w = phaseCanvas.width;
  const h = phaseCanvas.height;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  phaseCtx.clearRect(0, 0, w, h);
  drawGrid(phaseCtx, w, h, 4);

  const count = Math.min(recentDwells.length, recentFlights.length);
  if (count === 0) {
    phaseCtx.fillStyle = '#64748b';
    phaseCtx.font = `${12.5 * dpr}px "Segoe UI", sans-serif`;
    phaseCtx.textAlign = 'center';
    phaseCtx.fillText('Type to populate Dwell vs Flight scatter clusters...', w / 2, h / 2);
    return;
  }

  const maxDwell = 280;
  const maxFlight = 500;
  const pad = 26 * dpr;

  // Axis labels
  phaseCtx.fillStyle = '#64748b';
  phaseCtx.font = `${10.5 * dpr}px "Segoe UI", sans-serif`;
  phaseCtx.textAlign = 'left';
  phaseCtx.fillText('Flight Latency (ms) ↑', 8 * dpr, 14 * dpr);
  phaseCtx.textAlign = 'right';
  phaseCtx.fillText('Dwell Hold (ms) →', w - 8 * dpr, h - 8 * dpr);

  for (let i = 0; i < count; i++) {
    const d = Math.min(maxDwell, recentDwells[i]);
    const f = Math.min(maxFlight, recentFlights[i]);
    const x = pad + (d / maxDwell) * (w - pad * 2);
    const y = h - pad - (f / maxFlight) * (h - pad * 2);
    const isLatest = i === count - 1;

    phaseCtx.fillStyle = isLatest ? '#f43f5e' : 'rgba(56, 189, 248, 0.72)';
    phaseCtx.beginPath();
    phaseCtx.arc(x, y, (isLatest ? 5.5 : 3.8) * dpr, 0, Math.PI * 2);
    phaseCtx.fill();
  }
}

function renderLoop() {
  if (isDirty) {
    if (activeView === 'live') {
      drawTypingChart();
      drawTrailPad();
      drawMouseChart();
    } else if (activeView === 'analytics') {
      drawPhaseChart();
    }
    isDirty = false;
  }
  requestAnimationFrame(renderLoop);
}

requestAnimationFrame(renderLoop);

// Logs & Export Table
async function loadLogFiles() {
  let payload;
  if (window.api && window.api.getLogFiles) {
    payload = await window.api.getLogFiles();
  } else {
    payload = await fetch('/api/logs').then((r) => r.json());
  }

  logsDirLabel.textContent = `Directory: ${payload.logsDir || 'logs/'}`;
  const files = payload.files || [];

  if (files.length === 0) {
    logsTableBody.innerHTML = '<tr><td colspan="4" class="empty-cell">No CSV logs recorded yet.</td></tr>';
    return;
  }

  logsTableBody.innerHTML = files.map((f) => {
    const dt = new Date(f.modifiedAt).toLocaleString();
    return `
      <tr>
        <td><b>${f.name}</b></td>
        <td>${formatBytes(f.sizeBytes)}</td>
        <td>${dt}</td>
        <td class="text-right">
          <div class="table-actions">
            <button class="btn btn-primary btn-xs" onclick="exportFile('${f.name}', 'csv')">CSV</button>
            <button class="btn btn-secondary btn-xs" onclick="exportFile('${f.name}', 'json')">JSON</button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

window.exportFile = async (fileName, format) => {
  if (window.api && window.api.exportDataset) {
    showStatus(`Exporting ${fileName} as ${format.toUpperCase()}...`, 0);
    const res = await window.api.exportDataset({ fileName, format });
    if (res.success) showStatus(`Saved: ${res.filePath}`);
    else if (res.canceled) showStatus('');
    else showStatus(`Export error: ${res.error || 'Failed'}`);
  } else {
    window.location.href = `/api/download-today?format=${format}`;
  }
};

// Action Buttons
pauseBtn.addEventListener('click', async () => {
  if (window.api && window.api.togglePause) {
    const res = await window.api.togglePause();
    setPausedUI(res.isPaused);
  } else {
    const res = await fetch('/api/toggle-pause', { method: 'POST' }).then((r) => r.json());
    setPausedUI(res.isPaused);
  }
});

folderBtn.addEventListener('click', async () => {
  if (window.api && window.api.openLogsFolder) await window.api.openLogsFolder();
  else window.open('/api/download-today', '_blank');
});

openFolderBtn2.addEventListener('click', async () => {
  if (window.api && window.api.openLogsFolder) await window.api.openLogsFolder();
});

refreshLogsBtn.addEventListener('click', loadLogFiles);

quitBtn.addEventListener('click', async () => {
  if (window.api && window.api.quitApp) {
    await window.api.quitApp();
  } else {
    showStatus('Close browser tab / stop web-server.js to quit');
  }
});

exportBtn.addEventListener('click', () => {
  const today = new Date().toISOString().slice(0, 10);
  window.exportFile(`kinematics_${today}.csv`, 'csv');
});

exportJsonBtn.addEventListener('click', () => {
  const today = new Date().toISOString().slice(0, 10);
  window.exportFile(`kinematics_${today}.csv`, 'json');
});

let eyeControlEnabled = false;

function updateSidebarEyeUI(payload) {
  if (!payload || !sidebarEyeState) return;
  if (payload.type === 'eye_click_failed') {
    showStatus('Windows did not accept the complete eye gesture click.');
    return;
  }
  if (payload.type === 'eye_click') {
    sidebarEyeState.textContent = payload.button === 'right' ? 'Right Wink Click!' : 'Left Blink Click!';
    return;
  }
  eyeControlEnabled = Boolean(payload.enabled);
  const state = payload.state || (eyeControlEnabled ? 'calibrating' : 'off');
  sidebarEyeBtn.textContent = eyeControlEnabled ? 'Turn Off' : 'Turn On';
  sidebarEyeBtn.className = eyeControlEnabled ? 'btn btn-xs btn-primary' : 'btn btn-xs btn-secondary';
  sidebarRecenterBtn.disabled = !eyeControlEnabled;
  sidebarEyeState.classList.toggle('active', eyeControlEnabled);

  if (state === 'error') sidebarEyeState.textContent = payload.message || 'Camera error';
  else if (!eyeControlEnabled || state === 'off') sidebarEyeState.textContent = 'Off • Blink / Wink';
  else if (state === 'calibrating') sidebarEyeState.textContent = 'Calibrating 8-axis tilt...';
  else if (state === 'tracking') sidebarEyeState.textContent = `Tracking • ${Math.round(payload.fps || 0)} fps`;
  else if (state === 'no_face') sidebarEyeState.textContent = 'Face not detected';
}

if (sidebarEyeBtn) {
  sidebarEyeBtn.addEventListener('click', async () => {
    if (window.api && window.api.setEyeControl) {
      const res = await window.api.setEyeControl(!eyeControlEnabled);
      updateSidebarEyeUI(res);
    } else {
      showStatus('Eye cursor widget requires Electron desktop mode');
    }
  });
}

if (sidebarRecenterBtn) {
  sidebarRecenterBtn.addEventListener('click', async () => {
    if (window.api && window.api.recenterEye) {
      await window.api.recenterEye();
      showStatus('Recalibrating neutral eye center...');
    }
  });
}

if (sidebarWidgetBtn) {
  sidebarWidgetBtn.addEventListener('click', async () => {
    if (window.api && window.api.toggleFloatingWidget) {
      const res = await window.api.toggleFloatingWidget();
      showStatus(res.visible ? 'Floating eye widget shown' : 'Floating eye widget hidden');
    }
  });
}

const modelTrainedLabel = document.getElementById('modelTrainedLabel');
const trainModelBtn = document.getElementById('trainModelBtn');
const modelSamplesLabel = document.getElementById('modelSamplesLabel');

function updateModelInfoUI(data) {
  if (!data || !modelTrainedLabel) return;
  if (data.status === 'success' && data.model) {
    const m = data.model;
    const dateStr = m.updated_at_str ? m.updated_at_str.split(' ')[0] : 'Active';
    modelTrainedLabel.textContent = `Trained: ${dateStr}`;
    if (modelSamplesLabel) modelSamplesLabel.textContent = `${m.sample_count || 0} samples`;
  } else if (data.status === 'none') {
    modelTrainedLabel.textContent = 'Daily 2:00 AM Auto-Train';
  }
}

if (trainModelBtn) {
  trainModelBtn.addEventListener('click', async () => {
    if (window.api && window.api.trainPersonalizedModel) {
      trainModelBtn.disabled = true;
      trainModelBtn.textContent = 'Training...';
      try {
        const res = await window.api.trainPersonalizedModel();
        if (res.status === 'success') {
          showStatus(`Personalization parameters updated.`);
          if (window.api.getModelInfo) {
            const info = await window.api.getModelInfo();
            updateModelInfoUI(info);
          }
        } else {
          showStatus('Training: ' + (res.message || 'Model ready'));
        }
      } catch (err) {
        showStatus('Training error: ' + err.message);
      } finally {
        trainModelBtn.disabled = false;
        trainModelBtn.textContent = 'Train Now';
      }
    }
  });
}

// Initialization & IPC Subscriptions
if (window.api) {
  window.api.onTelemetry(handleTelemetry);
  if (window.api.onPauseStateChanged) {
    window.api.onPauseStateChanged((data) => setPausedUI(Boolean(data.isPaused)));
  }
  if (window.api.onEyeStatus) {
    window.api.onEyeStatus(updateSidebarEyeUI);
  }
  if (window.api.getModelInfo) {
    window.api.getModelInfo().then(updateModelInfoUI);
  }
  if (window.api.getInitialState) {
    window.api.getInitialState().then((state) => {
      if (!state) return;
      setPausedUI(Boolean(state.isPaused));
      if (state.currentMode) setActiveModeUI(state.currentMode);
      if (state.hasTray === false) trayHint.style.display = 'none';
      if (state.eyeState) updateSidebarEyeUI(state.eyeState);
      if (state.lastTelemetry) handleTelemetry(state.lastTelemetry);
    });
  }
} else {
  trayHint.textContent = 'Browser Web Mode';
  const evtSource = new EventSource('/api/stream');
  evtSource.onmessage = (e) => {
    try { handleTelemetry(JSON.parse(e.data)); } catch (err) {}
  };
}
