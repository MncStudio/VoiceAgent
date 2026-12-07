import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, mkdir, rm, writeFile, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const archive = path.join(root, 'build/python-embed/python-3.13.17-embed-amd64.zip');
const target = path.join(root, 'app/assets/audio-python');
const expected = '9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38';
const bytes = await readFile(archive).catch(() => {
  throw new Error('缺少 Windows 离线运行环境，请按 audio/README.md 放置 Python 嵌入式 ZIP。');
});
if (createHash('sha256').update(bytes).digest('hex') !== expected)
  throw new Error('Python 离线运行环境校验失败。');
let current;
try { current = await readFile(path.join(target, '.archive-sha256'), 'utf8'); } catch {}
if (current !== expected) {
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Expand-Archive -LiteralPath $env:SHANTOU_AUDIO_ARCHIVE -DestinationPath $env:SHANTOU_AUDIO_TARGET'],
      { env: { ...process.env, SHANTOU_AUDIO_ARCHIVE: archive, SHANTOU_AUDIO_TARGET: target } });
  } else execFileSync('unzip', ['-q', archive, '-d', target]);
  await writeFile(path.join(target, '.archive-sha256'), expected);
}
for (const file of ['python.exe', 'python313.dll', 'python313.zip', 'LICENSE.txt'])
  await access(path.join(target, file));
console.log('已校验 Windows 离线音频运行环境。');
