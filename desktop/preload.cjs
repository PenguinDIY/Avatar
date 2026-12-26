const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('avatarDesktop', {
  loaded: error => ipcRenderer.send('avatar:loaded', error ? String(error).slice(0, 300) : ''),
});
