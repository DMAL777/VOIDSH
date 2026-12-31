import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,stat,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {FileTools} from '../apps/host/src/file-tools.ts';
for(const issue of ['parallel','directory','backup'])test('项目压力 '+issue,async t=>{
 const base=await mkdtemp(join(tmpdir(),'batch-fault-'));t.after(async()=>{if(dirname(base)===tmpdir()&&base.startsWith(join(tmpdir(),'batch-fault-')))await rm(base,{recursive:true,force:true});});
 const root=join(base,'root'),backupDir=join(base,'bad');await mkdir(root);await writeFile(backupDir,'block');
 const tools=new FileTools({roots:[root],backupDir,requireApprovalSnapshots:true},()=>{});
 const call=(name:string,path:string)=>tools.execute('file.'+name,{path,content:'abc'},{runId:'r',callId:path,signal:new AbortController().signal});
 if(issue==='parallel'){
  const rs=await Promise.all(Array.from({length:132},(_,i)=>call('write.new','x'+i)));
  assert.equal(rs.filter(r=>r.ok).length,128);assert.equal(rs.filter(r=>!r.ok&&r.content.includes('128')).length,4);return;
 }
 for(let i=0;i<(issue==='backup'?127:128);i++){await writeFile(join(root,'x'+i),'old');assert.ok((await call('read','x'+i)).ok);}
 if(issue==='directory'){
  assert.equal((await call('write.new','left/a')).ok,false);await assert.rejects(stat(join(root,'left')),{code:'ENOENT'});return;
 }
 await writeFile(join(root,'existing'),'old');await writeFile(join(root,'fresh'),'new');
 assert.equal((await tools.captureApprovalVersion('r','existing',{path:'existing'})).state,'captured');
 assert.equal((await call('write.overwrite','existing')).ok,false);assert.equal(await readFile(join(root,'existing'),'utf8'),'old');assert.ok((await call('read','fresh')).ok);
});
for(const scenario of ['create','edit','overwrite','case-page','case-check','case-approval','case-sensitive','large','type','project'])test('项目验收 '+scenario,async t=>{
 const base=await mkdtemp(join(tmpdir(),'void-batch-'));t.after(async()=>{if(dirname(base)===tmpdir()&&base.startsWith(join(tmpdir(),'void-batch-')))await rm(base,{recursive:true,force:true});});
 const root=join(base,'app');await mkdir(join(root,'src'),{recursive:true});const changes:string[]=[];
 const tools=new FileTools({roots:[root],backupDir:join(base,'backup'),requireApprovalSnapshots:true},e=>changes.push(e.kind));
 const path='src/Quota.ts',alias='src/quota.ts',file=join(root,path),code='export const quota = 8;\n',ctx={runId:'batch',callId:'test',signal:new AbortController().signal};
 const call=(name:string,args:Record<string,unknown>={path})=>tools.execute('file.'+name,args,ctx);
 const change=async(name:string,args:Record<string,unknown>)=>{if(name!=='write.new')assert.equal((await tools.captureApprovalVersion(ctx.runId,ctx.callId,args)).state,'captured');const r=await call(name,args);assert.ok(r.ok,r.content);};
 if(scenario!=='create')await writeFile(file,code);
 if(scenario==='project'){
  await writeFile(join(root,'config.json'),'{"quota":8}');assert.match((await call('search',{path:'.',query:'quota'})).content,/Quota.ts/);
  for(const p of [path,'config.json']){assert.ok((await call('read',{path:p})).ok);await change('edit',{path:p,oldText:'8',newText:'9'});assert.ok((await call('check',{path:p})).ok);}
  assert.equal(await readFile(file,'utf8'),code.replace('8','9'));assert.equal(JSON.parse(await readFile(join(root,'config.json'),'utf8')).quota,9);assert.equal(changes.length,2);return;
 }
 if(scenario==='type'){await writeFile(file,'export const quota: number = "wrong";');const r=await call('check');assert.ok(r.ok);assert.match(r.content,/不查类型/);return;}
 if(scenario==='large'){await writeFile(file,'//'.padEnd(70000)+'\n'+code);const r=await call('read',{path,offset:2,limit:1});assert.ok(r.ok,r.content);assert.ok(r.content.includes(code.trim()));assert.equal((await call('read')).ok,false);await writeFile(file,'//X'.padEnd(70000)+'\n'+code);assert.equal((await call('read',{path,offset:2,limit:1})).errorCode,'VSH_E_FS_VERSION_CONFLICT');return;}
 if(scenario.startsWith('case')){
  if(scenario==='case-sensitive'){await writeFile(join(root,alias),'export const quota = 2;');if((await stat(file)).ino===(await stat(join(root,alias))).ino)return t.skip('该卷无大小写独立文件');assert.ok((await call('read')).ok);assert.ok((await call('check',{path:alias})).ok);return;}
  if(!(await stat(join(root,alias)).catch(()=>null)))return t.skip('大小写敏感');assert.ok((await call('read')).ok);await writeFile(file,code.replace('8','7'));
  if(scenario==='case-approval'){assert.equal((await tools.captureApprovalVersion('batch','next',{path:alias})).state,'readChanged');return;}
  const result=scenario==='case-page'?await call('read',{path:alias,offset:1,limit:1}):await call('check',{path:alias});assert.equal(result.errorCode,'VSH_E_FS_VERSION_CONFLICT');return;
 }
 if(scenario==='edit')await change('edit',{path,oldText:'8',newText:'9'});else await change('write.'+(scenario==='create'?'new':'overwrite'),{path,content:code.replace('8','9')});
 assert.equal(await readFile(file,'utf8'),code.replace('8','9'));await writeFile(file,code.replace('8','7'));const r=await call('check');assert.equal(r.errorCode,'VSH_E_FS_VERSION_CONFLICT',r.content);
});
