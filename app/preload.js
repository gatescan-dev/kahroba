const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kahroba', {
  bist: (opts) => ipcRenderer.invoke('bist', opts),
  onBistStep: (cb) => { ipcRenderer.removeAllListeners('bist-step'); ipcRenderer.on('bist-step', (_e, s) => cb(s)); },
  reconnect: () => ipcRenderer.invoke('reconnect'),
  restartWsl: () => ipcRenderer.invoke('restart-wsl'),
  openLog: () => ipcRenderer.invoke('open-log'),
  netlistsvg: (json) => ipcRenderer.invoke('netlistsvg', json),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  wslPath: (p) => ipcRenderer.invoke('wsl-path', p),
  reveal: (p) => ipcRenderer.invoke('reveal', p),
  pickFiles: () => ipcRenderer.invoke('pick-files'),
  surferNative: (wave) => ipcRenderer.invoke('surfer-native', wave),
  runSetup: () => ipcRenderer.invoke('run-setup'),
});
