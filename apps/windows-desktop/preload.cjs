const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, handler) {
  if (typeof handler !== 'function') return () => {};
  const wrapped = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld('campusDesktop', {
  platform: process.platform,
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  copyText: (text) => ipcRenderer.invoke('app:copyText', String(text ?? '')),
  openPrivacySettings: (urlOrUrls) => ipcRenderer.invoke('app:openPrivacySettings', urlOrUrls),

  listNics: (opts) => ipcRenderer.invoke('net:listNics', opts || {}),
  parsePairingUri: (rawUri) => ipcRenderer.invoke('client:parseUri', rawUri),

  getHostState: () => ipcRenderer.invoke('host:getState'),
  getPermissions: (opts) => ipcRenderer.invoke('host:getPermissions', opts || {}),
  startHost: (opts) => ipcRenderer.invoke('host:start', opts || {}),
  stopHost: () => ipcRenderer.invoke('host:stop'),

  listDevices: () => ipcRenderer.invoke('devices:list'),
  saveDevice: (device) => ipcRenderer.invoke('devices:save', device),
  deleteDevice: (id) => ipcRenderer.invoke('devices:delete', id),

  getClientState: () => ipcRenderer.invoke('client:getState'),
  discoverMdns: (opts) => ipcRenderer.invoke('client:discoverMdns', opts || {}),
  connectClient: (opts) => ipcRenderer.invoke('client:connect', opts || {}),
  disconnectClient: () => ipcRenderer.invoke('client:disconnect'),

  onHostStateChanged: (cb) => subscribe('host:stateChanged', cb),
  onHostLog: (cb) => subscribe('host:log', cb),
  onClientStateChanged: (cb) => subscribe('client:stateChanged', cb),
});
