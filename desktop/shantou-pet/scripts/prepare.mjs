import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.resolve(root, '../../devtools/shantou/ai-avatar');
const target = path.join(root, 'app/assets/avatar');
await mkdir(target, { recursive: true });
for (const name of ['index.html', 'avatar.js', 'ai-avatar.svg', 'base.svg'])
  await cp(path.join(source, name), path.join(target, name));
await cp(path.join(root, 'build/avatar.png'), path.join(root, 'app/assets/tray.png'));
console.log('已同步当前 ai-avatar 页面和原图片；SDK、模型和服务端配置不进入桌面包。');
