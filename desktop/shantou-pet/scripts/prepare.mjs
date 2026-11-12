import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.resolve(root, '../../devtools/shantou/ai-avatar');
const target = path.join(root, 'app/assets/avatar');
await mkdir(target, { recursive: true });
for (const name of [
  'index.html',
  'avatar.js',
  'avatar.css',
  'robot-rig.js',
  'robot-rig.svg',
  'ai-avatar.svg',
  'base.svg',
])
  await cp(path.join(source, name), path.join(target, name));
await cp(path.join(root, 'build/avatar.png'), path.join(root, 'app/assets/tray.png'));
console.log('已同步当前数字人页面、分层动画与底座；SDK、模型和服务端配置不进入桌面包。');
