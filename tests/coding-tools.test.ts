import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

for(const tool of ['file.list','file.search'])for(const phase of ['open','first','iterate'])for(const abort of [false,true])test(`目录故障：${tool}/${phase}/取消=${abort}`,async t=>{
  const {root,call}=await setup(t),real=fs.opendir,controller=new AbortController();
  await writeFile(join(root,'src','a.ts'),'needle');
  let faults=0;
  const fault=():never=>{faults++;if(abort)controller.abort();throw Object.assign(new Error('PRIVATE_FAULT'),{code:'EIO'});};
  try{
    fs.opendir=(async()=>{
      if(phase==='open')fault();
      return {[Symbol.asyncIterator]:async function*(){if(phase==='first')fault();yield {name:'a.ts'};fault();}};
    }) as unknown as typeof real;syncBuiltinESMExports();
    const r=await call(tool,{path:'src',...(tool==='file.search'?{query:'needle'}:{})},controller.signal);
    assert.equal(faults,1);assert.doesNotMatch(r.content,/PRIVATE_FAULT/);
    if(abort){assert.equal(r.errorCode,'VSH_E_ENGINE_CANCELLED');return;}
    if(phase!=='iterate'){
      assert.match(r.content,/目录/);assert.equal(r.ok,false);assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');assert.doesNotMatch(r.content,/目录为空|无匹配/);
    }else{
      assert.ok(r.ok,r.content);assert.match(r.content,/a\.ts/);assert.match(r.content,/结果不完整/);
      assert.match(r.summary??'',/已展示 1 条，结果不完整/);assert.doesNotMatch(r.content,/超过上限|达到深度/);
    }
  }finally{fs.opendir=real;syncBuiltinESMExports();}
});

test('目录故障：条目处理异常不能降为部分成功',async t=>{
  const {root}=await setup(t),real=fs.opendir,bug=new Error('processing');let closed=0;
  await writeFile(join(root,'z.ts'),'needle');
  try{
    fs.opendir=(async()=>({[Symbol.asyncIterator]:async function*(){try{
      yield {name:'z.ts'};yield {get name():string{throw bug;}};
    }finally{closed++;}}})) as unknown as typeof real;syncBuiltinESMExports();
    await assert.rejects(scanSearch(root,'needle',{guard:async p=>p}),e=>e===bug);assert.equal(closed,1);
  }finally{fs.opendir=real;syncBuiltinESMExports();}
});

for(const mode of ['正常','编码','消失'])test(`文件覆盖：两个目录不可读并发文件${mode}`,async t=>{
  const {root,call}=await setup(t),real=fs.opendir;
  for(const d of ['bad1','bad2'])await mkdir(join(root,'src',d));
  if(mode!=='消失')await writeFile(join(root,'src','item.ts'),mode==='编码'?Buffer.from([255]):'other');
  try{
    fs.opendir=(async(p:unknown)=>{
      if(/bad[12]$/.test(String(p)))throw new Error('PRIVATE');
      return {[Symbol.asyncIterator]:async function*(){for(const name of ['bad1','bad2','item.ts'])yield {name};}};
    }) as unknown as typeof real;syncBuiltinESMExports();
    const r=await call('file.search',{path:'src',query:'needle'});
    assert.ok(r.ok);assert.match(r.content,/^已扫描范围内无匹配/);assert.match(r.content,/目录读取失败，结果不完整/);
    assert.equal(r.content.includes('部分文件未扫描，结果不完整'),mode!=='正常');
    assert.ok(r.content.includes('不可读 '+(mode==='正常'?2:3)));assert.doesNotMatch(r.content,/PRIVATE|结果上限/);
  }finally{fs.opendir=real;syncBuiltinESMExports();}
});

for(const count of [0,1,51])test(`目录故障：子树不可读后继续同级/${count}`,async t=>{
  const {root,call}=await setup(t),real=fs.opendir;
  await mkdir(join(root,'src','bad'));await writeFile(join(root,'src','z.ts'),'needle\n'.repeat(count)+'other');
  let closed=0;
  try{
    fs.opendir=(async(p:unknown)=>{
      if(String(p).endsWith('bad'))throw new Error('PRIVATE_FAULT');
      return {[Symbol.asyncIterator]:async function*(){try{yield {name:'bad'};yield {name:'z.ts'};}finally{closed++;}}};
    }) as unknown as typeof real;syncBuiltinESMExports();
    const r=await call('file.search',{path:'src',query:'needle'});
    assert.equal(closed,1);assert.ok(r.ok,r.content);assert.doesNotMatch(r.content,/PRIVATE_FAULT/);
    assert.match(r.content,/目录读取失败，结果不完整/);assert.match(r.content,/不可读 1/);
    assert.equal(r.content.includes('结果上限'),count>50);
    assert.equal(r.content.match(/^src\/z\.ts:/gm)?.length??0,Math.min(count,50));
    assert.ok(r.summary?.endsWith(`已展示 ${Math.min(count,50)} 条，结果不完整`));
    if(!count)assert.match(r.content,/^已扫描范围内无匹配/);
  }finally{fs.opendir=real;syncBuiltinESMExports();}
});

test('深度截断：多处分支受限仍扫描同级文件，隐藏项不计入深度',async t=>{
  const {root}=await setup(t),dir=join(root,'tree');await mkdir(dir);
  for(const name of ['a','b','.private']){
    await mkdir(join(dir,name));await writeFile(join(dir,name,'private.ts'),'needle');
  }
  await writeFile(join(dir,'z.ts'),'needle');
  const result=await scanSearch(dir,'needle',{guard:async p=>p,limits:{maxDepth:1}});
  assert.equal(result.truncated,true);assert.equal(result.skipped.tooDeep,2);assert.equal(result.skipped.hidden,1);
  assert.deepEqual(result.hits.map(h=>h.rel),['z.ts']);assert.equal(result.scannedFiles,1);
});

for(const hit of [false,true])test(`深层项目搜索：上限边界与缩小范围重试/${hit}`,async t=>{
  const {root,call}=await setup(t),base='project',edge=base+'/d'.repeat(7),deep=edge+'/src';
  await mkdir(join(root,edge),{recursive:true});
  await writeFile(join(root,edge,'edge.ts'),hit?'needle':'other');
  const search=(path:string)=>call('file.search',{path,query:'needle'});
  const before=await search(base);assert.ok(before.ok);assert.doesNotMatch(before.content,/结果不完整/);
  await mkdir(join(root,deep));await writeFile(join(root,deep,'live.ts'),'needle');
  const partial=await search(base);assert.ok(partial.ok);assert.match(partial.content,/超出深度 1/);
  assert.doesNotMatch(partial.content,/live\.ts/);assert.match(partial.content,/结果不完整/);
  assert.ok(partial.summary?.endsWith(`已展示 ${Number(hit)} 条，结果不完整`));
  assert.match(partial.content,/file\.list.*file\.search/);
  if(!hit)assert.match(partial.content,/^已扫描范围内无匹配/);
  else assert.ok(partial.content.includes(edge+'/edge.ts:1: needle'));
  const direct=await search(deep+'/live.ts');assert.ok(direct.ok);
  assert.equal(direct.content,deep+'/live.ts:1: needle');
  const list=await call('file.list',{path:base});assert.match(list.content,/d\//);
  const focused=await search(base+'/d');assert.ok(focused.ok);assert.ok(focused.content.includes(deep+'/live.ts:1: needle'));
  assert.equal(focused.content.includes('edge.ts'),hit);assert.doesNotMatch(focused.content,/超出深度|结果不完整/);
});

test('扫描摘要：零命中、恰满和超限时区分扫描条数与展示条数',async t=>{
  const {root,call}=await setup(t),path='scope';await mkdir(join(root,path));
  const empty=await call('file.list',{path});assert.equal(empty.summary,'列出目录 scope（0 项）');
  assert.equal(empty.content,'（目录为空，或全部条目被跳过）');
  for(const n of [0,50,51]){
    await writeFile(join(root,path,'a.ts'),'needle\n'.repeat(n)+'other');
    const r=await call('file.search',{path,query:'needle'});assert.ok(r.ok);
    assert.equal(r.summary,`搜索 scope（${Math.min(n,50)} 条匹配 / 扫描 1 个文件）`+(n>50?'；已展示 50 条，结果不完整':''));
    assert.doesNotMatch(r.content,/超过 16KB/);
    assert.equal(r.content.match(/^scope\/a.ts:/gm)?.length??0,Math.min(n,50));
  }
});

for(const tool of ['file.list','file.search'])test(`长路径截断保留扫描提示：${tool}`,async t=>{
  const {root,call}=await setup(t);
  await mkdir(join(root,'scope'));
  await writeFile(join(root,'scope','.private'),'PRIVATE');
  const stem='文'.repeat(74),line='needle'+'a'.repeat(130);
  if(tool==='file.list'){
    for(let i=0;i<80;i++)await writeFile(join(root,'scope',`${stem}${i}.ts`),line);
  }else await writeFile(join(root,'scope',`${stem}.ts`),(line+'\n').repeat(48));
  const r=await call(tool,tool==='file.list'?{path:'scope'}:{path:'scope',query:'needle'});
  assert.ok(r.ok);assert.ok(Buffer.byteLength(r.content)<=16384);assert.doesNotMatch(r.content,/PRIVATE|\.private/);
  assert.match(r.content,/输出超过 16KB，已截断/);
  assert.equal(r.content.match(/默认跳过：隐藏项 1/g)?.length,1);
  if(tool==='file.search'){
    const single=`scope/${stem}.ts`;
    await writeFile(join(root,single),(line+'\n').repeat(51));
    const capped=await call(tool,{path:single,query:'needle'});
    assert.ok(capped.ok);assert.ok(Buffer.byteLength(capped.content)<=16384);
    assert.match(capped.content,/结果不完整/);assert.match(capped.content,/输出超过 16KB，已截断/);
    const shown=capped.content.split('\n').filter(s=>s.startsWith(single+':')).length;
    assert.ok(capped.summary?.endsWith(`；已展示 ${shown} 条，结果不完整`),capped.summary);
  }
  const rows=r.content.split('\n').filter(s=>s.includes(stem));assert.ok(rows.length>30);
  for(const row of rows)assert.match(row,tool==='file.list'?/\.ts\t136 B$/:/\.ts:\d+: needlea{130}$/);
  assert.ok(rows.length<(tool==='file.list'?80:48));
  assert.ok(r.summary?.endsWith(`；已展示 ${rows.length} 条，结果不完整`),r.summary);
});

for(const tool of ['file.check','file.edit','全文','分页'])for(const phase of ['短读','关闭改写','复核失败'])test(`检查读取一致性：${tool}/${phase}`,async t=>{
  const {root,call,backupDir,changes}=await setup(t);
  const path='changing.json',file=join(root,path),initial='{"jobs":17}  ',changed='{"PRIVATE":';
  const reader=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},e=>changes.push(e));
  const reading=tool==='全文'||tool==='分页',ctx={runId:'r',callId:'read'};
  if(reading){
    await writeFile(file,'BASE');assert.ok((await reader.execute('file.read',{path},ctx)).ok);
  }
  await writeFile(file,initial);
  const real=fs.open,stat=fs.lstat;let closes=0,shortened=false;
  try{
    fs.lstat=(async(...args:unknown[])=>{
      if(phase==='复核失败'&&closes&&String(args[0])===file)throw new Error('PRIVATE');
      return Reflect.apply(stat,fs,args);
    }) as typeof stat;
    fs.open=async(...params:Parameters<typeof fs.open>)=>{
      const h=await real(...params);
      if(String(params[0])===file&&params[1]==='r'){
        const close=h.close,read=h.read;
        h.read=(async(...args:unknown[])=>{
          if(phase!=='短读')return Reflect.apply(read,h,args);
          if(shortened)return {bytesRead:0,buffer:args[0]};
          shortened=true;args[2]=initial.length-2;return Reflect.apply(read,h,args);
        }) as typeof read;
        h.close=async()=>{await close.call(h);closes++;if(phase==='关闭改写')await writeFile(file,changed);};
      }
      return h;
    };syncBuiltinESMExports();
    const r=reading?await reader.execute('file.read',tool==='分页'?{path,limit:1}:{path},ctx)
      :await call(tool,tool==='file.edit'?{path,oldText:'17',newText:'18'}:{path});
    assert.equal(closes,1);assert.equal(r.errorCode,'VSH_E_FS_VERSION_CONFLICT',r.content);
    assert.doesNotMatch(r.content,/PRIVATE|jobs/);assert.equal(changes.length,0);
    await assert.rejects(readdir(backupDir),{code:'ENOENT'});
  }finally{fs.open=real;fs.lstat=stat;syncBuiltinESMExports();}
  assert.equal(await readFile(file,'utf8'),phase==='关闭改写'?changed:initial);
  assert.equal((await call('file.check',{path})).ok,phase!=='关闭改写');
  if(reading){
    await writeFile(file,'OTHER');
    assert.equal((await reader.captureApprovalVersion('r','different',{path})).state,'readChanged','失败读取不得清除原摘要');
    await writeFile(file,'BASE');
    assert.equal((await reader.captureApprovalVersion('r','verify',{path})).state,'captured','失败读取不得刷新 BASE 摘要');
  }
});

for(const tool of ['file.check','file.edit','全文','分页'])for(const phase of ['open','stat','read','close','verify','verifyOK','readError','statError','openError','readFailThenClose','plainError'])test(`有界读取消：${tool}/${phase}`,async t=>{
  const {root,call,changes,backupDir}=await setup(t),path='cancel.json',file=join(root,path),controller=new AbortController();
  const initial='{"jobs":17}';await writeFile(file,initial);
  const open=fs.open,stat=fs.lstat;let closes=0,reads=0,stats=0,verified=0;
  try{
    fs.lstat=(async(...args:unknown[])=>{
      if(closes&&String(args[0])===file){verified++;if(phase.startsWith('verify'))controller.abort();if(phase==='verify')throw new Error('PRIVATE');}
      return Reflect.apply(stat,fs,args);
    }) as typeof stat;
    fs.open=async(...args:Parameters<typeof fs.open>)=>{
      if(phase==='openError'&&String(args[0])===file&&args[1]==='r'){controller.abort();throw new Error('PRIVATE');}
      const h=await open(...args);if(String(args[0])!==file||args[1]!=='r')return h;
      const close=h.close,read=h.read,info=h.stat;
      if(phase==='open')controller.abort();
      h.stat=(async(...a:unknown[])=>{stats++;if(phase.startsWith('stat'))controller.abort();if(phase==='statError')throw new Error('PRIVATE');return Reflect.apply(info,h,a);}) as typeof info;
      h.read=(async(...a:unknown[])=>{
        reads++;if(phase==='readFailThenClose'||phase==='plainError')throw new Error('PRIVATE');
        if(phase==='readError'){controller.abort();throw new Error('PRIVATE');}
        if(phase==='read'){controller.abort();a[2]=1;}return Reflect.apply(read,h,a);
      }) as typeof read;
      h.close=async()=>{await close.call(h);closes++;if(phase==='close'||phase==='readFailThenClose')controller.abort();};return h;
    };syncBuiltinESMExports();
    const r=await call(tool.startsWith('file.')?tool:'file.read',tool==='file.edit'?{path,oldText:'17',newText:'18'}:tool==='分页'?{path,limit:1}:{path},controller.signal);
    assert.equal(controller.signal.aborted,phase!=='plainError');
    assert.equal(r.errorCode,phase==='plainError'?'VSH_E_TOOL_FAILED':'VSH_E_ENGINE_CANCELLED',r.content);assert.doesNotMatch(JSON.stringify(r),/PRIVATE|jobs/);
    assert.equal(closes,phase==='openError'?0:1);assert.equal(stats,phase.startsWith('open')?0:1);assert.equal(verified,phase.startsWith('verify')?1:0);
    assert.equal(reads,/^(open|stat)/.test(phase)?0:phase.startsWith('read')||phase==='plainError'?1:2);
    assert.equal(changes.length,0);await assert.rejects(readdir(backupDir),{code:'ENOENT'});
  }finally{fs.open=open;fs.lstat=stat;syncBuiltinESMExports();}
  assert.equal(await readFile(file,'utf8'),initial);
});

for(const tool of ['file.write.new','file.write.overwrite','file.edit'])for(const phase of ['open','write','close','publish','closeError','writeAndCloseError','cancelBeforeWriteCloseFails',...(tool==='file.write.new'?['mkdir']:[])])test(`暂存取消：${tool}/${phase}`,async t=>{
  const {root,call,backupDir,changes}=await setup(t),controller=new AbortController();
  const path='target.ts',file=join(root,path),fresh=tool==='file.write.new',published=phase==='publish';
  if(!fresh)await writeFile(file,'before');
  const {open,mkdir,link,rename}=fs;let opens=0,writes=0,closes=0,commits=0;
  try{
    fs.mkdir=(async(...a:unknown[])=>{const out=await Reflect.apply(mkdir,fs,a);if(phase==='mkdir')controller.abort();return out;}) as typeof mkdir;
    fs.open=async(...a:Parameters<typeof open>)=>{
      const h=await open(...a);if(a[1]!=='wx')return h;
      opens++;if(phase==='open'||phase==='cancelBeforeWriteCloseFails')controller.abort();const close=h.close,write=h.writeFile;
      h.writeFile=async(...args:Parameters<typeof write>)=>{
        writes++;if(phase==='writeAndCloseError')throw Object.assign(new Error('PRIVATE'),{code:'EACCES'});
        await write.apply(h,args);if(phase==='write')controller.abort();
      };
      h.close=async()=>{
        closes++;await close.call(h);if(phase==='close')controller.abort();
        if(phase.endsWith('Error')||phase==='cancelBeforeWriteCloseFails')throw Object.assign(new Error('PRIVATE'),{code:'ENOSPC'});
      };return h;
    };
    for(const op of ['link','rename'] as const)fs[op]=async(src,dst)=>{await (op==='link'?link:rename)(src,dst);commits++;if(published)controller.abort();};
    syncBuiltinESMExports();
    const r=await call(tool,tool==='file.edit'?{path,oldText:'before',newText:'after'}:{path,content:'after'},controller.signal);
    if(phase.endsWith('Error')){
      assert.equal(r.ok,false,r.content);assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');
      assert.match(r.content,phase==='closeError'?/磁盘空间不足/:/权限不足/);assert.doesNotMatch(JSON.stringify(r),/PRIVATE|vsh-tmp|vsh-new/);
    }else{
      assert.ok(controller.signal.aborted);assert.equal(r.ok,published,r.content);if(!published)assert.equal(r.errorCode,'VSH_E_ENGINE_CANCELLED');
    }
  }finally{Object.assign(fs,{open,mkdir,link,rename});syncBuiltinESMExports();}
  assert.equal(opens,phase==='mkdir'?0:1);assert.equal(closes,opens);assert.equal(writes,['open','mkdir','cancelBeforeWriteCloseFails'].includes(phase)?0:1);
  assert.equal(commits,Number(published));assert.equal(changes.length,commits);
  assert.deepEqual((await readdir(root)).sort(),fresh&&!published?['src']:['src',path]);
  if(!fresh||published)assert.equal(await readFile(file,'utf8'),published?'after':'before');
  if(!fresh){const dir=join(backupDir,'run'),files=await readdir(dir);assert.equal(files.length,1);assert.equal(await readFile(join(dir,files[0]!), 'utf8'),'before');}
});

test('读取取消映射不得掩盖新建暂存失败',async t=>{
  const {root,call,changes}=await setup(t),controller=new AbortController(),open=fs.open;
  try{
    fs.open=async(...args:Parameters<typeof fs.open>)=>{
      if(args[1]==='wx'){controller.abort();throw Object.assign(new Error('PRIVATE'),{code:'EACCES'});}
      return open(...args);
    };syncBuiltinESMExports();
    const r=await call('file.write.new',{path:'fresh.ts',content:'test'},controller.signal);
    assert.ok(controller.signal.aborted);assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');assert.doesNotMatch(JSON.stringify(r),/PRIVATE/);
    assert.deepEqual(await readdir(root),['src']);assert.equal(changes.length,0);
  }finally{fs.open=open;syncBuiltinESMExports();}
});

for(const throws of [false,true])test(`读取复核时取消优先：${throws?'异常':'正常'}`,async t=>{
  const {root,call}=await setup(t);
  const path='verify.ts',file=join(root,path),controller=new AbortController();
  await writeFile(file,'PRIVATE');
  const open=fs.open,stat=fs.lstat;let closed=false;
  try{
    fs.open=async(...args:Parameters<typeof fs.open>)=>{
      const h=await open(...args),close=h.close;
      h.close=async()=>{await close.call(h);closed=true;};return h;
    };
    fs.lstat=(async(...args:unknown[])=>{
      if(closed&&String(args[0])===file){controller.abort();if(throws)throw new Error('PRIVATE');}
      return Reflect.apply(stat,fs,args);
    }) as typeof stat;syncBuiltinESMExports();
    const r=await call('file.read',{path},controller.signal);
    assert.ok(controller.signal.aborted);assert.equal(r.errorCode,'VSH_E_ENGINE_CANCELLED');assert.doesNotMatch(JSON.stringify(r),/PRIVATE/);
  }finally{fs.open=open;fs.lstat=stat;syncBuiltinESMExports();}
});

for(const src of ['enum Private { Off, On }','class Private { constructor(public x:number){} }','namespace Private {export const x=0}'])test(`TS 转译支持：${src}`,async t=>{
  const {root,call,changes}=await setup(t);
  for(const ext of ['ts','mts','cts']){
    const path='limited.'+ext,text='\uFEFF// PRIVATE 90:23\r\n'+src;
    await writeFile(join(root,path),text);const r=await call('file.check',{path});
    assert.equal(r.ok,true);assert.match(r.content,/语法检查通过/);
    assert.doesNotMatch(JSON.stringify(r),/PRIVATE|90:23/i);
    assert.equal(await readFile(join(root,path),'utf8'),text);
  }
  assert.equal(changes.length,0);
});

for(const ext of ['ts','mts','cts'])test(`TS 声明文件：d.${ext}`,async t=>{
  const {root,call,changes}=await setup(t);
  for(const text of ['export const PRIVATE: string;','declare const PRIVATE: string;','const PRIVATE = ;']){
    const path='types.d.'+ext;
    await writeFile(join(root,path),text);const r=await call('file.check',{path});
    assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');
    assert.match(r.content,/声明文件.*无法判定.*不要.*改写/);
    assert.doesNotMatch(JSON.stringify(r),/PRIVATE|语法错误|检查通过/i);
    assert.equal(await readFile(join(root,path),'utf8'),text);
  }
  const upper='upper.D.'+ext.toUpperCase();
  assert.match((await call('file.check',{path:upper})).content,/路径不存在/);
  await writeFile(join(root,upper),'\0PRIVATE');
  assert.doesNotMatch((await call('file.check',{path:upper})).content,/声明文件|PRIVATE/);
  await writeFile(join(root,upper),'export const PRIVATE: string;');
  assert.match((await call('file.check',{path:upper})).content,/声明文件/);
  const path='types.d.test.'+ext;
  await writeFile(join(root,path),'export const x: string;');assert.match((await call('file.check',{path})).content,/语法错误/);
  assert.equal(changes.length,0);
});

for(const [ext,eol,row,count] of [['ts','\n',100,100],['mts','\r\n',121,240],['cts','\n',2,100],['ts','\n',99,99],['ts','\r',101,101],['ts','\n',1,101]] as const)test(`TS 长文定位：${ext}/${row}/${count}`,async t=>{
  const {root,call,changes}=await setup(t);const path='source.'+ext;
  const lines=Array.from({length:count},(_,i)=>`// PRIVATE 中文😀 :7 ${i}`);
  const broken='const PRIVATE_target = ;';lines[row-1]=broken;
  const source='\uFEFF'+lines.join(eol)+eol;
  await writeFile(join(root,path),source);
  const result=await call('file.check',{path});assert.equal(result.ok,false);
  const base='TypeScript 语法错误（缺少表达式）';
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|ERR_INVALID|SyntaxError|中文/);
  if(row===1||count<100||eol==='\r'){assert.equal(result.content,base);return;}
  assert.equal(result.content,`${base}；请用 file.read offset=${row} limit=1 核对报错行`);
  const page=await call('file.read',{path,offset:Number(/offset=(\d+)/.exec(result.content)![1]),limit:1});
  assert.ok(page.ok);assert.ok(page.content.endsWith(broken+eol));assert.doesNotMatch(page.content,/中文/);
  assert.equal(await readFile(join(root,path),'utf8'),source);assert.equal(changes.length,0);
});

test('TS 长文定位：异常栈和伪造位置降级为固定分类',async t=>{
  const {root,call}=await setup(t);const mod=(await import('node:module')).default;
  const real=mod.stripTypeScriptTypes,path='long.ts',src='// PRIVATE\n'.repeat(120)+'const x = ;';
  await writeFile(join(root,path),src);
  try{
    for(const head of [undefined,':121\n// WRONG\nconst x = ;\n          ^\n',':121\n// PRIVATE\nconst y = ;\n          ^\n',':121\n// PRIVATE\nconst x = ;\n          ^^\n',':0121\n// PRIVATE\nconst x = ;\n          ^\n',':9007199254740993\n// PRIVATE\nconst x = ;\n          ^\n']){
      mod.stripTypeScriptTypes=()=>{
        const err=Object.assign(new SyntaxError('Expression expected'),{code:'ERR_INVALID_TYPESCRIPT_SYNTAX'});
        Object.defineProperty(err,'stack',{get(){if(!head)throw Error('PRIVATE');return head;}});throw err;
      };syncBuiltinESMExports();
      const result=await call('file.check',{path});assert.equal(result.content,'TypeScript 语法错误（缺少表达式）');
    }
  }finally{mod.stripTypeScriptTypes=real;syncBuiltinESMExports();}
});

for(const [src,hint] of [
  ['const secret = ;','缺少表达式'],["const secret = 'PRIVATE",'字符串未闭合'],['/* PRIVATE','块注释未闭合'],
  ['const secret = `PRIVATE','模板字符串未闭合'],['const secret = /PRIVATE','正则表达式未闭合'],['const x=1 const y=2','缺少分号'],
  ['const =1',''],['if (secret) {',''],['type Private = ;',''],
] as const)test(`TS 安全分类：${hint||src}`,async t=>{
  const {root,call,changes}=await setup(t);
  for(const ext of ['ts','mts','cts']){
    const path='code.'+ext,text='// PRIVATE 90:23\r\n'+src;
    await writeFile(join(root,path),text);const r=await call('file.check',{path});
    assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');assert.equal(r.content,'TypeScript 语法错误'+(hint?`（${hint}）`:''));
    assert.doesNotMatch(JSON.stringify(r),/PRIVATE|secret|90:23|Unexpected token|ERR_INVALID_TYPESCRIPT_SYNTAX/i);
    assert.equal(await readFile(join(root,path),'utf8'),text);
  }
  assert.equal(changes.length,0);
});

test('定位：语法诊断不得把 JSON 正文中的数字对当成位置',async t=>{
  const {root,call}=await setup(t);
  const path='unsafe.json';
  for(const text of ['x 12345:6789 abc','x 1:2 abc','x 3:9 at position 0 (line 1 column 1)']){
    await writeFile(join(root,path),text);
    const result=await call('file.check',{path});
    assert.equal(result.ok,false);assert.equal(result.content,'JSON 语法错误');
  }
});

for(const [kind,bad,col] of [
  ['字符串未闭合','"abc',5],['控制字符','"a\tb"',3],['非法转义','"\\q"',3],
  ['Unicode 转义','"\\u00Z1"',6],['小数不完整','123.',5],['指数不完整','2e+',4],
] as const)test(`JSON 值定位：${kind}`,async t=>{
  const {root,call}=await setup(t);
  const path='value.json',prefix='"😀PRIVATE 123:456": ';
  for(const eol of ['\n','\r','\r\n']){
    await writeFile(join(root,path),'\ufeff{'+eol+prefix+bad);
    const result=await call('file.check',{path});
    assert.equal(result.ok,false);assert.equal(result.content,`JSON 语法错误（位置 2:${prefix.length+col}）`);
  }
});

for(const eol of ['\n','\r','\r\n'])test(`JSON 末尾复读：${JSON.stringify(eol)}`,async t=>{
  const {root,call}=await setup(t),path='tail.json';
  for(const tail of ['"PRIVATE":','"PRIVATE": 17','"PRIVATE": [1']){
    await writeFile(join(root,path),'\ufeff{'+eol+tail+eol);
    const r=await call('file.check',{path});assert.equal(r.ok,false);assert.doesNotMatch(r.content,/PRIVATE/);
    assert.match(r.content,/位置 3:1/);assert.equal((await call('file.read',{path,offset:3,limit:1})).ok,false);
    const hint=/file\.read offset=(\d+) limit=(\d+)/.exec(r.content);assert.ok(hint,r.content);assert.deepEqual(hint.slice(1),['2','1']);
    const page=await call('file.read',{path,offset:Number(hint[1]),limit:Number(hint[2])});assert.ok(page.ok);assert.ok(page.content.endsWith(tail+eol));
  }
});

for(const [kind,start,left,right] of [['对象','{','"PRIVATE": 1','"next": 2}'],['数组','[','"PRIVATE"','2]']] as const)test(`JSON 分隔诊断：${kind}跨空行按提示回读并修复`,async t=>{
  const {root,call}=await setup(t),path='separator.json';
  for(const eol of ['\r','\n','\r\n']){
    const text='\ufeff'+start+eol+left+eol+' \t'+eol.repeat(250)+'  '+right;
    await writeFile(join(root,path),text);
    const r=await call('file.check',{path});assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');assert.doesNotMatch(r.content,/PRIVATE|next/);
    const hints=[...r.content.matchAll(/file\.read offset=(\d+) limit=(\d+)/g)];
    assert.deepEqual(hints.map(m=>m.slice(1)),[['2','1'],['253','1']]);
    const pages=[];for(const m of hints){const p=await call('file.read',{path,offset:Number(m[1]),limit:Number(m[2])});assert.ok(p.ok);pages.push(p.content.slice(p.content.indexOf('\n')+1));}
    assert.deepEqual(pages,[left+eol,'  '+right]);
    assert.ok((await call('file.edit',{path,oldText:pages[0],newText:left+','+eol})).ok);
    assert.equal(await readFile(join(root,path),'utf8'),text.replace(left,left+','));assert.ok((await call('file.check',{path})).ok);
  }
});

test('JSON 分隔诊断：闭合符不匹配不武断建议补逗号，非分隔类不附提示',async t=>{
  const {root,call}=await setup(t),path='mixed.json';
  await writeFile(join(root,path),'[{\r\n"PRIVATE": 1\r}\n\t\r\n }');
  assert.equal((await call('file.check',{path})).content,'JSON 语法错误（位置 5:2）；请用 file.read offset=3 limit=1 和 file.read offset=5 limit=1 核对分隔符或闭合符');
  for(const source of ['[1 2]','{"PRIVATE"\n 2}','[1\n','[1,\nPRIVATE]']){
    await writeFile(join(root,path),source);const r=await call('file.check',{path});assert.equal(r.ok,false);assert.doesNotMatch(r.content,/分隔符|PRIVATE/);
  }
});

test('JSON 末尾复读：空文件、混合换行与非末尾错误',async t=>{
  const {root,call}=await setup(t),path='empty.json';
  for(const [text,expected] of [['','1:1）；文件为空，无可读行'],['\ufeff','1:1）；文件为空，无可读行'],['{\r\n\n\r','4:1）；已到文件末尾，请用 file.read offset=3 limit=1 核对末行'],['{\n"x": 1\n"y":2}\n','3:1）；请用 file.read offset=2 limit=1 和 file.read offset=3 limit=1 核对分隔符或闭合符'],['{"x":','1:6）']] as const){
    await writeFile(join(root,path),text);const r=await call('file.check',{path});
    assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');assert.equal(r.content,'JSON 语法错误（位置 '+expected);
  }
});

test('定位：JSON 坐标按 UTF16 计列、BOM 不计、三种换行一致',async t=>{
  const {root,call}=await setup(t);
  const path='broken.json';
  for(const eol of ['\n','\r','\r\n']){
    for(const [text,pos] of [
      [`\ufeff{${eol}  "甲": 1${eol}  "乙":2}`,'3:3'],
      [`{${eol}"😀":1 "x":2}`,'2:8'],
      [`{${eol}"a":${eol}`,'3:1'],
    ] as const){
      await writeFile(join(root,path),text);
      const result=await call('file.check',{path});
      assert.equal(result.ok,false);assert.equal(result.content,`JSON 语法错误（位置 ${pos}）`+(pos==='3:1'?'；已到文件末尾，请用 file.read offset=2 limit=1 核对末行':pos==='3:3'?'；请用 file.read offset=2 limit=1 和 file.read offset=3 limit=1 核对分隔符或闭合符':''));
    }
  }
});

test('编码：非法字节即使在页外也拒读，不把损坏文件混入搜索',async t=>{
  const {root,call}=await setup(t);
  const path='bad.ts';
  await writeFile(join(root,path),Buffer.concat([Buffer.from('MARK_PRIVATE\n'),Buffer.of(0xe2,0x82)]));
  await writeFile(join(root,'good.ts'),'MARK_VALID�😀');
  const search=await call('file.search',{path:'.',query:'MARK_'});
  assert.match(search.content,/MARK_VALID�😀/);assert.doesNotMatch(search.content,/PRIVATE/);
  assert.match(search.content,/跳过|提示/);
  for(const args of [{path},{path,offset:1,limit:1}]){
    const bad=await call('file.read',args);
    assert.equal(bad.ok,false);assert.match(bad.content,/UTF-8/i);assert.doesNotMatch(bad.content,/PRIVATE/);
  }
  assert.match((await call('file.read',{path:'good.ts'})).content,/MARK_VALID�😀/);
});

test('编码：页外深处的 NUL 也应阻止二进制正文回传',async t=>{
  const {root,call}=await setup(t);
  const path='blob.ts';
  await writeFile(join(root,path),'MARK_PRIVATE\n'+'x'.repeat(9000)+'\0');
  for(const args of [{path},{path,limit:1}]){
    const result=await call('file.read',args);
    assert.equal(result.ok,false);assert.doesNotMatch(result.content,/PRIVATE/);
  }
});

test('编码：搜索长行裁剪两侧不得产生半个字符',async t=>{
  const {root,call}=await setup(t);
  // 命中下标 81，旧窗口 [1,241) 切入头尾两个代理对。
  await writeFile(join(root,'long.ts'),'😀'+'x'.repeat(79)+'MATCH'+'y'.repeat(154)+'🐟');
  const hit=await call('file.search',{path:'.',query:'MATCH'});
  assert.match(hit.content,/MATCH/);
  assert.equal(Buffer.from(hit.content).toString(),hit.content);
  assert.doesNotMatch(hit.content,/�/);
});

test('编码：非法路径不能误选合法替换字符文件',async t=>{
  const {root,call,changes}=await setup(t);
  const file=join(root,'�.ts'),path='\ud800.ts';
  await writeFile(file,'ORIGINAL');
  const read=await call('file.read',{path});
  assert.equal(read.ok,false);assert.doesNotMatch(read.content,/ORIGINAL/);
  assert.equal((await call('file.write.overwrite',{path,content:'OTHER'})).ok,false);
  assert.equal(changes.length,0);assert.equal(await readFile(file,'utf8'),'ORIGINAL');
  assert.ok((await call('file.read',{path:'�.ts'})).ok);
});

test('编码：失败的损坏文件读取不能让后续覆盖取得新基准',async t=>{
  const {root,backupDir}=await setup(t);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},()=>assert.fail('不应发布'));
  const path='broken.ts',file=join(root,path),runId='enc';
  await writeFile(file,'good');
  assert.ok((await tools.execute('file.read',{path},{runId,callId:'a'})).ok);
  const bytes=Buffer.of(0xed,0xa0,0x80,0x21);
  await writeFile(file,bytes);
  const bad=await tools.execute('file.read',{path},{runId,callId:'b'});
  assert.equal(bad.ok,false);
  const args={path,content:'changed'};
  await tools.captureApprovalVersion(runId,'c',args);
  assert.equal((await tools.execute('file.write.overwrite',args,{runId,callId:'c'})).errorCode,'VSH_E_FS_VERSION_CONFLICT');
  assert.deepEqual(await readFile(file),bytes);
});

test('编码：编辑不能吞掉第二个 BOM 或改变合法替换字符',async t=>{
  const {root,call}=await setup(t);
  const path='bom.ts', file=join(root,path),prefix='\ufeff\ufeff// �\r\n';
  await writeFile(file,prefix+'😀');
  assert.ok((await call('file.edit',{path,oldText:'😀',newText:'🐟'})).ok);
  assert.deepEqual(await readFile(file),Buffer.from(prefix+'🐟'));
});

for(const [name,fields] of [
  ['file.write.new',{content:'x\0y'}],['file.write.overwrite',{content:'\0'}],
  ['file.write.new',{content:'x\ud800'}],['file.write.overwrite',{content:'\udc00'}],
  ['file.edit',{oldText:'\ud83d',newText:'x'}],['file.edit',{oldText:'😀',newText:'\udc00'}]
] as const)test(`编码：${name} 拒绝非法文本参数 ${JSON.stringify(fields)}`,async t=>{
  const {root,call,changes}=await setup(t);
  const path='face.ts',file=join(root,path),fresh=name==='file.write.new';
  if(!fresh)await writeFile(file,'😀');
  const result=await call(name,{path,...fields});
  assert.equal(result.ok,false);assert.equal(changes.length,0);
  if(fresh)await assert.rejects(readFile(file),{code:'ENOENT'});
  else assert.equal(await readFile(file,'utf8'),'😀');
});

test('编辑：读取完成、暂存开始前的外部更新不能丢失',async t=>{
  const {root,call,changes}=await setup(t);
  const path='race.ts', file=join(root,path);
  await writeFile(file,'let original = 1;');
  const openBefore=fs.open;
  let injected=false;
  try {
    fs.open=async (...args:Parameters<typeof fs.open>)=>{
      const handle=await openBefore(...args);
      if(args[0]===file && args[1]==='r') {
        const close=handle.close.bind(handle);
        handle.close=async()=>{await close(); injected=true; await writeFile(file,'external update');};
      }
      return handle;
    };
    syncBuiltinESMExports();
    const result=await call('file.edit',{path,oldText:'1',newText:'2'});
    assert.ok(injected); assert.equal(result.ok,false); assert.equal(changes.length,0);
    assert.equal(await readFile(file,'utf8'),'external update');
  } finally {fs.open=openBefore; syncBuiltinESMExports();}
});
import { FileTools, type FileChangeNotice } from '../apps/host/src/file-tools.ts';
import { summarize } from '../packages/core/src/tools.ts';
import { scanSearch, ScanCancelled } from '../apps/host/src/file-scan.ts';

for(const single of [true,false])for(const phase of ['打开前','关闭后','复核失败','复核取消'])test(`搜索版本复核：${single?'单文件':'目录'}/${phase}`,async t=>{
  // 独占空目录，避免下一条目录项的取消检查掩盖末文件复核遗漏。
  const {root,call}=await setup(t),dir=join(root,'src'),rel='sample.ts',abs=join(dir,rel),controller=new AbortController();
  await writeFile(abs,'PRIVATE1');await fs.utimes(abs,1000000000,1000000000);
  const open=fs.open,stat=fs.lstat;let closes=0,reads=0;
  try{
    fs.open=async(...args:Parameters<typeof fs.open>)=>{
      if(!String(args[0]).endsWith(rel))return open(...args);
      if(phase==='打开前')await writeFile(abs,'PRIVATE2');
      const h=await open(...args),close=h.close,read=h.read;
      h.read=(async(...params:unknown[])=>{reads++;return Reflect.apply(read,h,params);}) as typeof read;
      h.close=async()=>{await close.call(h);closes++;if(phase==='关闭后')await writeFile(abs,'REPLACED');};return h;
    };
    fs.lstat=(async(...args:unknown[])=>{
      if(closes&&String(args[0]).endsWith(rel)&&phase.startsWith('复核')){
        if(phase==='复核取消')controller.abort();throw new Error('PRIVATE');
      }
      return Reflect.apply(stat,fs,args);
    }) as typeof stat;syncBuiltinESMExports();
    const result=scanSearch(dir,'PRIVATE',{guard:async p=>p,signal:controller.signal,...(single?{single:{abs,rel}}:{})});
    if(phase==='复核取消')await assert.rejects(result,ScanCancelled);
    else{
      const r=await result;assert.deepEqual(r.hits,[]);assert.equal(r.skipped.changed,1);assert.equal(r.scannedFiles,0);
      assert.equal(r.totalBytes,phase==='打开前'?0:8);if(phase==='打开前')assert.equal(reads,0);
    }
    assert.equal(closes,1);
    if(phase==='关闭后'){
      await writeFile(abs,'PRIVATE1');await fs.utimes(abs,1000000000,1000000000);
      if(!single)await writeFile(join(root,'stable.ts'),'VALID2');
      const r=await call('file.search',{path:single?'src/'+rel:'.',query:'I'});
      assert.ok(r.ok,r.content);assert.match(r.content,/文件变动或无法复核/);assert.doesNotMatch(r.content,/PRIVATE|长度变动|无匹配/);
      assert.match(r.content,single?/目标文件未扫描/:/stable.ts:1: VALID2/);
      assert.equal(r.content.includes('部分文件未扫描，结果不完整'),!single);
      if(!single)assert.match(r.summary??'',/已展示 1 条，结果不完整$/);
    }
  }finally{fs.open=open;fs.lstat=stat;syncBuiltinESMExports();}
});

test('单文件搜索：守卫完成时取消，不能再打开文件或返回命中',async t=>{
  const {root}=await setup(t);
  const rel='late.ts',abs=join(root,rel),controller=new AbortController();
  await writeFile(abs,'PRIVATE');
  const real=fs.open;let opens=0;
  try{
    fs.open=async(...params:Parameters<typeof fs.open>)=>{opens++;return real(...params);};syncBuiltinESMExports();
    await assert.rejects(scanSearch(root,'PRIVATE',{single:{abs,rel},signal:controller.signal,guard:async p=>{controller.abort();return p;}}),ScanCancelled);
    assert.equal(opens,0);
  }finally{fs.open=real;syncBuiltinESMExports();}
});

test('分页跨版本：单参数与整文基准、恢复原字节和运行清理',async t=>{
  const {root,backupDir}=await setup(t),path='page.txt',file=join(root,path),ctx={runId:'A',callId:'read'};
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},()=>{});
  const read=(args:Record<string,unknown>)=>tools.execute('file.read',{path,...args},ctx);
  await writeFile(file,'甲\n乙');assert.ok((await read({})).ok);await writeFile(file,'甲\n丙');
  for(const arg of [{offset:1},{limit:1},{offset:2}])assert.equal((await read(arg)).errorCode,'VSH_E_FS_VERSION_CONFLICT');
  await writeFile(file,'甲\n乙');assert.ok((await read({limit:1})).ok);
  await writeFile(file,'甲\n丙');tools.discardApprovalVersions('A');assert.ok((await read({offset:2})).content.endsWith('丙'));
});

for(const op of ['file.edit','file.write.overwrite'])test(`分页跨版本：${op}续页不能洗掉先前读基准`,async t=>{
  const {root,backupDir}=await setup(t),path='state.ts',file=join(root,path),ctx={runId:'A',callId:'read'};
  const changes:FileChangeNotice[]=[];
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},e=>changes.push(e));
  const before='// aa\r\nlet x=1;',after='// bb\r\nlet x=1;';await writeFile(file,before);
  const page=(offset:number,runId='A')=>tools.execute('file.read',{path:'./state.ts',offset,limit:1},{...ctx,runId});
  assert.ok((await page(1)).ok);assert.ok((await page(2)).ok);await writeFile(file,after);
  assert.ok((await page(2,'B')).ok);
  for(const offset of [2,1]){
    const r=await page(offset);assert.equal(r.errorCode,'VSH_E_FS_VERSION_CONFLICT');
    assert.match(r.content,/不带 offset.*limit.*重新读取/);assert.doesNotMatch(r.content,/let x|bb|[a-f0-9]{64}/);
  }
  const args=op==='file.edit'?{path,oldText:'x=1',newText:'x=2'}:{path,content:before.replace('1','2')};
  assert.equal((await tools.captureApprovalVersion('A','bad',args)).state,'readChanged');
  assert.equal((await tools.execute(op,args,{...ctx,callId:'bad'})).errorCode,'VSH_E_FS_VERSION_CONFLICT');
  assert.equal(changes.length,0);assert.equal(await readFile(file,'utf8'),after);await assert.rejects(readdir(backupDir),{code:'ENOENT'});
  assert.equal((await tools.execute('file.read',{path},ctx)).content,after);assert.ok((await page(2)).ok);
  const fresh=op==='file.edit'?args:{path,content:after.replace('1','2')};
  assert.equal((await tools.captureApprovalVersion('A','good',fresh)).state,'captured');
  assert.ok((await tools.execute(op,fresh,{...ctx,callId:'good'})).ok);assert.ok((await page(2)).content.includes('x=2'));
  assert.equal(await readFile(file,'utf8'),after.replace('1','2'));assert.equal(changes.length,1);
});

test('审批：分页未展示的行在审批前被修改，重读才能恢复，自己的连续编辑可继续',async t=>{
  const {root,backupDir}=await setup(t);
  const changes:FileChangeNotice[]=[];
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},e=>changes.push(e));
  const path='state.ts',file=join(root,path);
  const ctx={runId:'A',callId:'read'};
  await writeFile(file,'// aa\nlet x=1;');
  assert.ok((await tools.execute('file.read',{path:'./state.ts',offset:2,limit:1},ctx)).ok);
  await writeFile(file,'// bb\nlet x=1;');
  const edit=async (callId:string,oldText:string,newText:string)=>{
    const args={path,oldText,newText};
    await tools.captureApprovalVersion('A',callId,args);
    return tools.execute('file.edit',args,{...ctx,callId});
  };
  const denied=await edit('1','x=1','x=2');
  assert.equal(denied.errorCode,'VSH_E_FS_VERSION_CONFLICT');
  assert.match(denied.content,/重新读取/);
  assert.equal(await readFile(file,'utf8'),'// bb\nlet x=1;');assert.equal(changes.length,0);
  assert.ok((await tools.execute('file.read',{path},ctx)).ok);
  assert.ok((await edit('2','x=1','x=2')).ok);
  assert.ok((await edit('3','x=2','x=3')).ok);
  assert.equal(await readFile(file,'utf8'),'// bb\nlet x=3;');assert.equal(changes.length,2);
});

test('审批：快照句柄关闭瞬间外部改写，不能重新采信新版本',async t=>{
  const {root,backupDir}=await setup(t);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},()=>{});
  const path='data.ts',target=join(root,path),ctx={runId:'R',callId:'C'};
  await writeFile(target,'let x=1');
  assert.ok((await tools.execute('file.read',{path},{...ctx,callId:'read'})).ok);
  const real=fs.open;
  let reads=0;
  const args={path,content:'let x=3'};
  try{
    fs.open=async (...params:Parameters<typeof fs.open>)=>{
      const handle=await real(...params);
      if(params[0]===target && ++reads===1){
        const close=handle.close.bind(handle);
        handle.close=async()=>{await close();await writeFile(target,'let x=2');};
      }
      return handle;
    };
    syncBuiltinESMExports();
    await tools.captureApprovalVersion(ctx.runId,ctx.callId,args);
  } finally {fs.open=real;syncBuiltinESMExports();}
  const res=await tools.execute('file.write.overwrite',args,ctx);
  assert.equal(res.errorCode,'VSH_E_FS_VERSION_CONFLICT');
  assert.equal(reads,1);assert.equal(await readFile(target,'utf8'),'let x=2');
});

test('审批：读取额度只剩一个时并发分页与全文不能突破上限',async t=>{
  const {root,backupDir}=await setup(t);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},()=>assert.fail('不应写入'));
  const read=(i:number,paged=false,runId='A')=>tools.execute('file.read',{path:`${i}.ts`,...(paged?{limit:1}:{})},{runId,callId:`c${i}-${paged}`});
  for(let i=0;i<131;i++){
    await writeFile(join(root,`${i}.ts`),'PRIVATE_MARK');
    if(i<127)assert.ok((await read(i)).ok);
  }
  const rows=await Promise.all([read(127),read(128,true),read(129),read(130,true)]);
  assert.equal(rows.filter(r=>r.ok).length,1);
  const winner=127+rows.findIndex(r=>r.ok),loser=127+rows.findIndex(r=>!r.ok);
  for(const r of rows.filter(r=>!r.ok)){assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');assert.match(r.content,/128/);assert.doesNotMatch(JSON.stringify(r),/PRIVATE_MARK/);}
  assert.ok((await read(loser,true,'B')).ok);assert.equal((await read(loser)).ok,false);
  assert.ok((await Promise.all([read(winner),read(winner,true),read(0)])).every(r=>r.ok));
  for(const i of [0,winner,loser]){
    const path=`${i}.ts`;await writeFile(join(root,path),'NEW');
    assert.equal((await tools.captureApprovalVersion('A',`edit${i}`,{path})).state,i===loser?'captured':'readChanged');
  }
  tools.discardApprovalVersions('A');assert.ok((await read(loser)).ok);
  for(let i=0;i<126;i++)assert.ok((await read(i)).ok);
  assert.ok((await Promise.all([read(126),read(126,true)])).every(r=>r.ok));
  assert.equal((await read(winner)).ok,false);
  for(const paged of [true,false]){
    const run='exclusive-'+paged;
    for(let i=0;i<127;i++)assert.ok((await read(i,paged,run)).ok);
    const batch=await Promise.all([127,128,129,130].map(i=>read(i,paged,run)));
    assert.equal(batch.filter(r=>r.ok).length,1);
    for(const r of batch.filter(r=>!r.ok))assert.equal(r.content,rows[loser-127]!.content);
  }
  const plain=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:false},()=>assert.fail('不应写入'));
  for(let i=0;i<131;i++)assert.ok((await plain.execute('file.read',{path:`${i}.ts`,limit:1},{runId:'A',callId:`plain${i}`})).ok);
});

test('审批：读取额度按运行隔离，超额不淘汰首项，清理后可复用',async t=>{
  const {root,backupDir}=await setup(t);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},()=>assert.fail('不应写入'));
  const read=(runId:string,i:number)=>tools.execute('file.read',{path:`${i}.ts`},{runId,callId:`r${i}`});
  for(let i=0;i<=128;i++){
    await writeFile(join(root,`${i}.ts`),'PRIVATE_MARK');
    const result=await read('A',i);
    assert.equal(result.ok,i<128);
    if(i===128)assert.doesNotMatch(result.content,/PRIVATE_MARK/);
  }
  assert.ok((await read('B',128)).ok);assert.ok((await read('A',1)).ok);
  await writeFile(join(root,'0.ts'),'EXTERNAL');
  const args={path:'0.ts',content:'overwrite'};
  const bad=await tools.execute('file.read',{path:'0.ts',offset:20},{runId:'A',callId:'bad'});
  assert.equal(bad.ok,false);
  await tools.captureApprovalVersion('A','edit',args);
  const conflict=await tools.execute('file.write.overwrite',args,{runId:'A',callId:'edit'});
  assert.equal(conflict.errorCode,'VSH_E_FS_VERSION_CONFLICT');
  assert.equal(await readFile(join(root,'0.ts'),'utf8'),'EXTERNAL');
  tools.discardApprovalVersions('A');assert.ok((await read('A',128)).ok);
});

test('审批：超过缓存容量后最旧的批准失效，不能退回裸覆盖',async t=>{
  const {root,backupDir}=await setup(t);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},()=>assert.fail('不应写入'));
  const args={path:'a.ts',content:'new'};
  await writeFile(join(root,'a.ts'),'old');
  for(let i=0;i<65;i++) await tools.captureApprovalVersion('run',String(i),args);
  assert.equal(tools.peekApprovalVersion('run','0'),undefined);
  const res=await tools.execute('file.write.overwrite',args,{runId:'run',callId:'0',signal:new AbortController().signal});
  assert.equal(res.errorCode,'VSH_E_FS_VERSION_CONFLICT');
  assert.equal(await readFile(join(root,'a.ts'),'utf8'),'old');
});

test('审批：模拟同尺寸同时间戳的文件漂移，不能只比元数据',async t=>{
  const {root,tools,changes,call}=await setup(t);
  const path='config.json', target=join(root,path);
  const args={path,content:'{"jobs":18}'};
  await writeFile(target,'{"jobs":17}');
  const real=fs.lstat;
  const stats=await real(target);
  const openBefore=fs.open;
  try {
    fs.open=async (...args:Parameters<typeof fs.open>)=>{
      const h=await openBefore(...args);
      if(args[0]===target && args[1]==='r') h.stat=(async()=>stats) as typeof h.stat;
      return h;
    };
    // 模拟文件系统只提供粗粒度时间：两次查询返回同一组元数据。
    fs.lstat=((p,...opts)=>p===target?Promise.resolve(stats):Reflect.apply(real,fs,[p,...opts])) as typeof real;
    syncBuiltinESMExports();
    await tools.captureApprovalVersion('run','call',args);
    await writeFile(target,'{"jobs":21}');
    const result=await call('file.write.overwrite',args);
    assert.equal(result.ok,false);
    assert.equal(result.errorCode,'VSH_E_FS_VERSION_CONFLICT');
    assert.equal(changes.length,0);
    assert.equal(await readFile(target,'utf8'),'{"jobs":21}');
  } finally {fs.open=openBefore;fs.lstat=real;syncBuiltinESMExports();}
});

test('定位：混合换行下搜索、分页和重复编辑诊断指向相同行',async t=>{
  const {root,call,changes}=await setup(t);
  const path='mixed.ts',source='// pre\r// aaa\r\n// middle\n// aaa\r// end';
  await writeFile(join(root,path),source);
  const hits=await call('file.search',{path:'.',query:'aaa'});
  assert.ok(hits.ok);assert.match(hits.content,/mixed\.ts:2:.*aaa/);assert.match(hits.content,/mixed\.ts:4:.*aaa/);
  assert.doesNotMatch(hits.content,/middle|pre|end/);
  for(const offset of [2,4]){
    const page=await call('file.read',{path,offset,limit:1});
    assert.ok(page.content.endsWith(offset===2?'// aaa\r\n':'// aaa\r'));
  }
  for(const [oldText,hint] of [['aaa',/第\s*2、4\s*行/],['aa',/前两处位于第 2 行第 4、5 列.*file\.read offset=2 limit=1/],['SECRET_UNMATCHED',/换行/]] as const){
    const res=await call('file.edit',{path,oldText,newText:'PRIVATE_REPLACEMENT'});
    assert.equal(res.ok,false);assert.match(res.content,hint);
    assert.doesNotMatch(JSON.stringify(res),/aaa|PRIVATE_REPLACEMENT|SECRET_UNMATCHED/);
  }
  assert.equal(await readFile(join(root,path),'utf8'),source);assert.equal(changes.length,0);
});

test('诊断：文件系统错误按类别反馈，未知异常不得回显原生信息',async t=>{
  const {root,call,changes}=await setup(t);
  const path='problem.ts',target=join(root,path);
  await writeFile(target,'const value=1');
  const real=fs.open;
  const sentinel='LOCAL_PRIVATE_DETAIL';
  const guard=await call('file.read',{path:{toString(){throw new Error(sentinel);}}});
  assert.equal(guard.errorCode,'VSH_E_FS_OUT_OF_ROOTS');
  assert.ok(!JSON.stringify(guard).includes(sentinel));
  try {
    for(const [code,hint] of [['ENOENT',/不存在/],['ENOTDIR',/不是目录|非目录/],['EISDIR',/是(一个)?目录|为目录/],['EPERM',/权限/],['EACCES',/权限/],['EBUSY',/占用|繁忙/],['ENOSPC',/空间/],['EEXIST',/已存在/],[sentinel,/失败/],['constructor',/失败/]] as const){
      let injected=false;
      fs.open=async (...args:Parameters<typeof fs.open>)=>{
        if(args[0]!==target)return real(...args);
        injected=true;
        throw Object.assign(new Error(`${sentinel}:${target}`),{name:sentinel,code,path:target});
      };
      syncBuiltinESMExports();
      const result=await call('file.read',{path});
      assert.ok(injected);assert.equal(result.ok,false);
      assert.equal(result.errorCode,'VSH_E_TOOL_FAILED');
      assert.ok(!JSON.stringify(result).includes(sentinel),code);
      assert.ok(!JSON.stringify(result).includes(JSON.stringify(root).slice(1,-1)));
      assert.match(result.content,hint,code);
    }
    assert.equal(changes.length,0);
  } finally {fs.open=real;syncBuiltinESMExports();}
});

test('扫描：二进制占读预算，配置的备份子树不参与搜索',async t=>{
  const {root}=await setup(t);
  const reserved=join(root,'src');
  await writeFile(join(reserved,'saved.ts'),'forbidden');
  const opts={guard:async (s:string)=>s,backupDir:reserved,limits:{maxTotalBytes:16500}};
  assert.equal((await scanSearch(root,'forbidden',opts)).hits.length,0);
  for(let i=0;i<3;i++) await writeFile(join(root,`${i}.bin`),'z'.repeat(8999)+'\x00');
  const result=await scanSearch(root,'zzz',opts);
  assert.equal(result.totalBytes,9000); assert.equal(result.skipped.binary,1); assert.equal(result.truncated,true);
  assert.equal(result.hits.length,0);
});

for(const [path,original,external] of [
  ['entry.ts','// entry\r\nexport const n=17;','// entry\r\nexport const n=18;'],
  ['entry.json','{\n"PRIVATE":17}','{\n"PRIVATE":1,}'],
  ['entry.cts','// entry\nconst n=1;','\uFEFF// entry\nconst n=1;'],
  ['entry.mts','\uFEFF// entry\nconst n=1;','// entry\nconst n=1;'],
] as const)test(`检查版本：${path} 页外或 BOM 变化必须重读`,async t=>{
  const {root,backupDir,changes}=await setup(t);const file=join(root,path);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},e=>changes.push(e));
  const call=(name:string,args:Record<string,unknown>)=>tools.execute(name,args,{runId:'run',callId:'check',signal:new AbortController().signal});
  await writeFile(file,original);
  assert.ok((await call('file.read',{path,offset:1,limit:1})).ok);
  assert.ok((await call('file.check',{path})).ok);
  await writeFile(file,external);
  for(let i=0;i<2;i++){
    const r=await call('file.check',{path});assert.equal(r.errorCode,'VSH_E_FS_VERSION_CONFLICT');
    assert.match(r.content,/全文/);assert.doesNotMatch(JSON.stringify(r),/PRIVATE|语法错误|语法有效|语法检查通过/);
  }
  assert.equal((await tools.captureApprovalVersion('run','stale',{path})).state,'readChanged');
  const other=await tools.execute('file.check',{path},{runId:'other',callId:'check',signal:new AbortController().signal});
  assert.equal(other.ok,path!=='entry.json');assert.notEqual(other.errorCode,'VSH_E_FS_VERSION_CONFLICT');
  assert.ok((await call('file.read',{path})).ok);
  const current=await call('file.check',{path});assert.equal(current.ok,path!=='entry.json');
  if(!current.ok)assert.match(current.content,/JSON 语法错误/);
  assert.equal(await readFile(file,'utf8'),external);assert.equal(changes.length,0);
});

for(const [path,source] of [['cfg.json','{\r\n"n":1\r\n"keep":true}'],['code.ts','// pad\n'.repeat(110)+'const n = ;'],['ok.ts','export const n=1;']] as const)test(`检查首读：${path} 检查与按行读取间换版`,async t=>{
  const {root,backupDir}=await setup(t);const file=join(root,path);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},()=>assert.fail('只读'));
  const call=(name:string,args:Record<string,unknown>)=>tools.execute(name,args,{runId:'r',callId:'check',signal:new AbortController().signal});
  await writeFile(file,'\uFEFF'+source);
  const check=await call('file.check',{path});assert.equal(check.ok,path==='ok.ts');
  const offset=check.ok?1:Number(check.content.match(/offset=(\d+)/)?.[1]);assert.ok(offset>0);
  await writeFile(file,'\uFEFF'+source.replace(/n/g,'PRIVATE'));
  for(const r of [await call('file.read',{path,offset,limit:1}),await call('file.check',{path})]){
    assert.equal(r.errorCode,'VSH_E_FS_VERSION_CONFLICT');assert.doesNotMatch(JSON.stringify(r),/PRIVATE/);
  }
  assert.equal((await tools.captureApprovalVersion('r','before',{path})).state,'readChanged');
  assert.ok((await call('file.read',{path})).ok);
  assert.equal((await tools.captureApprovalVersion('r','after',{path})).state,'captured');
});

test('检查首读：与读取共享额度，故障或拒绝不占位，终态释放',async t=>{
  const {root,backupDir}=await setup(t);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},()=>assert.fail('只读'));
  const call=(path:string,name='file.check')=>tools.execute(name,{path},{runId:'q',callId:path,signal:new AbortController().signal});
  await writeFile(join(root,'types.d.ts'),'declare const x: string;');assert.equal((await call('types.d.ts')).ok,false);
  const real=JSON.parse;await writeFile(join(root,'fault.json'),'[1248]');
  try{
    JSON.parse=(s,r)=>{if(s==='[1248]')throw new RangeError('PRIVATE');return real(s,r)};
    assert.match((await call('fault.json')).content,/无法判定/);
  }finally{JSON.parse=real;}
  for(let i=0;i<127;i++){
    const path=`${i}.json`;await writeFile(join(root,path),'{}');assert.ok((await call(path,'file.read')).ok);
  }
  const extra=['a.json','b.json','c.json'];
  for(const p of extra)await writeFile(join(root,p),'{');
  const rs=await Promise.all(extra.map(p=>call(p)));
  const winner=rs.findIndex(r=>r.content.includes('JSON 语法错误'));assert.ok(winner>=0);
  assert.equal(rs.filter(r=>!r.ok&&r.content.includes('128')&&!r.content.includes('语法')).length,2);
  assert.match((await call('fault.json','file.read')).content,/128/);
  assert.ok((await call('0.json')).ok);assert.ok((await call(extra[winner]!,'file.read')).ok);
  tools.discardApprovalVersions('q');assert.ok((await call('fault.json')).ok);
});

for(const name of ['file.write.new','file.write.overwrite','file.edit'])test(`提交回执：${name} 通知同步抛错不能把落盘报告为失败`,async t=>{
  const {root,backupDir,changes}=await setup(t),path='notify.json',file=join(root,path);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},e=>{changes.push(e);throw Error('PRIVATE');});
  const call=(tool:string,args:Record<string,unknown>)=>tools.execute(tool,args,{runId:'r',callId:'write',signal:new AbortController().signal});
  const args=name==='file.edit'?{path,oldText:'1',newText:'2'}:{path,content:'[2]'};
  await writeFile(file,'[1]');assert.ok((await call('file.read',{path})).ok);
  if(name==='file.write.new'){assert.equal(dirname(file),root);await fs.unlink(file);}
  else assert.equal((await tools.captureApprovalVersion('r','write',args)).state,'captured');
  const result=await call(name,args);
  assert.equal(await readFile(file,'utf8'),'[2]');assert.equal(changes.length,1);
  assert.equal(changes[0]?.kind,name==='file.write.new'?'created':'replaced');
  assert.equal(changes[0]?.recoverable,name!=='file.write.new');
  assert.ok(result.ok,result.content);assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
  for(const text of [result.content,result.summary??'']){
    assert.match(text,/notify\.json/);assert.match(text,/已提交.*通知.*勿重复写入/);
  }
  assert.ok((await call('file.check',{path})).ok);
  if(name==='file.write.new')assert.equal((await call(name,args)).errorCode,'VSH_E_FS_EXISTS');
  assert.equal(changes.length,1);
});

for(const phase of ['denied','both','gone','sync'])test(`创建清理：发布后暂存删除 ${phase}`,async t=>{
  const {root,backupDir,changes}=await setup(t),path='published.json',target=join(root,path);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},e=>{changes.push(e);if(phase==='both')throw Error('PRIVATE');});
  const real=fs.unlink;let attempts=0;
  fs.unlink=(p)=>{
    if(!String(p).startsWith(target+'.vsh-new-'))return real(p);
    attempts++;
    if(phase==='gone')return real(p).then(()=>{throw Object.assign(Error('PRIVATE'),{code:'ENOENT'});});
    if(phase==='sync')throw Error('PRIVATE');
    return Promise.reject(Object.assign(Error('PRIVATE'),{code:'EPERM'}));
  };syncBuiltinESMExports();
  const ctx={runId:'r',callId:'new',signal:new AbortController().signal};
  const r=await tools.execute('file.write.new',{path,content:'[42]'},ctx).finally(()=>{fs.unlink=real;syncBuiltinESMExports();});
  assert.equal(await readFile(target,'utf8'),'[42]');assert.equal((await fs.stat(target)).nlink,phase==='gone'?1:2);
  assert.equal(attempts,1);assert.ok(r.ok);assert.equal(changes.length,1);
  for(const s of [r.content,r.summary??'']){
    assert.doesNotMatch(s,/PRIVATE|vsh-new-/);assert.equal(s.includes('通知'),phase==='both');
    assert.equal(s.match(/勿重复写入/g)?.length??0,phase==='gone'?0:1);
    if(phase==='gone')assert.doesNotMatch(s,/暂存/);else assert.match(s,/已提交.*暂存硬链接.*勿重复写入/);
  }
  assert.equal((await tools.execute('file.write.new',{path,content:'[]'},ctx)).errorCode,'VSH_E_FS_EXISTS');
  assert.equal(await readFile(target,'utf8'),'[42]');assert.equal(changes.length,1);
});

test('创建清理：发布冲突时清理同步抛错不掩盖目标已存在',async t=>{
  const {root,call,changes}=await setup(t),path='exists.json',target=join(root,path);
  await writeFile(target,'[1]');const real=fs.unlink;let attempts=0;
  fs.unlink=p=>{if(!String(p).startsWith(target+'.vsh-new-'))return real(p);attempts++;throw Error('PRIVATE');};syncBuiltinESMExports();
  const r=await call('file.write.new',{path,content:'[2]'}).finally(()=>{fs.unlink=real;syncBuiltinESMExports();});
  assert.equal(attempts,1);assert.equal(r.errorCode,'VSH_E_FS_EXISTS');assert.doesNotMatch(JSON.stringify(r),/PRIVATE|已提交/);
  assert.equal(await readFile(target,'utf8'),'[1]');assert.equal(changes.length,0);
});

test('检查：不把 JavaScript 当作 TypeScript 语法通过',async t=>{
  const {root,call}=await setup(t);
  for(const path of ['entry.cjs','entry.CJS','entry.js','entry.mjs']){
    await writeFile(join(root,path),'void 1;');const r=await call('file.check',{path});
    assert.equal(r.ok,false);assert.match(r.content,/只支持/);
  }
});

test('检查：JSON 检查器非语法故障不诱导改写',async t=>{
  const {root,call}=await setup(t);const real=JSON.parse,body='{"valid":124}';
  await writeFile(join(root,'entry.json'),body);
  try{
    JSON.parse=(text,reviver)=>{if(text===body)throw new RangeError('PRIVATE_FAULT');return real(text,reviver)};
    const r=await call('file.check',{path:'entry.json'});
    assert.equal(r.ok,false);assert.match(r.content,/无法判定语法.*不要据此改写/);assert.doesNotMatch(JSON.stringify(r),/PRIVATE|语法错误/);
  }finally{JSON.parse=real;}
});

test('检查：TypeScript 检查器非语法故障不诱导改写',async t=>{
  const {root,call}=await setup(t);const mod=(await import('node:module')).default;
  const real=mod.stripTypeScriptTypes;await writeFile(join(root,'entry.ts'),'export const valid=1;');
  try{
    mod.stripTypeScriptTypes=()=>{throw new RangeError('PRIVATE_FAULT')};syncBuiltinESMExports();
    const r=await call('file.check',{path:'entry.ts'});
    assert.equal(r.ok,false);assert.match(r.content,/无法判定语法/);assert.doesNotMatch(JSON.stringify(r),/PRIVATE|语法错误/);
  }finally{mod.stripTypeScriptTypes=real;syncBuiltinESMExports();}
});

test('检查：不加载模块、不执行项目、类型错误不等于语法错误，坏 JSON 不泄露正文到事件',async t=>{
  const {root,call,changes}=await setup(t);
  for(const [path,body,valid] of [
    ['a.ts',`import 'no-such-module'; throw new Error('not executed');`,true],
    ['a.mts','export const a: number = true;',true],['a.cts','const a = ;',false],
    ['a.js','const a: number = 1;',false],['a.json','{"a":1}',true],['a.json','MARKER_SECRET',false],['a.json','X"MARKER"',false],
  ] as const){
    await writeFile(join(root,path),body);
    const result=await call('file.check',{path});
    assert.equal(result.ok,valid,result.content); assert.doesNotMatch(result.summary??'',/MARKER/);
    if(valid) assert.match(result.content,/语法/);
  }
  assert.equal(changes.length,0);
});

for(const op of ['file.write.new','file.write.overwrite','file.edit'])for(const extra of [1,0])test(`写后可读：${op}/超出${extra}`,async t=>{
  const {root,call,backupDir,changes}=await setup(t,16);
  const fresh=op==='file.write.new',path=fresh?'new/f.ts':'f.ts',file=join(root,path);
  const original='\uFEFF/PRIVATE\r\nx',value='中'+'!'.repeat(extra),content=original.replace('x',value);
  assert.equal(Buffer.byteLength(content),16+extra);
  if(!fresh)await writeFile(file,original);
  const result=await call(op,op==='file.edit'?{path,oldText:'x',newText:value}:{path,content});
  if(extra){
    assert.equal(result.ok,false);assert.equal(result.errorCode,'VSH_E_TOOL_FAILED');
    assert.match(result.content,/17.*16.*回读/);assert.doesNotMatch(result.content+result.summary,/PRIVATE/);
    assert.equal(changes.length,0);assert.deepEqual(await readdir(backupDir).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return [];throw e;}),[]);
    assert.deepEqual((await readdir(root)).sort(),fresh?['src']:['f.ts','src']);
    if(!fresh)assert.equal(await readFile(file,'utf8'),original);
  }else{
    assert.ok(result.ok,result.content);assert.equal(await readFile(file,'utf8'),content);assert.equal(changes.length,1);
    const read=await call('file.read',{path});assert.ok(read.ok,read.content);assert.ok(read.content.endsWith(value));
  }
});

for(const op of ['file.edit','file.write.overwrite'])test(`写后可读：${op}拒绝后必须重新绑定批准版本`,async t=>{
  const {root,backupDir,changes}=await setup(t),path='live.ts';
  const tools=new FileTools({roots:[root],backupDir,maxReadBytes:8,requireApprovalSnapshots:true},e=>changes.push(e));
  const ctx={runId:'run',callId:'first',signal:new AbortController().signal};
  await writeFile(join(root,path),'1234567x');
  assert.ok((await tools.execute('file.read',{path},ctx)).ok);
  const args=(s:string)=>op==='file.edit'?{path,oldText:'x',newText:s}:{path,content:'1234567'+s};
  await tools.captureApprovalVersion('run','first',args('😀'));
  const rejected=await tools.execute(op,args('😀'),ctx);assert.equal(rejected.ok,false);assert.match(rejected.content,/11.*8.*回读/);
  assert.equal(tools.peekApprovalVersion('run','first'),undefined);
  assert.equal((await tools.execute(op,args('y'),ctx)).ok,false);assert.equal(changes.length,0);
  assert.equal((await tools.captureApprovalVersion('run','retry',args('y'))).state,'captured');
  assert.ok((await tools.execute(op,args('y'),{...ctx,callId:'retry'})).ok);
  assert.equal(changes.length,1);assert.equal(await readFile(join(root,path),'utf8'),'1234567y');
});

async function setup(t:TestContext, maxReadBytes=65536) {
  const base = await mkdtemp(join(tmpdir(),'vsh-coding-'));
  t.after(async()=>{ if(dirname(base)===tmpdir() && base.startsWith(join(tmpdir(),'vsh-coding-'))) await rm(base,{recursive:true, force:true}); });
  const root=join(base,'project'), backupDir=join(base,'backup');
  await mkdir(join(root,'src'),{recursive:true});
  const changes:FileChangeNotice[]=[];
  const tools=new FileTools({roots:[root],backupDir,maxReadBytes},e=>changes.push(e));
  const call=(name:string,args:Record<string,unknown>,signal=new AbortController().signal)=>tools.execute(name,args,{runId:'run',callId:'call',signal});
  return {base,root,backupDir,changes,tools,call};
}

for(const [label,prefix,hit] of [
  ['展开前缀','İ😀'.repeat(150),'LiveJobs'],
  ['长字面量','x'.repeat(200),'Begin'+'中'.repeat(206)+'End'],
  ['展开命中','x'.repeat(200),'A'+'İ'.repeat(227)+'Z'],
  ['满窗','😀'.repeat(150),'L'+'😀'.repeat(119)+'R'],
] as const){
  test(`片段定位：${label}保留真实命中`,async t=>{
    const {root,call}=await setup(t);const file='bundle.ts';
    await writeFile(join(root,file),'// first\r\n'+prefix+hit+'x'.repeat(650));
    for(const path of ['.',file]){
      const r=await call('file.search',{path,query:hit.toLowerCase()});
      assert.ok(r.ok,r.content);const row=r.content.split('\n').find(s=>s.startsWith('bundle.ts:2:'));
      assert.ok(row?.includes(hit),row);assert.ok(row!.length<=265);assert.doesNotMatch(row!,/[\ud800-\udfff]/u);
    }
  });
}

test('片段定位：展开后恰好满窗，右侧表情不属于命中',async t=>{
  const {root,call}=await setup(t);const path='full.txt';
  for(const n of [238,237]){
    const hit='İ'+'x'.repeat(n)+'Z';
    await writeFile(join(root,path),'a'.repeat(100)+hit+'😀');
    const r=await call('file.search',{path,query:hit});assert.ok(r.ok,r.content);
    assert.ok(r.content.includes(`…${'a'.repeat(238-n)}${hit}…`),r.content);
  }
});

test('片段定位：超窗命中截尾不丢开头，部分展开和上下文大小写遵循全行规则',async t=>{
  const {root,call}=await setup(t);const path='words.txt';
  const prefix='İ😀'.repeat(180),long='Begin'+'中'.repeat(300)+'End';
  await writeFile(join(root,path),prefix+long+'\n'+prefix+'İMark'+'x'.repeat(400)+'\n'+prefix+' ΟΣ '+'x'.repeat(400));
  for(const [query,expected] of [[long,'Begin'+'中'.repeat(235)+'…'],['\u0307mark','İMark'],[' ος ',' ΟΣ ']] as const){
    const r=await call('file.search',{path,query});assert.ok(r.ok,r.content);assert.ok(r.content.includes(expected),r.content);
  }
});

test('搜索参数：跨行查询不可宣称无匹配，提示分行搜索后回读',async t=>{
  const {root,call}=await setup(t);const path='pairs.txt';
  for(const sep of ['\n','\r','\r\n']){
    const query='PRIVATE_ALPHA'+sep+'BETA';await writeFile(join(root,path),query);
    for(const target of [path,'.']){
      const r=await call('file.search',{path:target,query});
      assert.equal(r.ok,false,r.content);assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');
      assert.match(r.content,/单行/);assert.match(r.content,/file\.read/);assert.doesNotMatch(r.content,/PRIVATE_ALPHA|无匹配/);
    }
    assert.match((await call('file.search',{path,query:'BETA'})).content,/pairs.txt:2: BETA/);
  }
});

test('搜索参数：非法值不强转，空格和数字字符串按字面匹配',async t=>{
  const {root,call}=await setup(t);const path='terms.txt';await writeFile(join(root,path),'42\n  \ntrue\n');
  for(const query of [42,true,['42'],{toString(){return '42'}},'x\0','\ud800','\udfff']){
    const r=await call('file.search',{path,query});assert.equal(r.ok,false,r.content);assert.match(r.content,/query/);
  }
  assert.match((await call('file.search',{path,query:'42'})).content,/terms.txt:1: 42/);
  assert.match((await call('file.search',{path,query:'  '})).content,/terms.txt:2:/);
});

test('路径类型：拒绝误读或覆盖同名文件，不执行隐式转换',async t=>{
  const {root,call,changes,backupDir}=await setup(t);
  const target=join(root,'42');await writeFile(target,'KEEP');
  let conversions=0;
  for(const args of [{path:42},{path:['42']},{path:{toString(){conversions++;return '42'}}},Object.create({path:'42'})]){
    for(const name of ['file.read','file.write.overwrite']){
      args.content='BAD';const r=await call(name,args);
      assert.equal(r.ok,false,name);assert.doesNotMatch(r.content,/KEEP|42/);
      assert.equal(await readFile(target,'utf8'),'KEEP');
    }
  }
  assert.equal(conversions,0);assert.equal(changes.length,0);
  await assert.rejects(readdir(backupDir),{code:'ENOENT'});
  assert.equal((await call('file.read',{path:'42'})).content,'KEEP');
});

test('路径类型：各入口只取一次原始路径，发现工具不重复取值',async t=>{
  const {root,call,tools}=await setup(t);await writeFile(join(root,'42'),'ONLY_FIRST');
  let reads=0;
  const args=(first:string)=>{reads=0;return {get path(){return ++reads===1?first:'wrong'},query:'ONLY_FIRST'};};
  assert.equal(tools.resolveTarget(args('42')),join(root,'42'));assert.equal(reads,1);
  assert.equal((await tools.captureApprovalVersion('r','unique',args('42'))).state,'captured');assert.equal(reads,1);
  for(const name of ['file.list','file.search']){
    const result=await call(name,args('.'));assert.ok(result.ok,result.content);
    assert.match(result.content,/42/);assert.equal(reads,1,name);
  }
});

test('路径类型：取值异常不穿透路径保护或泄漏原生信息',async t=>{
  const {tools,call}=await setup(t);
  const args={get path():string{throw new Error('PRIVATE_PATH_DETAIL')}};
  const result=await call('file.read',args);
  assert.equal(result.errorCode,'VSH_E_FS_OUT_OF_ROOTS');
  const snap=await tools.captureApprovalVersion('r','throws',args);
  assert.equal(snap.state,'unreadable');
  assert.doesNotMatch(JSON.stringify([result,snap]),/PRIVATE_PATH_DETAIL/);
  assert.throws(()=>tools.resolveTarget(args),(e:unknown)=>e instanceof Error&&!e.message.includes('PRIVATE_PATH_DETAIL'));
});

test('路径类型：授权目标与快照均不能接受数字路径',async t=>{
  const {root,tools}=await setup(t);await writeFile(join(root,'42'),'KEEP');
  const snap=await tools.captureApprovalVersion('r','bad',{path:42});
  assert.equal(snap.state,'unreadable');assert.throws(()=>tools.resolveTarget({path:42}));
  assert.equal(tools.resolveTarget({path:'42'}),join(root,'42'));
  assert.equal((await tools.captureApprovalVersion('r','good',{path:'42'})).state,'captured');
});

for(const name of ['file.write.new','file.write.overwrite'])test(`正文单次取值：${name}`,async t=>{
  const {root,call,changes}=await setup(t);
  const path='single.ts',file=join(root,path);
  if(name.endsWith('overwrite'))await writeFile(file,'original');
  let reads=0;
  const r=await call(name,{path,get content(){return ++reads===1?'首值\r\n':'二次读取';}});
  assert.ok(r.ok,r.content);assert.equal(await readFile(file,'utf8'),'首值\r\n');
  assert.equal(reads,1);assert.equal(changes.length,1);
});

for(const key of ['oldText','newText'])test(`编辑拒绝继承字段：${key}`,async t=>{
  const {root,backupDir,changes}=await setup(t);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},e=>changes.push(e));
  const ctx={runId:'run',callId:'edit'},path='single.ts',file=join(root,path);
  await writeFile(file,'KEEP');
  const valid={path,oldText:'KEEP',newText:'RESULT'};
  let inheritedReads=0;
  const args=Object.assign(Object.create({[key]:Reflect.get(valid,key)}),valid);delete args[key];
  Object.defineProperty(Object.getPrototypeOf(args),key,{get(){inheritedReads++;return Reflect.get(valid,key);}});
  const call=(a:Record<string,unknown>)=>tools.execute('file.edit',a,ctx);
  await tools.captureApprovalVersion(ctx.runId,ctx.callId,args);
  const r=await call(args);assert.equal(inheritedReads,0);assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');assert.match(r.content,/oldText|newText/);
  assert.equal((await call(valid)).errorCode,'VSH_E_FS_VERSION_CONFLICT');
  assert.equal(await readFile(file,'utf8'),'KEEP');assert.equal(changes.length,0);
  await assert.rejects(readdir(backupDir),{code:'ENOENT'});
  await tools.captureApprovalVersion(ctx.runId,ctx.callId,valid);
  assert.ok((await call(valid)).ok);assert.equal(await readFile(file,'utf8'),'RESULT');
});

for(const name of ['file.write.new','file.write.overwrite']){
  test(`写入正文：${name} 拒绝缺参或非字符串，显式空串仍可用`,async t=>{
    const {root,backupDir,call,changes}=await setup(t);
    const path='target.ts',file=join(root,path),exists=name.endsWith('overwrite');
    if(exists)await writeFile(file,'KEEP_ME');
    const before=await readdir(root);
    for(const extra of [{},{content:null},{content:undefined},{content:false},{content:0},{content:['MARKER']},{content:{body:'MARKER'}}]){
      const result=await call(name,{path,...extra});
      assert.equal(result.ok,false,JSON.stringify(extra));assert.match(result.content,/content/);assert.doesNotMatch(result.content,/MARKER/);
      assert.deepEqual(await readdir(root),before);assert.equal(changes.length,0);
      if(exists)assert.equal(await readFile(file,'utf8'),'KEEP_ME');
      await assert.rejects(readdir(backupDir),{code:'ENOENT'});
    }
    const inherited=Object.assign(Object.create({content:'INHERITED'}),{path});
    assert.equal((await call(name,inherited)).ok,false);
    assert.equal(changes.length,0);
    const ok=await call(name,{path,content:''});assert.ok(ok.ok,ok.content);
    assert.equal(await readFile(file,'utf8'),'');assert.equal(changes.length,1);
  });
}

test('写入正文：覆盖参数失败消费快照，修正后不得复用同一批准',async t=>{
  const {root,backupDir,changes}=await setup(t);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},e=>changes.push(e));
  const ctx={runId:'run',callId:'overwrite'},path='target.ts',file=join(root,path);
  await writeFile(file,'KEEP');
  const call=(args:Record<string,unknown>)=>tools.execute('file.write.overwrite',args,ctx);
  const invalid={path,content:null},valid={path,content:'REPLACED'};
  await tools.captureApprovalVersion(ctx.runId,ctx.callId,invalid);
  const failed=await call(invalid);assert.equal(failed.errorCode,'VSH_E_TOOL_FAILED');assert.match(failed.content,/content/);
  assert.equal((await call(valid)).errorCode,'VSH_E_FS_VERSION_CONFLICT');
  assert.equal(await readFile(file,'utf8'),'KEEP');assert.equal(changes.length,0);
  await tools.captureApprovalVersion(ctx.runId,ctx.callId,valid);
  assert.ok((await call(valid)).ok);assert.equal(await readFile(file,'utf8'),'REPLACED');
  assert.equal(changes.length,1);
});

test('搜索：希腊词尾和词中 sigma 保持字面命中与原文位置',async t=>{
  const {root,call}=await setup(t,4096);
  const text='const ΑΣ = 1;\r\nconst ΟΣΑ = 2;\r'+'İ😀'.repeat(180)+'αΣ;\nς σ Σ';
  await writeFile(join(root,'sigma.ts'),text);
  for(const path of ['.','sigma.ts'])for(const [query,lines] of [['Σ',[1,2,3,4]],['ΟΣ',[2]],['ος',[2]],['ασ',[1,3]],['ς',[1,2,3,4]]] as const){
    const r=await call('file.search',{path,query});assert.ok(r.ok);
    assert.deepEqual([...r.content.matchAll(/sigma\.ts:(\d+):/g)].map(m=>Number(m[1])),lines,`${path}/${query}: ${r.content}`);
    if(lines.some(n=>n===3))assert.match(r.content,/αΣ;/);
    if(lines.some(n=>n===2))assert.match(r.content,/ΟΣΑ/);
  }
});

for(const phase of ['open','stat','read','close'] as const)for(const mode of ['全文','分页','单文件搜索','目录搜索','扫描直调'])test(`${mode==='全文'||mode==='分页'?'读取中取消':'搜索中取消'}：${phase}/${mode}`,async t=>{
  const {root,backupDir}=await setup(t);
  const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},()=>{});
  const path='cancel.ts',file=join(root,path),ctx={runId:'r',callId:'read'};
  await writeFile(file,'START');assert.ok((await tools.execute('file.read',{path},ctx)).ok);
  await writeFile(file,'PRIVATE\nSECOND');
  const real=fs.open,controller=new AbortController();let stats=0,reads=0,closes=0;
  try{
    fs.open=async(...params:Parameters<typeof fs.open>)=>{
      const h=await real(...params);
      if(String(params[0]).endsWith(path)){
        const read=h.read,close=h.close,stat=h.stat;
        if(phase==='open')controller.abort();
        h.stat=(async(...args:unknown[])=>{stats++;const info=await Reflect.apply(stat,h,args);if(phase==='stat')controller.abort();return info;}) as typeof stat;
        h.read=(async(...args:unknown[])=>{reads++;const r=await Reflect.apply(read,h,args);if(phase==='read')controller.abort();return r;}) as typeof read;
        h.close=async()=>{closes++;await close.call(h);if(phase==='close')controller.abort();};
      }
      return h;
    };syncBuiltinESMExports();
    const context={...ctx,signal:controller.signal};
    if(mode==='扫描直调'){
      await assert.rejects(scanSearch(root,'PRIVATE',{single:{abs:file,rel:path},signal:controller.signal,guard:async p=>p}),ScanCancelled);
    }else{
      const result=mode.endsWith('搜索')
        ?await tools.execute('file.search',{path:mode==='目录搜索'?'.':path,query:'PRIVATE'},context)
        :await tools.execute('file.read',mode==='分页'?{path,limit:1}:{path},context);
      assert.equal(result.errorCode,'VSH_E_ENGINE_CANCELLED');assert.doesNotMatch(JSON.stringify(result),/PRIVATE|SECOND/);
    }
    assert.ok(controller.signal.aborted);assert.equal(closes,1);
    assert.equal(stats,phase==='open'?0:1);
    if(phase==='read')assert.equal(reads,1);
    if(phase==='open'||phase==='stat')assert.equal(reads,0);
  }finally{fs.open=real;syncBuiltinESMExports();}
  assert.equal((await tools.captureApprovalVersion('r','next',{path})).state,'readChanged');
  assert.ok((await tools.execute('file.read',{path},ctx)).ok);
  assert.equal((await tools.captureApprovalVersion('r','retry',{path})).state,'captured');
});

test('定位：按行读取保留中文、空行和 CRLF，越界不退回全文',async t=>{
  const {root,call,tools}=await setup(t,512);
  const path='page.ts';
  const src='// before\r\n// 中文😀\r\n\r\n// after';
  await writeFile(join(root,path),src);
  assert.equal((await call('file.read',{path})).content,src);
  const page=await call('file.read',{path,offset:2,limit:2});
  assert.ok(page.ok); assert.ok(page.content.includes('// 中文😀\r\n\r\n'));
  assert.doesNotMatch(page.content,/before|after/); assert.match(page.content,/offset\D{0,6}4/);
  const last=await call('file.read',{path,offset:4});
  assert.ok(last.ok); assert.match(last.content,/after/); assert.doesNotMatch(last.content,/中文/);
  assert.match(last.content,/末尾|结尾|结束|EOF/);
  let starts=0,counts=0;
  const stable=await call('file.read',{path,get offset(){return ++starts===1?2:1},get limit(){return ++counts===1?1:4}});
  assert.deepEqual([starts,counts],[1,1]);assert.equal(stable.content,'第 2-2 行 / 共 4 行，下一页 offset=3\n// 中文😀\r\n');
  for(const invalid of [{limit:Number.MAX_SAFE_INTEGER+1},{limit:true},{offset:'2'},{offset:0},{offset:-2},{offset:1.5},{offset:5},{limit:0},{limit:'1'},{offset:null},{limit:Infinity}]){
    const result=await call('file.read',{path,...invalid});
    assert.ok(!result.ok,JSON.stringify(invalid));assert.doesNotMatch(result.content,/before|after/);
  }
  await writeFile(join(root,path),'ok\n'+'x'.repeat(512));
  assert.equal((await call('file.read',{path})).ok,false);
  const small=await call('file.read',{path,offset:1,limit:1});assert.ok(small.ok);assert.ok(small.content.endsWith('ok\n'));assert.ok(!small.content.includes('xxxx'));
});

test('发现：子目录搜索结果可直接读，隐藏、凭据、暂存、越界链接和大文件不泄漏',async t=>{
  const {root,base,call}=await setup(t,512);
  for(const dir of ['node_modules','.git','dist']) await mkdir(join(root,dir));
  for(const file of ['.env','secret.txt','test.pem','file.bak','test.ts.vsh-tmp-abc','node_modules/a','.git/a','dist/a']) await writeFile(join(root,file),'a+b forbidden');
  await writeFile(join(base,'outside'),'a+b forbidden');
  await symlink(base,join(root,'link'),'junction');
  await writeFile(join(root,'big.ts'),'a+b forbidden'+'x'.repeat(510));
  await writeFile(join(root,'binary'),'a+b forbidden\x00');
  await writeFile(join(root,'src','x.ts'),'aaab\r\n'+'x'.repeat(240)+'a+b');
  const list=await call('file.list',{path:'.'});
  assert.ok(list.ok); assert.match(list.content,/src\//); assert.doesNotMatch(list.content,/secret\.txt|test\.pem|test\.ts|file\.bak|link\/|x\.ts/);
  for(const path of ['.','src']) {
    const result=await call('file.search',{path,query:'a+b'});
    assert.ok(result.ok); assert.match(result.content,/src\/x\.ts:2:.*a\+b/); assert.doesNotMatch(result.content,/forbidden|:1:/); assert.ok(!result.content.includes(root));
  }
  for(const name of ['file.list','file.search']) {
    assert.equal((await call(name,{path:'..',query:'a+b'})).ok,false);
    assert.equal((await call(name,{path:'.',query:'a+b'},AbortSignal.abort())).errorCode,'VSH_E_ENGINE_CANCELLED');
  }
});

test('精搜：指定单文件只搜该文件，行号可直接回读，目录截断后仍可定位',async t=>{
  const {root,call,tools}=await setup(t);
  const path='src/精确.ts',query='x+y';
  await writeFile(join(root,path),'xy\rskip\r\nX+Y 目标\n');
  await writeFile(join(root,'src','noise.ts'),('x+y 噪声'+'甲'.repeat(180)+'\n').repeat(80));
  assert.match((await call('file.search',{path:'src',query})).content,/截断|上限/);
  const hit=await call('file.search',{path,query});
  assert.equal(hit.content,'src/精确.ts:3: X+Y 目标');
  assert.ok(hit.ok);assert.match(tools.descriptors().find(x=>x.name==='file.search')!.description,/文件/);
  assert.match((await call('file.read',{path,offset:3,limit:1})).content,/X\+Y 目标/);
  const miss=await call('file.search',{path,query:'噪声'});
  assert.ok(miss.ok);assert.match(miss.content,/无匹配/);
  const clipped=await call('file.search',{path:'src/noise.ts',query});
  assert.ok(clipped.ok && Buffer.byteLength(clipped.content)<=16384);assert.match(clipped.content,/截断|上限/);
  assert.equal((await call('file.search',{path,query},AbortSignal.abort())).errorCode,'VSH_E_ENGINE_CANCELLED');
});

for(const name of ['file.search','file.list']) for(const kind of ['junction','excluded']) {
  test(`目录入口：${name} 不因显式指定 ${kind} 而放开枚举边界`,async t=>{
    const {root}=await setup(t);
    const backupDir=join(root,'copies');
    const tools=new FileTools({roots:[root],backupDir},()=>assert.fail());
    const call=(path:string)=>tools.execute(name,{path,query:'PROBE_VALUE'},{runId:'entry',callId:'entry'});
    const seed=async (dir:string)=>{
      await mkdir(join(root,dir),{recursive:true});
      await writeFile(join(root,dir,'probe_entry.ts'),'PROBE_VALUE');
    };
    await seed('src/actual/child');
    const baseline=await call('src/actual/child');
    assert.ok(baseline.ok);assert.match(baseline.content,/probe_entry\.ts/);
    if(name==='file.search')assert.match(baseline.content,/src\/actual\/child\/probe_entry\.ts:1: PROBE_VALUE/);
    const paths:string[]=[];
    if(kind==='junction'){
      await mkdir(join(root,'alias')); // 同名普通目录，防止只检查根下同名段
      await symlink(join(root,'src/actual'),join(root,'src/alias'),'junction');
      paths.push('src/alias/child',join(root,'src/alias/child'),'src/alias');
    }else{
      for(const parent of ['.private','node_modules','dist','src/old.bak','copies']){
        await seed(`${parent}/child`);paths.push(parent,`${parent}/child`);
      }
      if(process.platform==='win32')paths.push('NODE_MODULES/child','DIST/child','COPIES/child');
    }
    for(const path of paths){
      const r=await call(path);
      assert.equal(r.ok,false,`${path}: ${r.content}`);
      assert.doesNotMatch(r.content+' '+r.summary,/probe_entry|PROBE_VALUE/);
    }
    assert.ok((await call('.')).ok);
  });
}

test('目录入口：允许根按自身起算，构建目录大小写不改变 Windows 枚举策略',async t=>{
  const {base,backupDir}=await setup(t);
  const own=join(base,'.workspace');
  await mkdir(join(own,'DiSt'),{recursive:true});
  await writeFile(join(own,'DiSt','output.ts'),'needle HIDDEN_BUILD');
  await writeFile(join(own,'visible.ts'),'needle VISIBLE');
  const tools=new FileTools({roots:[own],backupDir},()=>assert.fail());
  for(const name of ['file.list','file.search']){
    const call=(path:string,signal=new AbortController().signal)=>tools.execute(name,{path,query:'needle'},{runId:'own',callId:name,signal});
    for(const path of ['.',own]){
      const result=await call(path);assert.ok(result.ok);assert.match(result.content,/visible\.ts/);
      if(process.platform==='win32')assert.doesNotMatch(result.content,/DiSt|HIDDEN_BUILD/);
    }
    assert.equal((await call('DiSt',AbortSignal.abort())).errorCode,'VSH_E_ENGINE_CANCELLED');
  }
});

test('目录入口：模拟 realpath 别名指向排除目录，枚举之前即拒绝',async t=>{
  const {root,call}=await setup(t);
  const alias=join(root,'alias'),blocked=join(root,'.private');
  await mkdir(alias);await mkdir(blocked);await writeFile(join(blocked,'probe.ts'),'SECRET_PROBE');
  const real=fs.realpath,open=fs.opendir;
  let redirects=0,opens=0;
  try{
    fs.realpath=((p,...opts)=>{
      if(p===alias){redirects++;return Promise.resolve(blocked);}
      return Reflect.apply(real,fs,[p,...opts]);
    }) as typeof real;
    fs.opendir=((p,...opts)=>{opens++;return Reflect.apply(open,fs,[p,...opts]);}) as typeof open;
    syncBuiltinESMExports();
    for(const name of ['file.list','file.search']){
      const r=await call(name,{path:'alias',query:'SECRET_PROBE'});
      assert.equal(r.ok,false,r.content);assert.doesNotMatch(r.content,/SECRET_PROBE|probe\.ts/);
    }
    assert.ok(redirects>=2);assert.equal(opens,0);
  }finally{fs.realpath=real;fs.opendir=open;syncBuiltinESMExports();}
});

test('精搜：空目录和未扫描文件不可混淆',async t=>{
  const {root,call}=await setup(t);
  const empty=await call('file.search',{path:'src',query:'abc'});
  assert.match(empty.content,/无匹配.*0 个文件/);
  await writeFile(join(root,'src','raw.bin'),Buffer.of(0));
  const skipped=await call('file.search',{path:'src/raw.bin',query:'abc'});
  assert.doesNotMatch(skipped.content,/无匹配/);
  assert.match(skipped.content,/二进制/);
  assert.equal(skipped.content.split('二进制').length,2);
});

test('精搜：内部链接和配置的非隐藏备份目录不可直搜',async t=>{
  const {root}=await setup(t);
  const backupDir=join(root,'copies');await mkdir(backupDir);
  const tools=new FileTools({roots:[root],backupDir},()=>assert.fail());
  const query='MARK_INTERNAL';
  await writeFile(join(backupDir,'copy.ts'),query);await writeFile(join(root,'src','real.ts'),query);
  await symlink(join(root,'src'),join(root,'alias'),'junction');
  await mkdir(join(root,'src','nested'));
  await writeFile(join(root,'src','nested','x.ts'),query);
  const deep=await tools.execute('file.search',{path:'src/nested/x.ts',query},{runId:'focus',callId:'deep'});
  assert.equal(deep.content,'src/nested/x.ts:1: '+query);
  await mkdir(join(root,'decoy'));await symlink(join(root,'src','nested'),join(root,'src','decoy'),'junction');
  for(const path of ['copies/copy.ts','alias/real.ts','src/decoy/x.ts']){
    const result=await tools.execute('file.search',{path,query},{runId:'focus',callId:path});
    assert.ok(!result.content.includes(query),path);
    assert.ok(!result.ok || /跳过|提示/.test(result.content));
  }
});

test('精搜：指定文件不绕过目录排除和内容限制',async t=>{
  const {root,base,call}=await setup(t,64);
  const query='FORBIDDEN';
  for(const path of ['.hidden/a.ts','node_modules/a.ts','dist/a.ts','src/.private.ts','src/key.pem','src/a.ts.vsh-tmp-ab','src/b.bak','src/bin','src/big','src/invalid']){
    const full=join(root,path);await mkdir(dirname(full),{recursive:true});
    await writeFile(full,Buffer.concat([Buffer.from(query),path.endsWith('bin')?Buffer.of(0):path.endsWith('big')?Buffer.alloc(65,97):path.endsWith('invalid')?Buffer.of(255):Buffer.alloc(0)]));
    const r=await call('file.search',{path,query});
    assert.ok(!r.ok || /跳过|提示|上限/.test(r.content),path);assert.ok(!r.content.includes(query),path);
  }
  await writeFile(join(base,'outside.ts'),query);await symlink(base,join(root,'redirect'),'junction');
  assert.equal((await call('file.search',{path:'redirect/outside.ts',query})).ok,false);
});

for(const [cause,data] of [['不可读',Buffer.from([255,254,255])],['超大文件','a'.repeat(65537)]] as const)test(`文件覆盖：${cause}与默认排除分开报告`,async t=>{
  const {root,call}=await setup(t),search=(path='src')=>call('file.search',{path,query:'needle'});
  await writeFile(join(root,'src','.hidden'),'needle');await writeFile(join(root,'src','obj.bin'),'needle\0');
  const normal=await search();assert.match(normal.content,/^无匹配/);assert.doesNotMatch(normal.content+normal.summary,/结果不完整/);
  await writeFile(join(root,'src','lost.ts'),data);
  const single=await search('src/lost.ts');assert.match(single.content,/目标文件未扫描/);assert.doesNotMatch(single.content,/无匹配/);
  for(const n of [0,1,51]){
    await writeFile(join(root,'src','stable.ts'),'needle\n'.repeat(n));
    const r=await search();assert.ok(r.ok);assert.ok(r.content.includes(cause+' 1'),r.content);
    if(!n)assert.match(r.content,/^已扫描范围内无匹配/);
    assert.match(r.content,/部分文件未扫描，结果不完整/);assert.equal(r.content.includes('结果上限'),n>50);
    assert.ok(r.summary?.endsWith(`已展示 ${Math.min(n,50)} 条，结果不完整`));
  }
  await writeFile(join(root,'src','lost.ts'),'needle');await writeFile(join(root,'src','stable.ts'),'other');
  const recovered=await search();assert.match(recovered.content,/lost\.ts:1: needle/);assert.doesNotMatch(recovered.content+recovered.summary,/结果不完整/);
});

test('搜索：中文输出按字节封顶、显示截断；仅有超限文件时不能静默报无匹配',async t=>{
  const {root,call}=await setup(t);
  await writeFile(join(root,'big'),'a'.repeat(65537));
  assert.match((await call('file.search',{path:'.',query:'a'})).content,/跳过|提示|上限/);
  await writeFile(join(root,'many'),('查'.repeat(199)+'\n').repeat(80));
  const out=await call('file.search',{path:'.',query:'查'});
  assert.ok(out.ok); assert.ok(Buffer.byteLength(out.content)<=16384); assert.match(out.content,/截断|不完整|上限/);
});

test('编辑：仅换行不一致时给出可回读范围，不代替用户批准修正',async t=>{
  const {root,backupDir,changes,call}=await setup(t);
  const path='source.ts',file=join(root,path);
  for(const [actual,expected] of [['\r\n','\n'],['\r','\r\n'],['\n','\r'],['\r\n','\r']] as const){
    const text=`\uFEFF// 私密\r\n\rconst PRIVATE = 1;${actual}下一行${actual}尾行`;
    await writeFile(file,text);
    const r=await call('file.edit',{path,oldText:`PRIVATE = 1;${expected}下一行${expected}尾行`,newText:'NEW_PRIVATE'});
    assert.ok(!r.ok);assert.match(r.content,/offset=3\b.*limit=3\b/);assert.match(r.content,/换行/);
    assert.doesNotMatch(r.content+' '+r.summary,/PRIVATE|私密|下一行|尾行/);
    assert.equal(await readFile(file,'utf8'),text);
  }
  assert.equal(changes.length,0);assert.deepEqual(await readdir(backupDir).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw e;return [];}),[]);
});

test('编辑：候选末尾换行归本行，中间空行保留，换行起始按上一行定位',async t=>{
  const {root,call}=await setup(t);
  const path='eol.ts',text='// 😀\r\nA\r\n\r\nB\r\nC';
  await writeFile(join(root,path),text);
  for(const [oldText,offset,limit] of [['A\n\nB\n',2,3],['\nA\n',1,2],['\n\nB',2,3],['A\n',2,1]] as const){
    const r=await call('file.edit',{path,oldText,newText:'X'});
    assert.ok(!r.ok);assert.ok(r.content.includes(`offset=${offset} limit=${limit}`),r.content);
  }
  assert.equal(await readFile(join(root,path),'utf8'),text);
});

for(const [label,text,oldText,cols] of [
  ['重叠','PRIVATE\n  aaaa','aa',[3,4]],
  ['代理对','PRIVATE\r\n😀x😀x','x',[3,6]],
  ['制表符','PRIVATE\r\t中中','中',[2,3]],
  ['首行BOM','\uFEFFa a PRIVATE','a',[1,3]],
] as const)test(`编辑同行消歧：${label}`,async t=>{
  const {root,call,changes,backupDir}=await setup(t),path='sample.ts',file=join(root,path),line=label==='首行BOM'?1:2;
  await writeFile(file,text);
  const r=await call('file.edit',{path,oldText,newText:'CHANGED'});
  assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');assert.doesNotMatch(r.content,/PRIVATE|CHANGED/);
  assert.ok(r.content.includes(`第 ${line} 行第 ${cols[0]}、${cols[1]} 列`),r.content);
  assert.match(r.content,/前两处.*UTF-16.*不计文件头 BOM.*重新批准/);assert.ok(r.content.includes(`file.read offset=${line} limit=1`));
  assert.equal(await readFile(file,'utf8'),text);assert.equal(changes.length,0);await assert.rejects(readdir(backupDir),{code:'ENOENT'});
});

for(const mirror of [true,false])test(`BOM 消歧：首行原样重用，内部同文=${mirror}`,async t=>{
  const {root,call,changes,backupDir}=await setup(t),path='sample.ts',file=join(root,path);
  const first='\uFEFF// PRIVATE 17\r\n',text=first+'// anchor\n'+(mirror?first:'');await writeFile(file,text);
  const page=await call('file.read',{path,offset:1,limit:1});const oldText=page.content.slice(page.content.indexOf('\n')+1);assert.equal(oldText,first);
  const r=await call('file.edit',{path,oldText,newText:oldText.replace('17','18')});
  assert.equal(await readFile(file,'utf8'),text);assert.equal(changes.length,0);await assert.rejects(readdir(backupDir),{code:'ENOENT'});
  assert.equal(r.errorCode,'VSH_E_TOOL_FAILED');assert.match(r.content,/文件头 BOM.*file\.read offset=1.*重新批准/);assert.doesNotMatch(r.content,/PRIVATE/);
  const unique=first.slice(1)+'// anchor';assert.ok((await call('file.edit',{path,oldText:unique,newText:unique.replace('17','18')})).ok);
  assert.equal(await readFile(file,'utf8'),text.replace('17','18'));assert.equal(changes.length,1);
});

test('BOM 消歧：只选标记不能误删正文中的第二个标记',async t=>{
  const {root,call,changes}=await setup(t),path='double.txt',file=join(root,path),text='\uFEFF\uFEFF正文';await writeFile(file,text);
  const r=await call('file.edit',{path,oldText:'\uFEFF',newText:''});assert.equal(r.ok,false);assert.match(r.content,/文件头 BOM/);
  assert.equal(await readFile(file,'utf8'),text);assert.equal(changes.length,0);
  assert.ok((await call('file.edit',{path,oldText:'\uFEFF正文',newText:'正文'})).ok);assert.equal(await readFile(file,'utf8'),'\uFEFF正文');
});

test('BOM 消歧：仅内部 U+FEFF 精确命中仍可编辑',async t=>{
  const {root,call}=await setup(t),path='sample.ts',file=join(root,path);
  await writeFile(file,'\uFEFFHEAD\n\uFEFFBODY');assert.ok((await call('file.edit',{path,oldText:'\uFEFFBODY',newText:'new'})).ok);
  assert.equal(await readFile(file,'utf8'),'\uFEFFHEAD\nnew');
});

test('编辑同行消歧：按提示重读、扩展上下文后仅改目标',async t=>{
  const {root,call,changes}=await setup(t),path='pair.ts',file=join(root,path);
  const initial='// config\r\nconst pair = {left: 17, right: 17};\r\n';await writeFile(file,initial);
  const miss=await call('file.edit',{path,oldText:'17',newText:'18'});
  const hint=/file.read offset=(\d+) limit=(\d+)/.exec(miss.content);assert.ok(hint,miss.content);
  const page=await call('file.read',{path,offset:Number(hint[1]),limit:Number(hint[2])});
  assert.ok(page.content.endsWith(initial.split('\n')[1]+'\n'));assert.equal(changes.length,0);
  assert.ok((await call('file.edit',{path,oldText:'right: 17',newText:'right: 18'})).ok);
  assert.equal(await readFile(file,'utf8'),initial.replace('right: 17','right: 18'));assert.equal(changes.length,1);
});

for(const [label,part,sep,count] of [
  ['单行','17','\n',1],['多行','config:\r\n  jobs: 17','\r',2],['尾换行','17\r\n','',1],['混合','A\rB\n17\r\n','',3],
] as const)test(`异行消歧：${label}按两段提示重读并改第二处`,async t=>{
  const {root,call,changes}=await setup(t),path='pair.txt',file=join(root,path);
  const gap='PRIVATE\n'.repeat(250),left='left: '+part+sep,right='right: '+part+sep;
  const initial='\uFEFF'+left+gap+right+'third: '+part+sep;await writeFile(file,initial);
  const r=await call('file.edit',{path,oldText:part,newText:'PRIVATE_NEW'});
  assert.equal(r.ok,false);assert.equal(changes.length,0);assert.equal(await readFile(file,'utf8'),initial);
  assert.match(r.content,/前两处.*重新批准/);assert.doesNotMatch(r.content,/PRIVATE|left|right|third/);
  const ranges=Array.from(r.content.matchAll(/file\.read offset=(\d+) limit=(\d+)/g),m=>[Number(m[1]),Number(m[2])] as const);
  assert.deepEqual(ranges,[[1,count],[251+count,count]]);
  const pages=[];for(const [offset,limit] of ranges){const page=await call('file.read',{path,offset,limit});assert.ok(page.ok);pages.push(page.content.slice(page.content.indexOf('\n')+1));}
  assert.deepEqual(pages,['\uFEFF'+left,right]);const oldText=pages[1]!,newText=oldText.replace('17','18');
  assert.ok((await call('file.edit',{path,oldText,newText})).ok);assert.equal(changes.length,1);
  assert.equal(await readFile(file,'utf8'),initial.replace(right,newText));
});

test('异行消歧：跨行重叠且第二段恰到无换行 EOF',async t=>{
  const {root,call,changes}=await setup(t),path='overlap.txt';await writeFile(join(root,path),'A\r\nA\r\nA');
  const r=await call('file.edit',{path,oldText:'A\r\nA',newText:'B'});
  assert.equal(r.ok,false);assert.match(r.content,/file\.read offset=1 limit=2.*file\.read offset=2 limit=2/);
  assert.equal(changes.length,0);
});

test('编辑同行消歧：不同起始行仍按行提示',async t=>{
  const {root,call}=await setup(t),path='two.ts';await writeFile(join(root,path),'key\r\nPRIVATE\rkey');
  const r=await call('file.edit',{path,oldText:'key',newText:'v'});
  assert.equal(r.ok,false);assert.match(r.content,/第 1、3 行/);assert.doesNotMatch(r.content,/PRIVATE|UTF-16/);
});

test('编辑：换行候选不得掩盖重复、空白差异或真实唯一命中',async t=>{
  const {root,call}=await setup(t);
  const path='source.ts',file=join(root,path);
  const edit=(oldText:string)=>call('file.edit',{path,oldText,newText:'DONE'});
  await writeFile(file,'A\r\nA\rA');
  for(const needle of ['A\nA','A \nA','a\nA','MISSING\nA']){
    const r=await edit(needle);assert.ok(!r.ok);assert.doesNotMatch(r.content,/offset=|limit=/);
  }
  assert.equal(await readFile(file,'utf8'),'A\r\nA\rA');
  assert.ok((await edit('A\rA')).ok);assert.equal(await readFile(file,'utf8'),'A\r\nDONE');
});

test('编辑：保留 BOM、换行与替换元字符，备份逐字一致，可删除',async t=>{
  const {root,backupDir,changes,tools,call}=await setup(t);
  assert.equal(tools.descriptors().find(x=>x.name==='file.edit')?.capability,'file.write.overwrite');
  const path='source.ts', file=join(root,path), original='\uFEFF// 中文\r\nlet x = 1;\r\n';
  await writeFile(file,original);
  const result=await call('file.edit',{path,oldText:'1',newText:'"$&$1"'});
  assert.ok(result.ok,result.content);
  assert.equal(await readFile(file,'utf8'),'\uFEFF// 中文\r\nlet x = "$&$1";\r\n');
  const backups=await readdir(join(backupDir,'run')); assert.equal(backups.length,1);
  assert.equal(await readFile(join(backupDir,'run',backups[0]!),'utf8'),original);
  assert.ok((await call('file.edit',{path,oldText:'// 中文\r\n',newText:''})).ok);
  assert.equal(await readFile(file,'utf8'),'\uFEFFlet x = "$&$1";\r\n');
  assert.deepEqual(changes.map(x=>[x.kind,x.recoverable]),[['replaced',true],['replaced',true]]);
});

test('编辑：歧义、无变化、非文本、超限及取消均不改盘；日志摘要不泄漏',async t=>{
  const {root,call,changes}=await setup(t,12);
  const path='x', file=join(root,path);
  for(const [data,oldText,newText] of [['aaa','aa','b'],['a a','a','b'],['a','','b'],['a','b','c'],['a','a','a'],['a\0','a','b'],['a'.repeat(13),'a'.repeat(13),'b'],[Buffer.from([97,255]),'a','b']] as const){
    await writeFile(file,data); const result=await call('file.edit',{path,oldText,newText});
    assert.equal(result.ok,false,String(data)); assert.deepEqual(await readFile(file),Buffer.from(data));
  }
  await writeFile(file,'a');
  assert.equal((await call('file.edit',{path,oldText:'a',newText:'b'},AbortSignal.abort())).ok,false);
  assert.equal(await readFile(file,'utf8'),'a'); assert.equal(changes.length,0);
  assert.doesNotMatch(summarize({path,oldText:'MARK1',newText:'MARK2',query:'MARK3'}),/MARK/);
});
