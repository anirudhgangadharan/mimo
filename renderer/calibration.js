const stepBadge = document.getElementById('stepBadge');
const stepTitle = document.getElementById('stepTitle');
const stepHint = document.getElementById('stepHint');
const skipBtn = document.getElementById('skipBtn');
const progressDots = document.getElementById('progressDots');
const canvas = document.getElementById('calibCanvas');
const ctx = canvas.getContext('2d');

const AXES = [
  { id: 'RIGHT', label: 'R', ux: 1, uy: 0 },
  { id: 'UP_RIGHT', label: 'UR', ux: 0.7071, uy: -0.7071 },
  { id: 'UP', label: 'U', ux: 0, uy: -1 },
  { id: 'UP_LEFT', label: 'UL', ux: -0.7071, uy: -0.7071 },
  { id: 'LEFT', label: 'L', ux: -1, uy: 0 },
  { id: 'DOWN_LEFT', label: 'DL', ux: -0.7071, uy: 0.7071 },
  { id: 'DOWN', label: 'D', ux: 0, uy: 1 },
  { id: 'DOWN_RIGHT', label: 'DR', ux: 0.7071, uy: 0.7071 }
];

const CALIB_IDS = ['EYE_OPEN', 'EYE_BLINK', 'EYE_WINK', 'CENTER', ...AXES.map((a) => a.id)];

// 3D Face Mesh wireframe vertices and edges
const FACE_VERTS = [
  [0, -1.0, 0.15],
  [-0.58, -0.75, 0],
  [0.58, -0.75, 0],
  [-0.74, -0.15, -0.1],
  [0.74, -0.15, -0.1],
  [-0.62, 0.48, -0.15],
  [0.62, 0.48, -0.15],
  [0, 0.96, 0.08],
  [-0.36, -0.25, 0.25],
  [0.36, -0.25, 0.25],
  [0, -0.32, 0.34],
  [0, 0.12, 0.62],
  [-0.22, 0.20, 0.30],
  [0.22, 0.20, 0.30],
  [-0.30, 0.52, 0.22],
  [0.30, 0.52, 0.22],
  [0, 0.56, 0.28]
];

const FACE_EDGES = [
  [0,1],[1,3],[3,5],[5,7],[7,6],[6,4],[4,2],[2,0],
  [0,10],[1,8],[2,9],[8,10],[9,10],[8,3],[9,4],
  [10,11],[11,12],[11,13],[12,13],[8,12],[9,13],
  [3,12],[4,13],[12,14],[13,15],[14,16],[15,16],
  [5,14],[6,15],[14,7],[15,7],[16,7],[11,16]
];

let calibState = {
  stepIndex: 0,
  totalSteps: 12,
  stepId: 'EYE_OPEN',
  label: 'Keep Eyes Naturally Open',
  typeStep: 'eye',
  hint: 'Look at the screen naturally to set your open-eye baseline',
  progress: 0,
  completedSteps: [],
  dx: 0,
  dy: 0,
  eye_open_l: 1.0,
  eye_open_r: 1.0
};

function setupHiDPI() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = 420 * dpr;
  canvas.height = 420 * dpr;
}
setupHiDPI();

function renderDots() {
  const total = calibState.totalSteps || 12;
  const doneSet = new Set(calibState.completedSteps || []);
  progressDots.innerHTML = CALIB_IDS.slice(0, total).map((id, idx) => {
    let cls = 'p-dot';
    if (doneSet.has(id)) cls += ' done';
    else if (idx === calibState.stepIndex) cls += ' active';
    return `<span class="${cls}"></span>`;
  }).join('');
}

function projectVert([vx, vy, vz], yaw, pitch, cx, cy, scale) {
  const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
  const rx = vx * cosY + vz * sinY;
  const rz1 = -vx * sinY + vz * cosY;

  const cosX = Math.cos(pitch), sinX = Math.sin(pitch);
  const ry = vy * cosX - rz1 * sinX;
  return [cx + rx * scale, cy + ry * scale];
}

function drawEyeCalibration(cx, cy, dpr, ts) {
  const openL = Math.max(0, Math.min(1.2, calibState.eye_open_l || 1.0));
  const openR = Math.max(0, Math.min(1.2, calibState.eye_open_r || 1.0));

  // Outer circular glowing stage
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.25)';
  ctx.lineWidth = 2 * dpr;
  ctx.beginPath();
  ctx.arc(cx, cy, 140 * dpr, 0, Math.PI * 2);
  ctx.stroke();

  // Draw Two Eye Gauges (Left Eye & Right Eye)
  const eyeDistance = 64 * dpr;
  const eyeRadius = 38 * dpr;

  const drawEye = (x, y, openness, label, isTargetClosed) => {
    // Outer eye socket outline
    ctx.strokeStyle = openness > 0.65 ? 'rgba(56, 189, 248, 0.6)' : 'rgba(244, 63, 94, 0.8)';
    ctx.lineWidth = 2.5 * dpr;
    ctx.beginPath();
    ctx.ellipse(x, y, eyeRadius, eyeRadius * 0.58, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Sclera fill
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.fill();

    // Pupil height scales with openness
    const pupilH = Math.max(2 * dpr, eyeRadius * 0.45 * Math.min(1.0, openness));
    const pupilW = eyeRadius * 0.40;

    ctx.fillStyle = openness > 0.65 ? '#38bdf8' : '#f43f5e';
    ctx.beginPath();
    ctx.ellipse(x, y, pupilW, pupilH, 0, 0, Math.PI * 2);
    ctx.fill();

    // Label & Openness %
    ctx.fillStyle = '#94a3b8';
    ctx.font = `600 ${11 * dpr}px "Segoe UI", sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText(label, x, y + eyeRadius * 0.95);
    ctx.fillStyle = openness > 0.65 ? '#34d399' : '#fb7185';
    ctx.font = `700 ${12 * dpr}px "Segoe UI", sans-serif`;
    ctx.fillText(`${Math.round(openness * 100)}%`, x, y + eyeRadius * 1.45);
  };

  drawEye(cx - eyeDistance, cy - 10 * dpr, openL, 'LEFT EYE', false);
  drawEye(cx + eyeDistance, cy - 10 * dpr, openR, 'RIGHT EYE', calibState.stepId === 'EYE_WINK');

  // Step instruction banner inside canvas
  ctx.fillStyle = '#e2e8f0';
  ctx.font = `600 ${13 * dpr}px "Segoe UI", sans-serif`;
  ctx.textAlign = 'center';

  if (calibState.stepId === 'EYE_OPEN') {
    ctx.fillText('Establishing open-eye baseline...', cx, cy + 96 * dpr);
    if (calibState.progress > 0) {
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 4 * dpr;
      ctx.beginPath();
      ctx.arc(cx, cy, 140 * dpr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * calibState.progress);
      ctx.stroke();
    }
  } else if (calibState.stepId === 'EYE_BLINK') {
    const isDipping = ((calibState.eye_open_l || 1.0) < 0.80 && (calibState.eye_open_r || 1.0) < 0.80);
    ctx.fillStyle = isDipping ? '#34d399' : '#e2e8f0';
    ctx.fillText(isDipping ? 'Blink detected! Reopening...' : 'Blink both eyes naturally (Left Click)', cx, cy + 96 * dpr);
    if (calibState.progress > 0) {
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 4 * dpr;
      ctx.beginPath();
      ctx.arc(cx, cy, 140 * dpr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * calibState.progress);
      ctx.stroke();
    }
  } else if (calibState.stepId === 'EYE_WINK') {
    const isWinking = ((calibState.eye_open_r || 1.0) < 0.78 && (calibState.eye_open_l || 1.0) >= 0.70);
    ctx.fillStyle = isWinking ? '#34d399' : '#e2e8f0';
    ctx.fillText(isWinking ? 'Wink detected! Reopening...' : 'Wink right eye naturally (Right Click)', cx, cy + 96 * dpr);
    if (calibState.progress > 0) {
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 4 * dpr;
      ctx.beginPath();
      ctx.arc(cx, cy, 140 * dpr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * calibState.progress);
      ctx.stroke();
    }
  }
}

function drawFrame(ts) {
  const w = canvas.width;
  const h = canvas.height;
  const dpr = window.devicePixelRatio || 1;
  const cx = w / 2;
  const cy = h / 2;
  const radius = 154 * dpr;

  ctx.clearRect(0, 0, w, h);

  if (calibState.typeStep === 'eye') {
    drawEyeCalibration(cx, cy, dpr, ts);
    requestAnimationFrame(drawFrame);
    return;
  }

  // 1. Draw 4 intersecting axes: X, Y, y = x, y = -x
  ctx.strokeStyle = 'rgba(51, 65, 85, 0.55)';
  ctx.lineWidth = 1.2 * dpr;
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 4;
    ctx.beginPath();
    ctx.moveTo(cx - Math.cos(a) * radius, cy - Math.sin(a) * radius);
    ctx.lineTo(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
    ctx.stroke();
  }

  // Outer & inner concentric radar rings
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.22)';
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(51, 65, 85, 0.45)';
  ctx.setLineDash([4 * dpr, 4 * dpr]);
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.48, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);

  const doneSet = new Set(calibState.completedSteps || []);
  const pulse = 0.5 + 0.5 * Math.sin(ts / 220);

  // 2. Demo animated tilt arrow for current directional step
  const activeAxis = AXES.find((a) => a.id === calibState.stepId);
  if (activeAxis) {
    const demoLen = (58 + pulse * 44) * dpr;
    const tx = cx + activeAxis.ux * demoLen;
    const ty = cy + activeAxis.uy * demoLen;
    ctx.strokeStyle = calibState.progress > 0 ? 'rgba(16, 185, 129, 0.85)' : 'rgba(56, 189, 248, 0.72)';
    ctx.lineWidth = 3 * dpr;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(tx, ty);
    ctx.stroke();
  }

  // 3. Draw 3D Wireframe Face Net mirroring user's live head/nose tilt
  const clampedDx = Math.max(-1.2, Math.min(1.2, calibState.dx || 0));
  const clampedDy = Math.max(-1.2, Math.min(1.2, calibState.dy || 0));
  const yaw = clampedDx * 0.55;
  const pitch = -clampedDy * 0.45;
  const faceScale = 56 * dpr;
  const proj = FACE_VERTS.map((v) => projectVert(v, yaw, pitch, cx + clampedDx * 14 * dpr, cy + clampedDy * 14 * dpr, faceScale));

  const isAligning = calibState.progress > 0;
  ctx.strokeStyle = isAligning ? 'rgba(16, 185, 129, 0.75)' : 'rgba(56, 189, 248, 0.36)';
  ctx.lineWidth = 1.35 * dpr;
  ctx.beginPath();
  for (const [a, b] of FACE_EDGES) {
    ctx.moveTo(proj[a][0], proj[a][1]);
    ctx.lineTo(proj[b][0], proj[b][1]);
  }
  ctx.stroke();

  // Highlight nose tip vertex on the mesh
  const nosePt = proj[11];
  ctx.fillStyle = isAligning ? '#10b981' : '#38bdf8';
  ctx.beginPath();
  ctx.arc(nosePt[0], nosePt[1], 5.5 * dpr, 0, Math.PI * 2);
  ctx.fill();

  // 4. Center target node
  const centerDone = doneSet.has('CENTER');
  const centerActive = calibState.stepId === 'CENTER';
  if (centerActive || centerDone) {
    ctx.strokeStyle = centerDone ? '#10b981' : '#38bdf8';
    ctx.lineWidth = 2 * dpr;
    ctx.beginPath();
    ctx.arc(cx, cy, 20 * dpr, 0, Math.PI * 2);
    ctx.stroke();
    if (centerActive && calibState.progress > 0) {
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 4 * dpr;
      ctx.beginPath();
      ctx.arc(cx, cy, 20 * dpr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * calibState.progress);
      ctx.stroke();
    }
  }

  // 5. Eight directional perimeter nodes
  for (const axis of AXES) {
    const nx = cx + axis.ux * radius;
    const ny = cy + axis.uy * radius;
    const isDone = doneSet.has(axis.id);
    const isActive = calibState.stepId === axis.id;
    const nodeR = (isActive ? 20 + pulse * 3 : 17) * dpr;

    ctx.fillStyle = isDone
      ? 'rgba(16, 185, 129, 0.92)'
      : isActive
      ? 'rgba(14, 165, 233, 0.25)'
      : 'rgba(15, 23, 42, 0.9)';
    ctx.strokeStyle = isDone ? '#6ee7b7' : isActive ? '#38bdf8' : '#334155';
    ctx.lineWidth = (isActive ? 2.5 : 1.5) * dpr;
    ctx.beginPath();
    ctx.arc(nx, ny, nodeR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    if (isActive && calibState.progress > 0) {
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 4.5 * dpr;
      ctx.beginPath();
      ctx.arc(nx, ny, nodeR + 4 * dpr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * calibState.progress);
      ctx.stroke();
    }

    ctx.fillStyle = isDone ? '#052e16' : isActive ? '#e0f2fe' : '#94a3b8';
    ctx.font = `700 ${10.5 * dpr}px "Segoe UI", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(isDone ? '✓' : axis.label, nx, ny);
  }

  // 6. Live nose pointer dot inside radar
  const ptrX = cx + clampedDx * radius * 0.85;
  const ptrY = cy + clampedDy * radius * 0.85;
  ctx.fillStyle = isAligning ? '#10b981' : '#f8fafc';
  ctx.shadowColor = isAligning ? '#10b981' : '#38bdf8';
  ctx.shadowBlur = 10 * dpr;
  ctx.beginPath();
  ctx.arc(ptrX, ptrY, 6 * dpr, 0, Math.PI * 2);
  ctx.fill();
  ctx.shadowBlur = 0;

  requestAnimationFrame(drawFrame);
}

requestAnimationFrame(drawFrame);

function applyCalibrationUpdate(data) {
  if (!data || data.type !== 'calibration_progress') return;
  calibState = data;
  stepBadge.textContent = `STEP ${data.stepIndex + 1} OF ${data.totalSteps}`;
  stepTitle.textContent = data.label;

  if (data.hint) {
    stepHint.textContent = data.hint;
  } else if (data.stepId === 'CENTER') {
    stepHint.textContent = 'Hold steady at center to establish your neutral face-mesh origin';
  } else if (data.progress > 0) {
    stepHint.textContent = 'Great! Hold steady until the ring turns green...';
  } else {
    stepHint.textContent = 'Follow the arrow and turn your nose comfortably toward the glowing target';
  }
  renderDots();
}

const canvasStage = document.getElementById('canvasStage');
const completeStage = document.getElementById('completeStage');
const doneBtn = document.getElementById('doneBtn');
const calibFooter = document.getElementById('calibFooter');

let countdownInterval = null;

function showCompletionScreen(payload) {
  if (canvasStage) canvasStage.style.display = 'none';
  if (skipBtn) skipBtn.style.display = 'none';
  if (completeStage) completeStage.style.display = 'flex';
  if (calibFooter) calibFooter.style.display = 'none';

  stepBadge.textContent = 'COMPLETE';
  stepBadge.style.color = '#34d399';
  stepBadge.style.borderColor = 'rgba(52, 211, 153, 0.4)';
  stepTitle.textContent = 'Setup Complete!';
  stepHint.textContent = 'Your personalized eye & head tilt profile is active.';

  let countdown = 5;
  if (doneBtn) {
    doneBtn.textContent = `Start Tracking (${countdown}s)`;
    clearInterval(countdownInterval);
    countdownInterval = setInterval(() => {
      countdown -= 1;
      if (countdown <= 0) {
        clearInterval(countdownInterval);
        if (window.api && window.api.closeCalibration) {
          window.api.closeCalibration();
        }
      } else {
        doneBtn.textContent = `Start Tracking (${countdown}s)`;
      }
    }, 1000);

    doneBtn.addEventListener('click', () => {
      clearInterval(countdownInterval);
      if (window.api && window.api.closeCalibration) {
        window.api.closeCalibration();
      }
    });
  }
}

skipBtn.addEventListener('click', async () => {
  if (window.api && window.api.skipCalibration) {
    await window.api.skipCalibration();
  }
});

if (window.api && window.api.onCalibrationProgress) {
  window.api.onCalibrationProgress(applyCalibrationUpdate);
}

if (window.api && window.api.onCalibrationComplete) {
  window.api.onCalibrationComplete(showCompletionScreen);
}

if (window.api && window.api.onEyeStatus) {
  window.api.onEyeStatus((status) => {
    if (!status) return;
    if (status.state === 'no_face') {
      stepHint.textContent = 'Looking for face... Please look directly at the webcam.';
    } else if (status.state === 'no_camera') {
      stepHint.textContent = status.message || 'No webcam detected. Please connect a webcam.';
    } else if (status.state === 'error') {
      stepHint.textContent = 'Camera error: ' + (status.message || 'Check camera permissions');
    }
  });
}

renderDots();
