import assert from 'node:assert/strict';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require=createRequire(import.meta.url);
const petRoot=fileURLToPath(new URL('../',import.meta.url));
const data=await mkdtemp(join(tmpdir(),'pet-dismiss-'));
await writeFile(join(data,'settings.json'),JSON.stringify({alwaysOnTop:false}));
let app;
try {
  app=await electron.launch({executablePath:require('electron'),args:[petRoot,'--no-sandbox'],env:{...(({ELECTRON_RUN_AS_NODE,...r})=>r)(process.env),SHANTOU_PET_DATA_DIR:data},timeout:20000});
  const page=await app.firstWindow();await page.waitForURL('**/pet/index.html');await page.locator('#robot > svg').waitFor();
  await page.locator('.chat-dialogue').waitFor({state:'attached'});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.clock.install();await page.clock.pauseAt(new Date());
  const panel=page.locator('.chat-dialogue');
  const send=event=>page.evaluate(detail=>dispatchEvent(new CustomEvent('avatar-dialogue',{detail})),event);
  const tick=ms=>page.clock.fastForward(ms);
  let serial=0;
  async function start(){
    const id=`answer-${++serial}`;
    await send({type:'state',state:'LISTENING'});
    await send({type:'transcript',text:'介绍一下陕投集团。',final:true});
    await send({type:'state',state:'THINKING'});
    await tick(50);
    return id;
  }
  async function finish(id,text='陕投集团坚持高质量发展。',chart){
    await send({type:'delta',turnId:id,text});
    await send({type:'state',state:'SPEAKING'});
    await send({type:'done',turnId:id,text,...(chart?{chart}:{})});
    await send({type:'state',state:'IDLE',followupUntil:await page.evaluate(()=>Date.now()+10000)});
    await tick(20);
  }
  // 鼠标悬停不再永久暂停普通回答的自动收起。
  await page.evaluate(() => {
    window.contextClears = 0;
    addEventListener('avatar-clear-context', () => window.contextClears++);
  });
  let id=await start();await panel.hover();await finish(id, '这是上一轮的回答。');
  await send({type:'captions',enabled:false});await send({type:'captions',enabled:true});
  assert.match(await panel.textContent(),/这是上一轮的回答/);
  assert.equal(await page.evaluate(()=>window.contextClears),0);
  await tick(14900);assert.equal(await panel.isVisible(),true);
  await tick(100);assert.equal(await panel.isVisible(),false,'stationary hover must not block 15s dismissal');
  assert.equal(await panel.locator('.chat-message').count(),0);
  assert.equal(await page.evaluate(()=>window.contextClears),1);
  // 迟到工具结果、逐句字幕、重复 done、字幕开关都不能唤回过期弹窗。
  await send({type:'tool',turnId:id,toolId:'late',name:'查询资料',status:'completed',elapsedMs:2500});
  await send({type:'utterance',turnId:id,text:'旧字幕',offset:0});
  await send({type:'done',turnId:id,text:'旧结论'});
  await send({type:'captions',enabled:false});await send({type:'captions',enabled:true});
  assert.equal(await panel.isVisible(),false);
  // 已结束的状态更新不能取消计时；旧图表也不能让新普通回答变成30秒。
  id=await start();
  assert.doesNotMatch(await panel.textContent(),/这是上一轮的回答/);
  await send({type:'tool',turnId:id,toolId:'read',name:'查询资料',status:'running',elapsedMs:0});
  await finish(id);
  await tick(9000);
  await send({type:'tool',turnId:id,toolId:'read',name:'查询资料',status:'completed',elapsedMs:1200});
  await send({type:'state',state:'IDLE',followupUntil:0});
  await tick(6000);assert.equal(await panel.isVisible(),false,'late tool/idle updates must preserve original deadline');
  const table='| 项目 | 数值 |\n| --- | ---: |\n| 测试 | 10 |';
  id=await start();await finish(id,table);
  await tick(29900);assert.equal(await panel.isVisible(),true);
  await tick(100);assert.equal(await panel.isVisible(),false,'table closes after30s');
  id=await start();await finish(id);
  await tick(15000);assert.equal(await panel.isVisible(),false,'historical table must not extend a new plain answer');
  // 实际滚轮阅读可以延长；不活动后仍然自动收起。
  id=await start();await finish(id,'长回答。\n'.repeat(24));
  await tick(10000);await panel.hover();
  await page.evaluate(()=>{window.wheelSeen=0;document.querySelector('.chat-dialogue').addEventListener('wheel',()=>{window.wheelSeen=Date.now();},{once:true});});
  await page.mouse.wheel(0,-200);
  for(let i=0;i<20&&!await page.evaluate(()=>window.wheelSeen);i++){await tick(100);await page.waitForTimeout(20);}
  const wheel=await page.evaluate(()=>({at:window.wheelSeen,now:Date.now()}));assert.ok(wheel.at,'native wheel event must arrive');
  await tick(Math.max(0,wheel.at+14900-wheel.now));assert.equal(await panel.isVisible(),true,'trusted reading extends idle display');
  await tick(100);assert.equal(await panel.isVisible(),false);
  // 续问窗口里有人声后没有形成问题，回待机也应收起，不依赖assistantRow。
  id=await start();await finish(id);await tick(3000);
  await send({type:'state',state:'LISTENING'});await tick(25000);
  assert.equal(await panel.isVisible(),true,'active listening remains visible');
  await send({type:'state',state:'IDLE',followupUntil:0});await tick(15000);
  assert.equal(await panel.isVisible(),false,'empty follow-up must rearm dismissal');
  // 新提问取消旧计时，工具执行/思考/播报中不会误关。
  id=await start();await finish(id);await tick(10000);
  const next=await start();await tick(60000);assert.equal(await panel.isVisible(),true,'thinking stays visible');
  await send({type:'tool',turnId:next,toolId:'busy',name:'查询资料',status:'running',elapsedMs:0});
  await tick(60000);assert.equal(await panel.isVisible(),true,'tool execution stays visible');
  await send({type:'delta',turnId:next,text:'回答仍在播放。'});await send({type:'state',state:'SPEAKING'});
  await tick(60000);assert.equal(await panel.isVisible(),true,'playback stays visible before done');
  await send({type:'interrupted',turnId:next});await send({type:'state',state:'IDLE'});
  await tick(15000);assert.equal(await panel.isVisible(),false,'interrupted answer still closes');
  await start();await send({type:'error',message:'本次回答失败，请重新提问。'});await send({type:'state',state:'IDLE'});
  await tick(15000);assert.equal(await panel.isVisible(),false,'errors must close automatically');
  // 关闭字幕时也继续计时，重新打开不能复活旧内容。
  id=await start();await finish(id);await send({type:'captions',enabled:false});await tick(20000);
  await send({type:'captions',enabled:true});assert.equal(await panel.isVisible(),false);
  await page.evaluate(()=>dispatchEvent(new CustomEvent('avatar-voice',{detail:false})));
  await send({type:'state',state:'LISTENING'});
  await send({type:'transcript',text:'识别中的临时文字',final:false});
  assert.equal(await panel.isVisible(),true);
  await send({type:'transcript',text:'',final:false});
  assert.equal(await panel.isVisible(),false,'removing the only partial transcript also hides the empty frame');
  console.log('PASS 15s/30s expiry, stationary hover, reading extension, empty follow-up, late events, duplicate completion, historical rich replies, interruptions/errors, caption toggles and active turn protection');
} finally {await app?.close();await rm(data,{recursive:true,force:true});}
