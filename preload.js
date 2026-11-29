const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getInitialState: () => ipcRenderer.invoke('get-initial-state'),
  togglePause: () => ipcRenderer.invoke('toggle-pause'),
  setSamplingMode: (mode) => ipcRenderer.invoke('set-sampling-mode', mode),
  getLogFiles: () => ipcRenderer.invoke('get-log-files'),
  openLogsFolder: () => ipcRenderer.invoke('open-logs-folder'),
  exportDataset: (options) => ipcRenderer.invoke('export-dataset', options),
  quitApp: () => ipcRenderer.invoke('quit-app'),
  getEyeState: () => ipcRenderer.invoke('get-eye-state'),
  setEyeControl: (enabled) => ipcRenderer.invoke('set-eye-control', enabled),
  recenterEye: () => ipcRenderer.invoke('recenter-eye'),
  skipCalibration: () => ipcRenderer.invoke('skip-calibration'),
  showMainWindow: () => ipcRenderer.invoke('show-main-window'),
  toggleFloatingWidget: () => ipcRenderer.invoke('toggle-floating-widget'),
  trainPersonalizedModel: () => ipcRenderer.invoke('train-personalized-model'),
  getModelInfo: () => ipcRenderer.invoke('get-model-info'),
  closeCalibration: () => ipcRenderer.invoke('close-calibration'),
  onTelemetry: (callback) => {
    ipcRenderer.on('telemetry-update', (event, data) => callback(data));
  },
  onPauseStateChanged: (callback) => {
    ipcRenderer.on('pause-state-changed', (event, data) => callback(data));
  },
  onEyeStatus: (callback) => {
    ipcRenderer.on('eye-status-update', (event, data) => callback(data));
  },
  onCalibrationProgress: (callback) => {
    ipcRenderer.on('calibration-progress', (event, data) => callback(data));
  },
  onCalibrationComplete: (callback) => {
    ipcRenderer.on('calibration-complete', (event, data) => callback(data));
  }
});
