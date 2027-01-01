import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {resolve,join} from 'node:path';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
const root=resolve(import.meta.dirname,'..');

export function consoleEnv(source, test=false){
  const env={...source};
  if(test)for(const key of Object.keys(env))if(/^VSH_/i.test(key))delete env[key];
  return env;
}

if(import.meta.main ?? (process.argv[1] && resolve(process.argv[1])===import.meta.filename)){
  process.chdir(root);
  if(process.argv[2]==='serve')await serve();
  else await menu(process.argv[2]==='test');
}

async function serve(){
  process.on('disconnect',()=>process.listenerCount('SIGTERM')?process.emit('SIGTERM'):process.exit(0));
  process.on('message',msg=>{if(msg==='stop')process.emit('SIGTERM')});
  process.argv=[process.execPath,root+'/scripts/build-core.mjs','--host'];
  await import('./build-core.mjs');
  process.send('ready');
}

async function menu(test){
  const inherited=consoleEnv(process.env,test);
  let port=Number(test?0:process.env.VSH_PORT??8787);
  if(!Number.isInteger(port)||port<0||port>65535)throw Error('VSH_PORT 端口无效');
  let base=`http://127.0.0.1:${port}/`, child;
  const ui=createInterface({input:process.stdin,output:process.stdout});
  const ask=()=>new Promise(resolve=>ui.question('请选择 > ',resolve));
  const open=()=>spawn('explorer.exe',[base],{stdio:'ignore'}).unref();
  async function status(){
    try{const r=await fetch(base,{headers:{connection:'close'},redirect:'error',signal:AbortSignal.timeout(3000)});return r.ok&&(await r.text()).includes('profileSelect');}catch{return false;}
  }
  async function stop(){
    const p=child;if(!p)return;
    const exit=once(p,'exit');const timer=setTimeout(()=>{if(child===p)p.kill()},7000);
    try{if(p.connected)p.send('stop',()=>{});await exit;}finally{clearTimeout(timer)}
  }
  let testRoot;
  async function restart(){
    console.log('大重启：停止当前宿主 → 从源码重新构建 → 启动并检查首页');
    await stop();
    await start({forceRebuild:true});
    console.log('大重启完成。请刷新原网页；如未打开，输入 3 打开界面。');
  }
  async function start({forceRebuild=false}={}){
    if(child){console.log('宿主已启动。');return;}
    const probe=createServer();probe.listen(port,'127.0.0.1');await once(probe,'listening');
    port=probe.address().port; base=`http://127.0.0.1:${port}/`;
    await new Promise(r=>probe.close(r));
    const env={...inherited,VSH_PORT:String(port)};
    if(forceRebuild)env.VSH_FORCE_REBUILD='1';
    if(test)env.VSH_WORKSPACE_ROOT=testRoot??=mkdtempSync(join(tmpdir(),'voidsh-console-'));
    console.log('启动中…');
    const p=child=spawn(process.execPath,[fileURLToPath(import.meta.url),'serve'],{env,stdio:['ignore','inherit','inherit','ipc']});
    p.once('exit',()=>{child=undefined;console.log('宿主已停止。')});
    await new Promise((resolve,reject)=>{p.once('message',resolve);p.once('error',reject);p.once('exit',()=>reject(Error('启动失败，请查看上方日志')))});
    for(let attempt=0;!await status();attempt++){
      if(child!==p||attempt>=10){await stop();throw Error('首页检查失败')}
      await new Promise(done=>setTimeout(done,150));
    }
    console.log('已就绪',base);if(!test&&!forceRebuild)open();
  }
  try{
    if(test){
      await start();
      const page=await fetch(base);
      const cookie=page.headers.get('set-cookie').split(';')[0];
      if(!(await page.text()).includes('manageModels'))throw Error('缺少模型管理入口');
      const data=await (await fetch(base+'api/bootstrap',{headers:{cookie}})).json();
      if(data.connections.length)throw Error('空设置不应有预置连接');
      const previous=child, address=base;
      await restart();
      if(!child || child===previous || base!==address || !await status())throw Error('大重启验证失败');
      await stop();if(await status())throw Error('端口未释放');
    }
    else for(;;){
      console.log('\n  VoidSH  |  '+(child?'运行中':await status()?'其他窗口已启动':'未运行')+'  |  '+base+'\n  1  启动 VoidSH       2  大重启（停止并重新构建，中断当前任务）\n  3  打开界面          4  停止本窗口启动的宿主\n  5  刷新状态          0  停止并退出\n  使用期间请保留此窗口。');
      const n=(await ask()).trim();if(n==='0')break;
      try{if(n==='1')await start();if(['2','r','restart','大重启'].includes(n.toLowerCase()))await restart();if(n==='3'){if(await status())open();else console.log('请先启动。')}if(n==='4')await stop();}
      catch(e){console.log(e.code==='EADDRINUSE'?'端口已占用，请检查其他窗口。':e.message)}
    }
  }finally{await stop();ui.close()}
}
