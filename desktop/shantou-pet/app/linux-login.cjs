const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const executable = '/usr/bin/shantou-pet';
const entry = `[Desktop Entry]
Type=Application
Name=陕投数字人
Exec=${executable}
TryExec=${executable}
Terminal=false
`;

function entryPath() {
  const config = process.env.XDG_CONFIG_HOME;
  const root = config && path.isAbsolute(config) ? config : path.join(os.homedir(), '.config');
  return path.join(root, 'autostart', 'shantou-pet.desktop');
}

function linuxLoginEnabled() {
  try {
    const source = fs.readFileSync(entryPath(), 'utf8');
    return !/^(?:Hidden\s*=\s*true|X-GNOME-Autostart-enabled\s*=\s*false)\s*$/im.test(source);
  } catch {
    return false;
  }
}

function setLinuxLogin(enabled) {
  const file = entryPath();
  if (!enabled) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.accessSync(executable, fs.constants.X_OK);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, entry, { mode: 0o644 });
  fs.renameSync(`${file}.tmp`, file);
}

module.exports = { linuxLoginEnabled, setLinuxLogin };
