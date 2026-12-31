// 独立 Edge 测试管道沿用 check-web-layout 的协议。仅对可信插件执行。
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const live = process.argv.includes('--chat') ? await import('./wallpaper-chat.mjs') : null;
const profile = mkdtempSync(join(tmpdir(), 'voidsh-layout-'));
const browser = spawn(process.env.VSH_BROWSER_EXE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
  '--headless=new', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
  `--user-data-dir=${profile}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
let sessionId, serial = 0, buffer = '';
const pending = new Map();
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++serial;
    pending.set(id, { resolve, reject });
    browser.stdio[3].write(JSON.stringify({ id, sessionId, method, params }) + '\0');
  });
}
browser.stdio[4].setEncoding('utf8').on('data', chunk => {
  const messages = (buffer + chunk).split('\0');
  buffer = messages.pop();
  for (const message of messages) {
    const { id, result, error, method, params } = JSON.parse(message);
    if(method==='Fetch.requestPaused') live.answer(params).catch(e=>{console.error(e);browser.kill()});
    if (!pending.has(id)) continue;
    const task = pending.get(id);
    pending.delete(id);
    if (error) task.reject(new Error(error.message)); else task.resolve(result);
  }
});
browser.once('exit', () => { for (const task of pending.values()) task.reject(new Error('浏览器已退出')); });
async function read(expression) {
  const response = await call('Runtime.evaluate', { expression, returnByValue: true });
  assert(!response.exceptionDetails, response.exceptionDetails?.exception?.description);
  return response.result.value;
}
async function until(expression) {
  const limit = Date.now() + 8000;
  while (!await read(expression)) {
    assert(Date.now() < limit, `超时：${expression}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const text = path => readFileSync(path, 'utf8');
const name = 'dsh-plugin-wallpaper-engine';
const base = join(process.argv[2], name);
const react = '.tmp/we-ui/node_modules';
function mount() {
  const modules = {}, cleanup = [];
  window.errors = []; window.blocks={};
  document.addEventListener('securitypolicyviolation',e=>{blocks[e.effectiveDirective]=(blocks[e.effectiveDirective]||0)+1});
  onerror = (msg,src,line,col,e) => errors.push(e?.stack || msg);
  onunhandledrejection = e => errors.push(String(e.reason));
  const load = id => { if (!modules[id]) throw Error(id); return modules[id]; };
  window.__ModuleLoader__ = { load({id,factory}) { modules[id] = factory(load); } };
  window.define = (id,fn) => {const exports = modules[id] = {}; fn(exports,load);};
  window.start = () => {
    const p = load('dsh-plugin-wallpaper-engine');
    const panel = document.createElement('dialog');
    panel.style.cssText='width:85vw;height:85vh;overflow:auto;background:#fff;color:#222';
    const button = document.createElement('button');
    button.style.cssText='margin:4px 10px;flex:none';
    const ctx = {
      get:()=>undefined, on:()=>()=>{},
      effect(fn){const off=fn();if(typeof off==='function')cleanup.push(off);return off;},
      slots:{inject(key,fn){if(key==='settings.section')ctx.effect(fn);},
        register(meta,render){
          button.textContent=meta.label();button.id='probeSettings';document.querySelector('.sidebar-head').after(button);document.body.append(panel);
          let root;
          button.onclick=()=>{panel.showModal();root=load('react-dom/client').createRoot(panel);root.render(render());};
          return ()=>{root?.unmount();panel.remove();button.remove();};
        }}
    };
    window.active=[];
    for(const [id,plugin] of Object.entries(modules)) if(id.startsWith('dsh-plugin-wallpaper-engine')) {
      ctx.effect(()=>plugin.apply(ctx));active.push(id);
    }
    window.detach=()=>{for(const off of cleanup.reverse())off();};
  };
}
const timer = setTimeout(()=>browser.kill(),30000);
const server=createServer();
try {
  assert.equal(JSON.parse(text(join(base,'package.json'))).version,'1.5.2');
  const libs=['scheduler','react','react-dom','react-dom/client'].map(id=>{
    const file=join(react,id.split('/')[0],'cjs',id.replace('/','-')+'.production.js');
    return `define('${id}',function(exports,require){\n${text(file)}\n});`;
  }).join('\n');
  const html=text('apps/web/public/index.html').replace(/<script[^>]*>[\s\S]*?<\/script>/g,'');
  const pic='/wallpaper-engine/media/test';
  const inventory={total:1,portableCount:1,playlists:[],wallpapers:[{id:'test',title:'VoidSH Test',type:'image',media:pic,preview:pic,playable:true,contentrating:'Everyone'}]};
  const assets=new Map([
    ['/', ['text/html',html]],['/styles.css',['text/css',text('apps/web/public/styles.css')]],
    [pic,['image/svg+xml','<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="900"><rect width="100%" height="100%" fill="#214488"/><circle cx="800" cy="430" r="310" fill="#ffaa55"/></svg>']],
    ['/wallpaper-engine/settings',['application/json',JSON.stringify({settings:{id:'test',themeMode:'glass',wallpaperBlur:0,wallpaperOpacity:0},betterSidebar:false})]],
    ['/wallpaper-engine/inventory',['application/json',JSON.stringify(inventory)]],
  ]);
  server.on('request',(req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname;
    const entry=req.method==='GET' && assets.get(path);
    res.writeHead(entry?200:404,{'Content-Type':(entry?.[0]||'application/json')+';charset=utf-8','Content-Security-Policy':"default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src data:"});
    res.end(entry?.[1]??'{}');
  });
  if(!live) await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  const {targetId}=await call('Target.createTarget',{url:'about:blank'});
  ({sessionId}=await call('Target.attachToTarget',{targetId,flatten:true}));
  await call('Emulation.setDeviceMetricsOverride',{width:1280,height:800,mobile:false,deviceScaleFactor:1});
  await call('Page.navigate',{url:live?await live.launch(call,assets):`http://127.0.0.1:${server.address().port}/`});
  await until('document.querySelector("#app") && document.readyState==="complete"');
  if(live) await until('document.querySelector("#connSelect")?.value==="local-mock" && document.querySelector("#conn").textContent.startsWith("mock/stream · 127.0.0.1:")');
  async function shot(label){
    if(live)label='chat-'+label;
    const {data}=await call('Page.captureScreenshot',{format:'png'});
    writeFileSync(`.tmp/we-ui/${label}.png`,Buffer.from(data,'base64'));return data;
  }
  const before=await shot('before');
  await read(`(${mount})();\n${libs}\n${text(join(base,'lib/client.js'))}\nstart();void 0`);
  await until('document.querySelector("#probeSettings")!==null');
  await read('document.querySelector("#probeSettings").click()');
  await until('document.querySelector("dialog[open] .we-picker__card-badge")?.innerText==="1"');
  await until('document.querySelector("#dsh-wallpaper-engine-layer img")?.naturalWidth===1400');
  assert(await read('document.querySelector("dialog").innerText.includes("主题与配色")'));
  if(live){
    await shot('strict');
    console.log('原策略',await read('[blocks,document.documentElement.scrollWidth,Array.from(document.querySelectorAll("style"),s=>[s.id,s.textContent.length])]'));
    await live.styles(assets,read,until);
  }
  await shot('settings');
  await read('document.querySelector("dialog").close()');
  const wall=await shot('wall');
  await read('document.querySelector("#dsh-wallpaper-engine-layer").hidden=true');
  await read('document.querySelector("#dsh-wallpaper-engine-layer").style.display="none"');
  assert(wall!==await shot('hidden'),'隐藏图片后屏幕没有变化');
  await read('document.querySelector("#dsh-wallpaper-engine-layer").hidden=false;document.querySelector("#dsh-wallpaper-engine-layer").style.removeProperty("display")');
  await until('document.querySelector("#dsh-wallpaper-engine-layer img").offsetWidth>0');
  if(live){
    await live.chat(1,call,read,until);
    assert(await read(`document.documentElement.scrollWidth===innerWidth && document.querySelector('#dsh-wallpaper-engine-layer img').getBoundingClientRect().height>=innerHeight`),'背景未覆盖视口或横向溢出');
    await shot('running');
  }
  await read('detach()');
  assert(await read('!document.querySelector("#dsh-wallpaper-engine-layer,#dsh-wallpaper-engine-scrim,#probeSettings,dialog[open]")'));
  assert.deepEqual(await read('errors'),[]);
  if(live){await live.chat(2,call,read,until);await shot('after');assert.deepEqual(await read('errors'),[])}
  else assert.equal(before===await shot('after'),true,'卸载后画面未恢复');
  console.log(live?'七个客户端、样式对照、挂载时聊天与卸载后续聊通过':'设置面板、静态壁纸、隐藏对照与卸载画面恢复通过');
} finally {
  live?.stop();
  clearTimeout(timer);server.close();server.closeAllConnections();browser.kill();
}
