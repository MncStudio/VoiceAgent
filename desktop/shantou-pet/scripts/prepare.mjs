import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.resolve(root, '../../devtools/shantou/ai-avatar');
const target = path.join(root, 'app/assets/avatar');
await mkdir(target, { recursive: true });
for (const name of [
  'index.html',
  'avatar.js',
  'conversation-status.js',
  'avatar.css',
  'robot-rig.js',
  'robot-rig.svg',
  'ai-avatar.svg',
  'base.svg',
])
  await cp(path.join(source, name), path.join(target, name));
await cp(path.join(root, 'build/avatar.png'), path.join(root, 'app/assets/tray.png'));
const echartsSource = path.join(root, 'node_modules/echarts');
const echartsTarget = path.join(root, 'app/assets/echarts');
await mkdir(echartsTarget, { recursive: true });
await cp(path.join(echartsSource, 'dist/echarts.esm.min.js'), path.join(echartsTarget, 'echarts.js'));
for (const file of ['LICENSE', 'NOTICE'])
  await cp(path.join(echartsSource, file), path.join(echartsTarget, file));
const sdkSource = path.resolve(root, '../../dist/sdk');
const sdkTarget = path.join(root, 'app/assets/sdk');
await rm(sdkTarget, { recursive: true, force: true });
await cp(path.join(sdkSource, 'chunks'), path.join(sdkTarget, 'chunks'), { recursive: true });
await cp(path.join(sdkSource, 'chaobao-sdk.js'), path.join(sdkTarget, 'chaobao-sdk.js'));
console.log('已同步数字人页面、动画、底座及 SDK。');
await import('./prepare-audio.mjs');
