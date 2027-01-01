// 仅供 probe-wallpaper-ui --chat 使用，启动独立的本机模拟环境。
import { once } from 'node:events';
import { createMockServer } from '../tools/mock-model-server.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
let host, mock;
export let answer;
export function stop(){host?.kill();mock?.close();mock?.closeAllConnections()}
export async function launch(call,assets) {
  mock=createMockServer(); mock.listen(0,'127.0.0.1'); await once(mock,'listening');
  const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');
  const port=probe.address().port; await new Promise(ok=>probe.close(ok));
  const root=mkdtempSync(join(tmpdir(),'voidsh-we-chat-'));
  const env={...process.env,VSH_TEST_FIXTURES:'1',VSH_PORT:String(port),VSH_HOST:'127.0.0.1',VSH_MOCK_PORT:String(mock.address().port),
    VSH_WORKSPACE_ROOT:root,VSH_STORE_DIR:join(root,'store'),VSH_MOCK_SCENARIOS:'1',VSH_MODEL_KEY:'mock-only',
    VSH_CREDENTIAL_REF:'VSH_MODEL_KEY',VSH_MODEL_ID:'mock/stream',VSH_CONNECTION_ID:'local-mock',VSH_DEMO_READONLY:'0'};
  delete env.VSH_MODEL_BASE_URL;
  host=spawn(process.execPath,['scripts/build-core.mjs','--host'],{env,stdio:['ignore','pipe','inherit']});
  const url=`http://127.0.0.1:${port}/`;
  await new Promise((ok,no)=>{
    const timeout=setTimeout(()=>no(Error('宿主启动超时')),15000);
    let log='';host.stdout.on('data',chunk=>{log+=chunk;if(log.includes('[host] '+url.slice(0,-1)+' ')){clearTimeout(timeout);ok()}});
    host.once('exit',()=>{clearTimeout(timeout);no(Error('宿主已退出'))});
  });
  answer=({requestId,request})=>{
    const entry=request.method==='GET' && assets.get(new URL(request.url).pathname);
    return call('Fetch.fulfillRequest',{requestId,responseCode:entry?200:404,
      responseHeaders:[{name:'Content-Type',value:entry?.[0]||'application/json'}],body:Buffer.from(entry?.[1]??'{}').toString('base64')});
  };
  await call('Fetch.enable',{patterns:[{urlPattern:url+'wallpaper-engine/*'},{urlPattern:url+'diag*'}]});
  return url;
}
export function extras(base){
  return ['media-bridge','pet-link','fx','parallax','fonts','glass'].map(suffix=>{
    const dir=base+'-'+suffix;
    const pkg=JSON.parse(readFileSync(join(dir,'package.json'),'utf8'));
    assert.equal(pkg.version,'1.5.2');
    return readFileSync(join(dir,pkg.exports['./client']),'utf8');
  }).join('\n;');
}
export async function chat(n,call,read,until){
  await until('!document.querySelector("#input").disabled');
  await read('document.querySelector("#input").focus()');
  await call('Input.insertText',{text:'合成对话 '+n});
  await until('!document.querySelector("#send").disabled');
  const point=await read(`(()=>{const b=document.querySelector('#send'),r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return b===document.elementFromPoint(x,y)?{x,y}:null})()`);
  assert(point,'按钮被遮挡');
  for(const type of ['mousePressed','mouseReleased'])await call('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
  await until(`Array.from(document.querySelectorAll('.msg:not(.user)')).filter(e=>e.innerText.includes('一、二、三。')).length===${n}`);
  console.log('收到模拟回复',n,await read('blocks'));
}

// 仅在临时浏览器中对照：把可信插件生成的样式作为同源测试资源，不改宿主 CSP。
export async function styles(assets,read,until){
  const path='/wallpaper-engine/test.css';
  const css=await read(String.raw`Array.from(document.querySelectorAll('style'),s=>s.textContent).join('\n')`);
  assets.set(path,['text/css',css]);
  await read(`(()=>{const link=document.createElement('link');link.rel='stylesheet';link.href='${path}';link.id='probeCss';document.head.append(link);
    const stop=window.detach; window.detach=()=>{stop();link.remove()};})()`);
  await until('!!document.querySelector("#probeCss").sheet');
}
