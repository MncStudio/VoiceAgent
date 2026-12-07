const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld(
  'petDesktop',
  Object.freeze({
    getSettings: () => ipcRenderer.invoke('pet:get-settings'),
    saveSettings: (value) => ipcRenderer.invoke('pet:save-settings', value),
    revokeMicrophone: () => ipcRenderer.invoke('pet:revoke-microphone'),
    openSettings: () => ipcRenderer.send('pet:open-settings'),
    recordInteraction: (value) => ipcRenderer.send('pet:interaction', value),
    openMenu: () => ipcRenderer.send('pet:menu'),
    passthrough: (value) => ipcRenderer.send('pet:passthrough', value === true),
    windowShape: (rects) => ipcRenderer.send('pet:window-shape', rects),
    beginDrag: () => ipcRenderer.send('pet:begin-drag'),
    move: () => ipcRenderer.send('pet:move'),
    endDrag: () => ipcRenderer.send('pet:end-drag'),
    onPlacement: (handler) => {
      const listener = (_event, placement) => handler(placement);
      ipcRenderer.on('pet:placement', listener);
      return () => ipcRenderer.removeListener('pet:placement', listener);
    },
    voiceChanged: (value) => ipcRenderer.send('pet:voice-changed', value === true),
    onPlaybackDiagnostic: (handler) => {
      const listener = (_event, command, id) => handler(command, id);
      ipcRenderer.on('pet:playback-diagnostic', listener);
      return () => ipcRenderer.removeListener('pet:playback-diagnostic', listener);
    },
    finishPlaybackDiagnostic: (id, report) =>
      ipcRenderer.send('pet:playback-diagnostic-result', id, report),
    onVoiceCommand: (handler) => {
      const listener = (_event, command) => {
        if (['enable', 'disable', 'stop'].includes(command)) handler(command);
      };
      ipcRenderer.on('pet:voice-command', listener);
      return () => ipcRenderer.removeListener('pet:voice-command', listener);
    },
  }),
);
