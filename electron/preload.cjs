const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('meetingRoomDesktop', {
  isDesktop: true,
  pickFolder: (defaultPath = '') => ipcRenderer.invoke('mr:pick-folder', defaultPath),
  revealInFolder: (filePath) => ipcRenderer.invoke('mr:reveal-in-folder', filePath),
});
