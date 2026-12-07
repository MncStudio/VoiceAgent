const $ = (id) => document.getElementById(id);
const api = window.petDesktop;
const current = await api.getSettings();
$('server').value = current.serverUrl;
$('scale').value = current.scale;
$('dialogue-width').value = current.dialogueWidth;
$('top').checked = current.alwaysOnTop;
$('login').closest('.row').hidden = !current.canSetLaunchAtLogin;
$('login').checked = current.canSetLaunchAtLogin && current.launchAtLogin;
$('listen').checked = current.autoListen;
$('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('save').disabled = true;
  try {
    const result = await api.saveSettings({
      serverUrl: $('server').value,
      scale: Number($('scale').value),
      dialogueWidth: $('dialogue-width').valueAsNumber,
      alwaysOnTop: $('top').checked,
      launchAtLogin: $('login').checked,
      autoListen: $('listen').checked,
    });
    $('result').textContent = result.ok ? '设置已保存。' : result.error;
  } catch {
    $('result').textContent = '保存失败，请重新打开设置重试。';
  } finally {
    $('save').disabled = false;
  }
});
$('revoke').addEventListener('click', async () => {
  await api.revokeMicrophone();
  $('result').textContent = '已关闭麦克风，下次开启时会再次请求授权。';
});
