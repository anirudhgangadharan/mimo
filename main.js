const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { resolveTrackerExe, copyCsvSnapshot, exportJson } = require('./src/exportHelper');

let mainWindow = null;
let widgetWindow = null;
let calibrationWindow = null;
let tray = null;
let trackerProcess = null;
let eyeProcess = null;
let eyeStopping = false;
let eyeRestart = false;
let eyeRetryCount = 0;
let eyeRetryTimer = null;
let eyeEnabled = false;
let eyeStatePayload = { enabled: false, state: 'off', fps: 0 };
let isPaused = false;
let isWindowVisible = true;
let isQuitting = false;
let currentMode = '1MS_SMART';
let lastTelemetry = null;

const logsDir = app.isPackaged
  ? path.join(app.getPath('userData'), 'logs')
  : path.join(__dirname, 'logs');

if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}

/**
 * Builds a minimal 16x16 PNG buffer in memory for the Windows system tray icon.
 */
function createTrayIcon() {
  const size = 16;
  const raw = Buffer.alloc(size * (1 + size * 4));
  const cx = 7.5;
  const cy = 7.5;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= 4.0) {
        // Teal core (#14b8a6)
        raw[idx] = 20; raw[idx + 1] = 184; raw[idx + 2] = 166; raw[idx + 3] = 255;
      } else if (dist <= 6.8) {
        // Dark slate ring (#0f172a)
        raw[idx] = 15; raw[idx + 1] = 23; raw[idx + 2] = 42; raw[idx + 3] = 255;
      } else {
        raw[idx] = 0; raw[idx + 1] = 0; raw[idx + 2] = 0; raw[idx + 3] = 0;
      }
    }
  }

  function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc ^= buf[i];
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA

  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);

  return nativeImage.createFromBuffer(png);
}

function startTrackerProcess() {
  const baseDir = app.isPackaged ? process.resourcesPath : __dirname;
  const trackerExe = resolveTrackerExe(baseDir);
  if (!fs.existsSync(trackerExe)) {
    console.error(`Tracker binary not found at ${trackerExe}`);
    return;
  }

  trackerProcess = spawn(trackerExe, [logsDir, currentMode], {
    stdio: ['pipe', 'pipe', 'inherit']
  });

  let lineBuffer = '';

  trackerProcess.stdout.on('data', (data) => {
    lineBuffer += data.toString();
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop();

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed.type === 'telemetry') {
          lastTelemetry = parsed;
        }

        if (mainWindow && !mainWindow.isDestroyed() && isWindowVisible) {
          mainWindow.webContents.send('telemetry-update', parsed);
        }
      } catch (err) {
        // Ignore partial non-JSON lines
      }
    }
  });

  trackerProcess.on('exit', (code) => {
    console.log(`Tracker process exited with code ${code}`);
    trackerProcess = null;
  });
}

function stopTrackerProcess() {
  const proc = trackerProcess;
  if (!proc || proc.exitCode !== null) return;
  proc.stdin.on('error', () => {});
  proc.stdin.end('STOP\n');
  setTimeout(() => {
    if (proc.exitCode === null) proc.kill();
  }, 10000).unref();
}

function showCalibrationOverlay() {
  if (calibrationWindow && !calibrationWindow.isDestroyed()) {
    calibrationWindow.show();
    return;
  }
  const { workArea } = screen.getPrimaryDisplay();
  const width = 520;
  const height = 568;
  calibrationWindow = new BrowserWindow({
    width,
    height,
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  calibrationWindow.setAlwaysOnTop(true, 'screen-saver');
  calibrationWindow.loadFile(path.join(__dirname, 'renderer', 'calibration.html'));
  calibrationWindow.on('closed', () => {
    calibrationWindow = null;
  });
}

function closeCalibrationOverlay() {
  if (calibrationWindow && !calibrationWindow.isDestroyed()) {
    calibrationWindow.close();
  }
  calibrationWindow = null;
}

function broadcastEyeStatus(payload) {
  if (payload.type === 'calibration_progress') {
    if (calibrationWindow && !calibrationWindow.isDestroyed()) {
      calibrationWindow.webContents.send('calibration-progress', payload);
    }
    return;
  }
  if (payload.type === 'calibration_complete') {
    if (calibrationWindow && !calibrationWindow.isDestroyed()) {
      calibrationWindow.webContents.send('calibration-complete', payload);
    }
    return;
  }
  const clickEvent = payload.type === 'eye_click' || payload.type === 'eye_click_failed';
  if (!clickEvent) {
    eyeStatePayload = { ...payload, enabled: eyeEnabled };
  }
  const msg = clickEvent ? payload : eyeStatePayload;
  if (widgetWindow && !widgetWindow.isDestroyed()) {
    widgetWindow.webContents.send('eye-status-update', msg);
  }
  if (mainWindow && !mainWindow.isDestroyed() && isWindowVisible) {
    mainWindow.webContents.send('eye-status-update', msg);
  }
  if (calibrationWindow && !calibrationWindow.isDestroyed()) {
    calibrationWindow.webContents.send('eye-status-update', msg);
  }
}

function startEyeTracker() {
  clearTimeout(eyeRetryTimer);
  eyeRetryTimer = null;
  if (eyeProcess) {
    if (eyeStopping) eyeRestart = true;
    return;
  }
  const baseDir = app.isPackaged ? process.resourcesPath : __dirname;
  const scriptPath = path.join(baseDir, 'src', 'eye_tracker.py');
  if (!fs.existsSync(scriptPath)) {
    eyeEnabled = false;
    broadcastEyeStatus({ state: 'error', message: 'eye_tracker.py missing' });
    return;
  }

  const debugLogPath = path.join(logsDir, 'eye_debug.log');
  function logDebug(msg) {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    try {
      fs.appendFile(debugLogPath, line, () => {});
    } catch (e) {}
  }

  logDebug(`[startEyeTracker] Spawning python: scriptPath=${scriptPath}, logsDir=${logsDir}`);

  eyeEnabled = true;
  showCalibrationOverlay();
  broadcastEyeStatus({ state: 'calibrating', fps: 0 });
  updateTrayMenu();

  const proc = eyeProcess = spawn('python', ['-u', scriptPath, '--logs-dir', logsDir], {
    env: { ...process.env, KINEMATICS_LOGS_DIR: logsDir },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let eyeBuf = '';
  let lastFrame = Date.now();
  let timedOut = false;
  let healthySince = null;
  const watchdog = setInterval(() => {
    if (!eyeStopping && Date.now() - lastFrame > 15000) {
      timedOut = true;
      proc.kill();
    }
  }, 1000);
  proc.stdin.on('error', (err) => logDebug(err.message));
  proc.stdout.on('data', (data) => {
    if (eyeProcess !== proc || eyeStopping) return;
    eyeBuf += data.toString();
    const lines = eyeBuf.split('\n');
    eyeBuf = lines.pop();
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed.type === 'frame_health') {
          lastFrame = Date.now();
          if (healthySince === null) healthySince = Date.now();
          if (Date.now() - healthySince >= 30000) eyeRetryCount = 0;
        }
        else broadcastEyeStatus(parsed);
      } catch (e) {
        logDebug(`[stdout non-json] ${line}`);
      }
    }
  });

  eyeProcess.stderr.on('data', (err) => {
    const text = err.toString().trim();
    if (text) {
      console.error('[eye_tracker]', text);
      logDebug(`[stderr] ${text}`);
    }
  });

  let processError;
  proc.on('error', (err) => { processError = err.message; });
  proc.on('close', (code) => {
    clearInterval(watchdog);
    if (eyeProcess !== proc) return;
    eyeProcess = null;
    eyeStopping = false;
    eyeEnabled = false;
    if (eyeRestart && !isQuitting) {
      eyeRestart = false;
      startEyeTracker();
      return;
    }
    if (timedOut && eyeRetryCount < 2 && !isQuitting) {
      eyeRetryCount++;
      eyeEnabled = true;
      broadcastEyeStatus({ state: 'calibrating', message: 'Reconnecting camera…', fps: 0 });
      eyeRetryTimer = setTimeout(startEyeTracker, eyeRetryCount * 1000);
      return;
    }
    const message = processError || (timedOut ? 'Camera stopped delivering frames. Toggle eye control to retry.' : null);
    broadcastEyeStatus(message ? { state: 'error', message } : { state: 'off', fps: 0 });
    closeCalibrationOverlay();
    updateTrayMenu();
  });
}

function stopEyeTracker() {
  clearTimeout(eyeRetryTimer);
  eyeRetryTimer = null;
  eyeRetryCount = 0;
  eyeEnabled = false;
  eyeRestart = false;
  closeCalibrationOverlay();
  const proc = eyeProcess;
  if (proc && !eyeStopping) {
    eyeStopping = true;
    proc.stdin.end('STOP\n');
    setTimeout(() => {
      if (eyeProcess === proc) proc.kill();
    }, 10000).unref();
  }
  broadcastEyeStatus({ state: 'off', fps: 0 });
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open Kinematics Studio',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
          isWindowVisible = true;
        }
      }
    },
    {
      label: widgetWindow && widgetWindow.isVisible() ? 'Hide Floating Eye Widget' : 'Show Floating Eye Widget',
      click: () => {
        if (!widgetWindow || widgetWindow.isDestroyed()) {
          createWidgetWindow();
        } else if (widgetWindow.isVisible()) {
          widgetWindow.hide();
        } else {
          widgetWindow.show();
        }
        updateTrayMenu();
      }
    },
    {
      label: eyeEnabled ? 'Eye Cursor Control: Turn OFF' : 'Eye Cursor Control: Turn ON',
      click: () => {
        if (eyeEnabled) stopEyeTracker();
        else startEyeTracker();
      }
    },
    { type: 'separator' },
    {
      label: isPaused ? 'Resume Logging' : 'Pause Logging',
      click: () => {
        togglePauseState();
      }
    },
    { type: 'separator' },
    {
      label: 'Quit Completely',
      click: () => {
        isQuitting = true;
        stopEyeTracker();
        stopTrackerProcess();
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(contextMenu);
}

function togglePauseState() {
  if (!trackerProcess) return { isPaused };
  if (isPaused) {
    trackerProcess.stdin.write('RESUME\n');
    isPaused = false;
  } else {
    trackerProcess.stdin.write('PAUSE\n');
    isPaused = true;
  }
  updateTrayMenu();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('pause-state-changed', { isPaused });
  }
  return { isPaused };
}

function createTray() {
  try {
    tray = new Tray(createTrayIcon());
    tray.setToolTip('Kinematics Studio (1ms / 1000Hz Active)');
    tray.on('double-click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
        isWindowVisible = true;
      }
    });
    updateTrayMenu();
  } catch (err) {
    console.warn('Tray initialization skipped:', err.message);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 840,
    minWidth: 940,
    minHeight: 660,
    backgroundColor: '#070b14',
    title: 'Kinematics Studio — 1ms (1000Hz) Telemetry',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.on('minimize', () => {
    isWindowVisible = false;
  });

  mainWindow.on('restore', () => {
    isWindowVisible = true;
    if (lastTelemetry && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('telemetry-update', lastTelemetry);
    }
  });

  mainWindow.on('hide', () => {
    isWindowVisible = false;
  });

  mainWindow.on('show', () => {
    isWindowVisible = true;
    if (lastTelemetry && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('telemetry-update', lastTelemetry);
    }
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow.hide();
      isWindowVisible = false;
    } else {
      stopEyeTracker();
      stopTrackerProcess();
    }
  });
}

function createWidgetWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const width = 286;
  const height = 62;
  widgetWindow = new BrowserWindow({
    width,
    height,
    x: workArea.x + workArea.width - width - 16,
    y: workArea.y + 16,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  widgetWindow.setAlwaysOnTop(true, 'screen-saver');
  widgetWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  widgetWindow.loadFile(path.join(__dirname, 'renderer', 'widget.html'));

  widgetWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      widgetWindow.hide();
      updateTrayMenu();
    }
  });
}

// IPC Handlers
ipcMain.handle('get-initial-state', () => {
  return {
    isPaused,
    currentMode,
    logsDir,
    lastTelemetry,
    eyeState: eyeStatePayload,
    hasTray: Boolean(tray)
  };
});

ipcMain.handle('get-eye-state', () => eyeStatePayload);

ipcMain.handle('set-eye-control', (event, enabled) => {
  if (enabled) startEyeTracker();
  else stopEyeTracker();
  return eyeStatePayload;
});

ipcMain.handle('recenter-eye', () => {
  if (eyeProcess && eyeEnabled) {
    showCalibrationOverlay();
    try {
      eyeProcess.stdin.write('RECENTER\n');
    } catch (e) {}
  }
  return true;
});

ipcMain.handle('skip-calibration', () => {
  closeCalibrationOverlay();
  if (eyeProcess && eyeEnabled) {
    try {
      eyeProcess.stdin.write('SKIP_CALIBRATION\n');
    } catch (e) {}
  }
  return true;
});

ipcMain.handle('close-calibration', () => {
  closeCalibrationOverlay();
  return true;
});

ipcMain.handle('show-main-window', () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
  isWindowVisible = true;
  if (lastTelemetry && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('telemetry-update', lastTelemetry);
  }
  return true;
});

ipcMain.handle('toggle-floating-widget', () => {
  if (!widgetWindow || widgetWindow.isDestroyed()) {
    createWidgetWindow();
    updateTrayMenu();
    return { visible: true };
  }
  if (widgetWindow.isVisible()) {
    widgetWindow.hide();
    updateTrayMenu();
    return { visible: false };
  }
  widgetWindow.show();
  updateTrayMenu();
  return { visible: true };
});

ipcMain.handle('toggle-pause', () => {
  return togglePauseState();
});

ipcMain.handle('set-sampling-mode', (event, mode) => {
  currentMode = mode;
  if (trackerProcess) {
    trackerProcess.stdin.write(`MODE ${mode}\n`);
  }
  if (tray) {
    const labelMap = {
      '1MS_SMART': '1ms Smart (1000Hz)',
      '1MS_RAW': '1ms Raw (1000Hz)',
      '4MS': '4ms Balanced (250Hz)',
      '10MS': '10ms Eco (100Hz)'
    };
    tray.setToolTip(`Kinematics Studio (${labelMap[mode] || mode})`);
  }
  return { success: true, mode: currentMode };
});

ipcMain.handle('get-log-files', () => {
  try {
    const files = fs.readdirSync(logsDir)
      .filter((f) => f.endsWith('.csv'))
      .map((name) => {
        const full = path.join(logsDir, name);
        const stat = fs.statSync(full);
        return {
          name,
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString()
        };
      })
      .sort((a, b) => b.name.localeCompare(a.name));
    return { logsDir, files };
  } catch (err) {
    return { logsDir, files: [], error: err.message };
  }
});

ipcMain.handle('open-logs-folder', () => {
  shell.openPath(logsDir);
  return true;
});

ipcMain.handle('quit-app', () => {
  isQuitting = true;
  stopEyeTracker();
  stopTrackerProcess();
  app.quit();
});

ipcMain.handle('export-dataset', async (event, options = {}) => {
  if (!mainWindow) return { success: false };

  const format = typeof options === 'string' ? options : (options?.format || 'csv');
  const today = new Date().toISOString().slice(0, 10);
  const targetLogName = options?.fileName || `kinematics_${today}.csv`;

  if (!['csv', 'json'].includes(format) || !/^kinematics_[\d_-]+(?:legacy_[\d_-]+)?\.csv$/i.test(targetLogName)) {
    return { success: false, error: 'Invalid export format or log name.' };
  }

  const defaultPath = path.join(
    app.getPath('documents'),
    targetLogName.replace(/\.csv$/i, `.${format}`)
  );

  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Kinematics Dataset',
    defaultPath,
    filters: [
      { name: format.toUpperCase() + ' Files', extensions: [format] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });

  if (canceled || !filePath) {
    return { success: false, canceled: true };
  }

  try {
    const sourceLog = path.join(logsDir, targetLogName);
    if (!fs.existsSync(sourceLog)) {
      return { success: false, error: 'Log file not found yet.' };
    }

    const staged = path.join(path.dirname(filePath), '.kinematics-' + require('crypto').randomUUID() + '.tmp');
    try {
      if (format === 'csv') await copyCsvSnapshot(sourceLog, staged);
      else await exportJson(sourceLog, staged);
      await fs.promises.rename(staged, filePath);
    } finally {
      await fs.promises.rm(staged, { force: true });
    }

    return { success: true, filePath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

let modelTraining = null;
function executeModelTraining() {
  if (modelTraining) return modelTraining;
  modelTraining = new Promise((resolve) => {
    const baseDir = app.isPackaged ? process.resourcesPath : __dirname;
    const trainScript = path.join(baseDir, 'src', 'train_personalized_model.py');
    if (!fs.existsSync(trainScript)) {
      return resolve({ status: 'error', message: 'Trainer script missing' });
    }
    const proc = spawn('python', ['-u', trainScript, '--logs-dir', logsDir], {
      env: { ...process.env, KINEMATICS_LOGS_DIR: logsDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdoutBuf = '';
    let stderrBuf = '';
    proc.stdout.on('data', (d) => { stdoutBuf += d.toString(); });
    proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });
    proc.on('error', (err) => resolve({ status: 'error', error: err.message }));
    proc.on('close', (code) => {
      try {
        const parsed = JSON.parse(stdoutBuf.trim());
        resolve(parsed);
      } catch (e) {
        if (code === 0) {
          resolve({ status: 'success', raw: stdoutBuf.trim() });
        } else {
          resolve({ status: 'error', code, error: stderrBuf.trim() || 'Training failed' });
        }
      }
    });
  }).finally(() => { modelTraining = null; });
  return modelTraining;
}

function scheduleDailyTraining() {
  const now = new Date();
  const next2am = new Date();
  next2am.setHours(2, 0, 0, 0);
  if (now.getTime() >= next2am.getTime()) {
    next2am.setDate(next2am.getDate() + 1);
  }
  const delayMs = next2am.getTime() - now.getTime();
  setTimeout(() => {
    executeModelTraining().then((res) => {
      console.log('[Daily 2AM Model Training]', res);
    });
    setInterval(() => {
      executeModelTraining().then((res) => {
        console.log('[Daily 2AM Model Training]', res);
      });
    }, 24 * 60 * 60 * 1000);
  }, delayMs);
}

ipcMain.handle('train-personalized-model', async () => {
  return await executeModelTraining();
});

ipcMain.handle('get-model-info', () => {
  const modelPath = path.join(logsDir, 'personalized_model.json');
  if (fs.existsSync(modelPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(modelPath, 'utf-8'));
      return { status: 'success', model: data };
    } catch (e) {}
  }
  return { status: 'none', message: 'No personalized model trained yet' };
});

app.whenReady().then(() => {
  startTrackerProcess();
  createTray();
  createWidgetWindow();
  scheduleDailyTraining();
  if (!process.argv.includes('--widget-only')) {
    createWindow();
  } else {
    isWindowVisible = false;
  }

  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
    } else {
      mainWindow.show();
    }
  });
});

app.on('window-all-closed', () => {
  if (isQuitting) {
    stopEyeTracker();
    stopTrackerProcess();
    if (process.platform !== 'darwin') {
      app.quit();
    }
  }
});

let shutdownComplete = false;
let shutdownPending = false;
function awaitWorkerExit(proc) {
  if (!proc || proc.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const deadline = setTimeout(() => {
      proc.kill();
      resolve();
    }, 10000);
    proc.once('close', () => { clearTimeout(deadline); resolve(); });
  });
}
app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (shutdownPending) return;
  shutdownPending = true;
  isQuitting = true;
  const workers = [trackerProcess, eyeProcess];
  const exits = workers.map(awaitWorkerExit);
  stopEyeTracker();
  if (trackerProcess) trackerProcess.stdin.end('STOP\n');
  Promise.all(exits).finally(() => {
    shutdownComplete = true;
    app.quit();
  });
});
