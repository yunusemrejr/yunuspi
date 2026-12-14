const { contextBridge, ipcRenderer } = require('electron');

// Key hints name this platform's modifier (kbd .mod in styles/base.css).
window.addEventListener('DOMContentLoaded', () => { document.documentElement.dataset.os = process.platform; });

const invoke = (action, input) => ipcRenderer.invoke('yunuspi:action', action, input);
contextBridge.exposeInMainWorld('yunuspi', Object.freeze({
  snapshot: () => invoke('snapshot'),
  checkUpdate: () => invoke('check_update'),
  applyUpdate: sha => invoke('apply_update', { sha }),
  chooseProject: () => invoke('chooseProject'),
  createSession: projectId => invoke('createSession', { projectId }),
  openSession: (id, revision) => invoke('openSession', { id, revision }),
  warm: id => invoke('warm', { id }),
  history: (id, before, revision, anchor) => invoke('history', { id, before, revision, anchor }),
  recoveredInput: id => invoke('recoveredInput', { id }),
  reviewRecoveredInput: (id, batchId, messageId) => invoke('reviewRecoveredInput', { id, batchId, messageId }),
  sendRecoveredInput: (id, batchId, messageId, digest) => invoke('sendRecoveredInput', { id, batchId, messageId, digest }),
  sessionAction: (id, action) => invoke('sessionAction', { id, action }),
  projectAction: (id, action) => invoke('projectAction', { id, action }),
  checkCommand: (id, message) => invoke('checkCommand', { id, message }),
  updateSession: (id, patch) => invoke('updateSession', { id, patch }),
  prompt: (id, message, images, delivery, desktopInputId) => invoke('prompt', { id, message, images, delivery, desktopInputId }),
  continueTurn: id => invoke('continueTurn', { id }),
  abort: id => invoke('abort', { id }),
  models: id => invoke('models', { id }),
  setModel: (id, provider, modelId) => invoke('setModel', { id, provider, modelId }),
  setThinking: (id, level) => invoke('setThinking', { id, level }),
  stats: id => invoke('stats', { id }),
  commands: id => invoke('commands', { id }),
  extensionResponse: (id, response) => invoke('extensionResponse', { id, response }),
  chooseImages: () => invoke('chooseImages'),
  openExternal: url => invoke('openExternal', { url }),
  copyText: value => invoke('copyText', { value }),
  openData: () => invoke('openData'),
  importSession: () => invoke('importSession'),
  exportSession: id => invoke('exportSession', { id }),
  saveCredential: (provider, key) => invoke('saveCredential', { provider, key }),
  localModels: (op, input) => invoke('localModels', { ...input, op }),
  ml: (op, input) => invoke('ml', { ...input, op }),
  refreshCatalogs: id => invoke('refreshCatalogs', { id }),
  modelChoices: id => invoke('modelChoices', { id }),
  setModelProvider: (modelId, provider) => invoke('setModelProvider', { modelId, provider }),
  setModelUpstream: (modelId, upstream) => invoke('setModelUpstream', { modelId, upstream }),
  modelUpstreams: modelId => invoke('modelUpstreams', { modelId }),
  modelFacts: () => invoke('modelFacts', {}),
  currentModel: id => invoke('currentModel', { id }),
  teamSettings: () => invoke('teamSettings'),
  setTeam: (role, value) => invoke('setTeam', { role, value }),
  onEvent: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('yunuspi:event', listener);
    return () => ipcRenderer.removeListener('yunuspi:event', listener);
  },
}));
