// The only bridge between the window and Node. Each call maps to one ipcMain handler in main.js.
const { contextBridge, ipcRenderer } = require('electron');

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);

contextBridge.exposeInMainWorld('sl', {
  getState: call('state:get'),
  setState: call('state:set'),
  pickFolder: call('folder:pick'),
  removeFolder: call('folder:remove'),
  listFolder: call('folder:list'),
  thumb: call('photo:thumb'),
  info: call('photo:info'),
  decode: call('photo:decode'),
  readSidecar: call('sidecar:read'),
  writeSidecar: call('sidecar:write'),
  saveLayer: call('layer:save'),
  saveThumb: call('thumb:save'),
  getPresets: call('presets:get'),
  setPresets: call('presets:set'),
  pickExportDir: call('export:pickDir'),
  writeExport: call('export:write'),
  reveal: call('shell:reveal'),
  aiAvailable: call('ai:available'),
  aiEdit: call('ai:edit'),
  aiCancel: call('ai:cancel'),
  onAiProgress: (fn) => ipcRenderer.on('ai:progress', (_e, msg) => fn(msg)),
  fileURL: (p) => 'sl://app/__file?p=' + encodeURIComponent(p),
});
