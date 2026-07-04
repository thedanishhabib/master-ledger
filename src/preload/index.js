const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  showOpenDialog: () => ipcRenderer.invoke('dialog:showOpenDialog'),
  processItem: (data) => ipcRenderer.send('process:item', data),
  onCollisionDetected: (callback) => {
    const listener = (event, data) => callback(data);
    ipcRenderer.on('collision-detected', listener);
    return () => ipcRenderer.off('collision-detected', listener);
  },
  onProcessFinished: (callback) => {
    const listener = (event, data) => callback(data);
    ipcRenderer.on('process-finished', listener);
    return () => ipcRenderer.off('process-finished', listener);
  },
  sendError: (errorInfo) => ipcRenderer.send('renderer-error', errorInfo)
});
