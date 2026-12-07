const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  Tray,
  nativeImage,
  screen,
  session,
  dialog,
  shell,
  clipboard,
} = require('electron');
const path = require('node:path');
const { readSettings, editSettings, writeSettings } = require('./config.cjs');
const { petPlacement, dragAvatar } = require('./pet-placement.cjs');
const { startLocalServer } = require('./local-server.cjs');
const { linuxLoginEnabled, setLinuxLogin } = require('./linux-login.cjs');
const { AudioService } = require('./audio-service.cjs');
const linux = process.platform === 'linux';
const windows = process.platform === 'win32';

if (!app.isPackaged && process.env.SHANTOU_PET_DATA_DIR)
  app.setPath('userData', path.resolve(process.env.SHANTOU_PET_DATA_DIR));
const single = app.requestSingleInstanceLock();
if (!single) app.quit();
let pet, preferences, tray, bridge, settings, settingsFile, saveTimer, drag, permissionPrompt;
let lastInteraction;
let playbackDiagnostic;
let diagnosticId = 0;
let audioService;
let placement;
let quitting = false,
  voice = false,
  microphoneAllowed = false;
function placementDisplay(point = settings.avatarPosition) {
  if (point) return screen.getDisplayNearestPoint({ x: Math.round(point.x + 119 * settings.scale), y: Math.round(point.y + 135 * settings.scale) });
  if (settings.position) return screen.getDisplayMatching({ ...settings.position, width: Math.round(1060 * settings.scale), height: Math.round(720 * settings.scale) });
  return screen.getPrimaryDisplay();
}
function placePet(point = settings.avatarPosition, display = placementDisplay(point)) {
  placement = petPlacement(point, settings.scale, display.workArea, settings.position, settings.dialogueWidth);
  settings.avatarPosition = placement.position;
  settings.position = { x: placement.bounds.x, y: placement.bounds.y };
  if (pet && !pet.isDestroyed()) {
    const current = pet.getBounds();
    if (Object.keys(placement.bounds).some(key => placement.bounds[key] !== current[key]))
      pet.setBounds(placement.bounds);
    pet.webContents.send('pet:placement', { ...placement.avatar, dialogueWidth: settings.dialogueWidth });
  }
  return placement;
}
const persist = () => writeSettings(settingsFile, settings);
function isLocal(event, target) {
  try {
    return (
      event.sender === target?.webContents &&
      new URL(event.senderFrame.url).origin === bridge.origin
    );
  } catch {
    return false;
  }
}
function trusted(event) {
  return isLocal(event, pet) || isLocal(event, preferences);
}
function publicSettings() {
  const { serverUrl, alwaysOnTop, launchAtLogin, autoListen, scale, dialogueWidth } = settings;
  return {
    serverUrl,
    alwaysOnTop,
    launchAtLogin: linux && app.isPackaged ? linuxLoginEnabled() : launchAtLogin,
    canSetLaunchAtLogin: app.isPackaged && (linux || (windows && !process.env.PORTABLE_EXECUTABLE_FILE)),
    linux,
    autoListen,
    scale,
    dialogueWidth,
    microphoneGranted: microphoneAllowed,
    placement: placement?.avatar,
  };
}
function showPet() {
  if (!pet || pet.isDestroyed()) return;
  placePet();
  if (linux) pet.showInactive();
  else pet.show();
}
function applyPetStacking() {
  // 麒麟 X11 的不可聚焦窗口可能始终浮在其他窗口上；关闭置顶时恢复聚焦。
  if (linux) pet.setFocusable(!settings.alwaysOnTop);
  pet.setAlwaysOnTop(settings.alwaysOnTop, windows ? 'screen-saver' : 'floating');
}
function voiceCommand(command) {
  pet?.webContents.send('pet:voice-command', command);
}
const interactionStatuses = new Map([
  ['disabled', '当前语音服务未启用切屏规则'],
  ['no-match', '没有匹配当前展位的指令'],
  ['negated', '识别到否定指令，未发送'],
  ['ambiguous', '匹配多个指令，未发送'],
  ['sending', '正在发送'],
  ['sent', 'UDP 已发出，等待大屏端确认'],
  ['failed', '发送失败'],
]);
function showLastInteraction() {
  let detail = '还没有已提交的语音问题。';
  if (lastInteraction) {
    const { text, screenIp, status, matches, error, at } = lastInteraction;
    detail = [
      '时间  ' + new Date(at).toLocaleString('zh-CN'),
      '识别文字  ' + text,
      '当前展位 IP  ' + (screenIp || '未识别'),
      '匹配指令  ' + (matches.join('、') || '无'),
      'UDP 状态  ' + (interactionStatuses.get(status) || '暂无服务端反馈'),
      error ? '发送错误  ' + error : '',
    ].filter(Boolean).join('\n\n');
  }
  void dialog.showMessageBox({
    type: 'info',
    title: '查看最近一次交互',
    message: '最近一次语音交互',
    detail,
    buttons: ['关闭'],
  });
}
function finishPlaybackDiagnostic(report) {
  if (!playbackDiagnostic) return;
  clearTimeout(playbackDiagnostic.timeout);
  playbackDiagnostic = undefined;
  updateTray();
  void dialog.showMessageBox({
    title: '播放诊断',
    message: report ? '播放诊断已完成' : '播放诊断中断',
    detail: report
      ? '复制报告后可以发给技术人员。报告只含性能数据。'
      : '本次未收到采样结果，请在语音连接后重新开始。',
    buttons: report ? ['复制诊断报告', '关闭'] : ['关闭'],
    cancelId: report ? 1 : 0,
  }).then(({ response }) => {
    if (report && response === 0)
      clipboard.writeText(`客户端 ${app.getVersion()} · Electron ${process.versions.electron}\n${report}`);
  });
}
function togglePlaybackDiagnostic() {
  if (!pet || pet.isDestroyed()) return;
  if (playbackDiagnostic) {
    pet.webContents.send('pet:playback-diagnostic', 'stop', playbackDiagnostic.id);
    return;
  }
  const id = ++diagnosticId;
  playbackDiagnostic = {
    id,
    timeout: setTimeout(() => finishPlaybackDiagnostic(), 35000),
  };
  pet.webContents.send('pet:playback-diagnostic', 'start', id);
  updateTray();
}
function menu() {
  return Menu.buildFromTemplate([
    { label: '显示数字人', click: showPet },
    { label: '隐藏数字人', click: () => pet?.hide() },
    { type: 'separator' },
    {
      label: voice ? '关闭麦克风' : '开启麦克风',
      click: () => {
        showPet();
        voiceCommand(voice ? 'disable' : 'enable');
      },
    },
    { label: '停止当前回答', click: () => pet?.webContents.send('pet:voice-command', 'stop') },
    {
      label: '始终置顶',
      type: 'checkbox',
      checked: settings.alwaysOnTop,
      click: (item) => {
        settings.alwaysOnTop = item.checked;
        applyPetStacking();
        persist();
        updateTray();
      },
    },
    { label: '服务设置…', click: openPreferences },
    { label: '查看最近一次交互', click: showLastInteraction },
    ...(windows || linux ? [{ label: '查看收音与音量服务', click: showAudioService }] : []),
    ...(linux ? [{
      label: playbackDiagnostic ? '结束播放诊断并查看' : '开始播放诊断（25 秒）',
      enabled: voice || !!playbackDiagnostic,
      click: togglePlaybackDiagnostic,
    }] : []),
    {
      label: '重新连接',
      click: () => {
        voice = false;
        updateTray();
        pet?.reload();
      },
    },
    { label: '打开文字问答', click: () => shell.openExternal(`${settings.serverUrl}/ai-qa/`) },
    { type: 'separator' },
    { label: '退出陕投数字人', click: () => app.quit() },
  ]);
}
function updateTray() {
  if (!tray) return;
  tray.setToolTip(playbackDiagnostic
    ? '陕投数字人 · 正在采集播放诊断'
    : voice ? '陕投数字人 · 麦克风已开启' : '陕投数字人 · 麦克风未开启');
  tray.setContextMenu(menu());
}
function showAudioService() {
  const state = audioService?.status ?? { mode: 'unsupported' };
  const labels = { starting: '正在启动', running: '内置服务正在运行', existing: '正在复用已有音频服务',
    retrying: '服务异常，正在自动重试', conflict: '端口冲突或旧服务不兼容', stopped: '已停止', unsupported: '当前系统不启用音频控制服务' };
  void dialog.showMessageBox({ type: ['conflict', 'retrying'].includes(state.mode) ? 'warning' : 'info',
    title: '收音与音量服务', message: labels[state.mode],
    detail: [
      '数字人启动时自动在后台运行，无需另开安装脚本。',
      'TCP / UDP 端口：8765',
      state.info ? '版本：' + state.info.version : '',
      state.info ? '展位 IP：' + (state.info.stationIPs.join('、') || '当前 IP 未匹配已分配展位') : '',
      state.info ? '音频点位：' + (state.info.points.join('、') || '未分配；HTTP 接口可用') : '',
      state.error || '',
    ].filter(Boolean).join('\n\n'), buttons: ['关闭'] });
}
function secureWindow(win) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== bridge.origin) event.preventDefault();
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
}
function webPreferences() {
  return {
    preload: path.join(__dirname, 'preload.cjs'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    backgroundThrottling: false,
    autoplayPolicy: 'no-user-gesture-required',
    partition: 'persist:shantou-pet',
  };
}
function openPreferences() {
  if (preferences && !preferences.isDestroyed()) {
    preferences.show();
    preferences.focus();
    return;
  }
  preferences = new BrowserWindow({
    width: 540,
    height: 610,
    resizable: false,
    title: '陕投数字人 · 设置',
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#f7f9fc',
    webPreferences: webPreferences(),
  });
  secureWindow(preferences);
  preferences.once('ready-to-show', () => {
    preferences.show();
    preferences.focus();
  });
  preferences.on('closed', () => {
    preferences = undefined;
  });
  void preferences.loadURL(`${bridge.origin}/desktop/settings.html`);
}

if (single)
  app
    .whenReady()
    .then(async () => {
      app.setAppUserModelId('cn.mnc.shantou.pet');
      settingsFile = path.join(app.getPath('userData'), 'settings.json');
      settings = readSettings(settingsFile);
      if (windows || linux) {
        audioService = new AudioService({
          audioDir: app.isPackaged ? path.join(process.resourcesPath, 'audio') : path.join(__dirname, '../audio'),
          ...(windows && !app.isPackaged ? { python: path.join(__dirname, 'assets/audio-python/python.exe') } : {}),
        });
        audioService.start();
      }
      microphoneAllowed = settings.microphoneGranted;
      bridge = await startLocalServer(() => settings);
      const initial = placePet();
      pet = new BrowserWindow({
        ...initial.bounds,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        resizable: false,
        skipTaskbar: true,
        maximizable: false,
        fullscreenable: false,
        alwaysOnTop: settings.alwaysOnTop,
        // 仅置顶时沿用麒麟的不可聚焦窗口，关闭置顶后交还窗口管理器。
        focusable: !linux || !settings.alwaysOnTop,
        show: false,
        title: '陕投数字人',
        webPreferences: webPreferences(),
      });
      secureWindow(pet);
      applyPetStacking();
      pet.on('show', () => {
        if ((linux || windows) && settings.alwaysOnTop) pet.moveTop();
      });
      if (!linux) pet.setIgnoreMouseEvents(true, { forward: true });
      pet.once('ready-to-show', () => pet.showInactive());
      pet.on('move', () => {
        clearTimeout(saveTimer);
        if (drag) return;
        saveTimer = setTimeout(() => {
          if (!pet.isDestroyed()) {
            const [x, y] = pet.getPosition();
            settings.position = { x, y };
            persist();
          }
        }, 250);
      });
      pet.on('close', (event) => {
        if (!quitting) {
          event.preventDefault();
          pet.hide();
        }
      });
      screen.on('display-removed', () => showPet());
      screen.on('display-metrics-changed', () => { if (!drag) showPet(); });
      const ses = session.fromPartition('persist:shantou-pet');
      ses.setPermissionCheckHandler(
        (contents, permission, _origin, details) =>
          contents === pet.webContents &&
          permission === 'media' &&
          microphoneAllowed &&
          details.mediaType === 'audio',
      );
      ses.setPermissionRequestHandler((contents, permission, callback, details) => {
        if (
          contents !== pet.webContents ||
          permission !== 'media' ||
          !details.mediaTypes?.length ||
          details.mediaTypes.some((type) => type !== 'audio')
        ) {
          callback(false);
          return;
        }
        if (microphoneAllowed) {
          callback(true);
          return;
        }
        if (!permissionPrompt)
          permissionPrompt = dialog
            .showMessageBox(pet, {
              type: 'question',
              title: '麦克风授权',
              message: '允许陕投数字人使用麦克风吗？',
              detail: '用于监听唤醒词并向你配置的语音服务器发送语音。可在设置或托盘中关闭。',
              buttons: ['允许', '暂不允许'],
              defaultId: 1,
              cancelId: 1,
              checkboxLabel: '记住本次授权',
              checkboxChecked: true,
            })
            .then((result) => {
              microphoneAllowed = result.response === 0;
              if (microphoneAllowed && result.checkboxChecked) {
                settings.microphoneGranted = true;
                persist();
              }
              return microphoneAllowed;
            })
            .finally(() => {
              permissionPrompt = undefined;
            });
        void permissionPrompt.then(callback).catch(() => callback(false));
      });
      ipcMain.handle('pet:get-settings', (event) => {
        if (!trusted(event)) throw new Error('无效来源');
        return publicSettings();
      });
      ipcMain.handle('pet:save-settings', (event, value) => {
        if (!isLocal(event, preferences)) return { ok: false, error: '无效来源' };
        try {
          const next = editSettings(value),
            previous = settings;
          if (next.launchAtLogin && process.env.PORTABLE_EXECUTABLE_FILE)
            return { ok: false, error: '便携版不支持开机启动，请使用安装版。' };
          if (linux && app.isPackaged && next.launchAtLogin !== linuxLoginEnabled())
            setLinuxLogin(next.launchAtLogin);
          if (windows && app.isPackaged)
            app.setLoginItemSettings({ openAtLogin: next.launchAtLogin });
          settings = { ...settings, ...next };
          persist();
          applyPetStacking();
          showPet();
          if (
            previous.serverUrl !== settings.serverUrl ||
            previous.scale !== settings.scale ||
            previous.autoListen !== settings.autoListen
          ) {
            voice = false;
            pet.reload();
          }
          updateTray();
          return { ok: true, settings: publicSettings() };
        } catch (error) {
          return { ok: false, error: error.message || '保存失败' };
        }
      });
      ipcMain.handle('pet:revoke-microphone', (event) => {
        if (!isLocal(event, preferences)) return false;
        voiceCommand('disable');
        microphoneAllowed = false;
        settings.microphoneGranted = false;
        persist();
        return true;
      });
      ipcMain.on('pet:open-settings', (event) => {
        if (isLocal(event, pet)) openPreferences();
      });
      ipcMain.on('pet:interaction', (event, value) => {
        if (!isLocal(event, pet) || typeof value?.text !== 'string' || !value.text.trim()) return;
        const matches = Array.isArray(value.matches)
          ? value.matches.slice(0, 8).filter((match) =>
              typeof match?.title === 'string' &&
              (typeof match.point === 'string' || typeof match.point === 'number') &&
              typeof match.host === 'string' && Number.isInteger(match.port),
            ).map(({ title, point, host, port }) =>
              `${title.slice(0, 80)} · ${String(point).slice(0, 128)} → ${host.slice(0, 64)}:${port}`,
            )
          : [];
        lastInteraction = {
          text: value.text.trim().slice(0, 1000),
          screenIp: typeof value.screenIp === 'string' ? value.screenIp.slice(0, 64) : '',
          status: interactionStatuses.has(value.status) ? value.status : '',
          error: typeof value.error === 'string' ? value.error.slice(0, 200) : '',
          matches,
          at: lastInteraction?.id && lastInteraction.id === value.id ? lastInteraction.at : Date.now(),
          id: typeof value.id === 'string' ? value.id.slice(0, 64) : undefined,
        };
      });
      ipcMain.on('pet:menu', (event) => {
        if (isLocal(event, pet)) menu().popup({ window: pet });
      });
      ipcMain.on('pet:playback-diagnostic-result', (event, id, report) => {
        if (!linux || !isLocal(event, pet) || !playbackDiagnostic || id !== playbackDiagnostic.id) return;
        finishPlaybackDiagnostic(typeof report === 'string' && report.length <= 16000 ? report : undefined);
      });
      ipcMain.on('pet:voice-changed', (event, enabled) => {
        if (isLocal(event, pet)) {
          voice = enabled === true;
          updateTray();
        }
      });
      ipcMain.on('pet:passthrough', (event, value) => {
        if (!linux && isLocal(event, pet) && !drag)
          pet.setIgnoreMouseEvents(value === true, { forward: true });
      });
      ipcMain.on('pet:window-shape', (event, rects) => {
        if (!linux || !isLocal(event, pet) || !Array.isArray(rects) || rects.length > 8) return;
        const { width, height } = pet.getContentBounds();
        const shape = rects.filter((rect) =>
          rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) &&
          rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0 &&
          rect.x + rect.width <= width && rect.y + rect.height <= height
        );
        if (shape.length) pet.setShape(shape);
      });
      ipcMain.on('pet:begin-drag', (event) => {
        if (!isLocal(event, pet)) return;
        drag = { pointer: screen.getCursorScreenPoint(), avatar: { ...placement.position } };
        pet.setIgnoreMouseEvents(false);
      });
      ipcMain.on('pet:move', (event) => {
        if (!isLocal(event, pet) || !drag) return;
        const pointer = screen.getCursorScreenPoint();
        placePet(dragAvatar(drag, pointer), screen.getDisplayNearestPoint(pointer));
      });
      ipcMain.on('pet:end-drag', (event) => {
        if (isLocal(event, pet)) {
          if (drag) {
            const pointer = screen.getCursorScreenPoint();
            placePet(dragAvatar(drag, pointer), screen.getDisplayNearestPoint(pointer));
          }
          drag = undefined;
          const [x, y] = pet.getPosition();
          settings.position = { x, y };
          persist();
        }
      });
      const image = nativeImage
        .createFromPath(path.join(__dirname, 'assets/tray.png'))
        .resize({ width: 22, height: 22 });
      tray = new Tray(image);
      updateTray();
      tray.on('double-click', showPet);
      tray.on('click', showPet);
      await pet.loadURL(`${bridge.origin}/pet/index.html`);
      app.on('second-instance', showPet);
      app.on('activate', showPet);
    })
    .catch((error) => {
      dialog.showErrorBox('陕投数字人启动失败', error.message);
      app.quit();
    });

app.on('window-all-closed', () => {});
app.on('before-quit', () => {
  quitting = true;
  audioService?.stop();
  clearTimeout(saveTimer);
  clearTimeout(playbackDiagnostic?.timeout);
  if (pet && !pet.isDestroyed() && settingsFile) {
    const [x, y] = pet.getPosition();
    settings.position = { x, y };
    persist();
  }
  bridge?.server.closeAllConnections();
  bridge?.server.close();
  tray?.destroy();
});
