const { contextBridge, ipcRenderer } = require('electron');

const info = ipcRenderer.sendSync('slidevivo:info');
contextBridge.exposeInMainWorld('slidevivoDesktop', {
  version: info.version,
  compatMode: info.compatMode,
  // O painel abriu: confirma que esta versão funciona e passa a receber os avisos.
  onUpdate: (cb) => {
    ipcRenderer.on('slidevivo:update', (_event, state) => cb(state));
    ipcRenderer.send('slidevivo:ready');
  },
  checkUpdate: () => ipcRenderer.send('slidevivo:check'),
  cancelUpdate: () => ipcRenderer.send('slidevivo:cancel'),
  restartUpdate: () => ipcRenderer.send('slidevivo:restart'),
  installUpdate: () => ipcRenderer.send('slidevivo:install'),
  setCompatMode: (on) => ipcRenderer.send('slidevivo:compat', Boolean(on)),
});
