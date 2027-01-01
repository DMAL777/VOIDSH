// 使用独立临时项目；仅采集，不作为验收脚本。
import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';import {tmpdir} from 'node:os';import {join,dirname} from 'node:path';import {FileTools} from '../apps/host/src/builtins/services/file-tools.ts';
const base=await fs.mkdtemp(join(tmpdir(),'void-discovery-')),root=join(base,'app');await fs.mkdir(root);
const orig=fs.link;
const tools=new FileTools({roots:[root],backupDir:join(base,'backup'),requireApprovalSnapshots:true},()=>{});
const call=(runId,callId,name,path,args={})=>tools.execute('file.'+name,{path,...args},{runId,callId,signal:new AbortController().signal});
const create=(r,id,p)=>call(r,id,'write.new',p,{content:'[1]'});
const gate=()=>{let open;const wait=new Promise(r=>{open=r});return {wait,open}};
try{
 const a=gate(),b=gate(),c=gate(),d=gate();let n=0;
 fs.link=async(x,y)=>{if(y===join(root,'race.json')){if(++n===1){a.open();await b.wait;throw Object.assign(Error('synthetic'),{code:'EACCES'})}c.open();await d.wait;}return orig(x,y)};syncBuiltinESMExports();
 for(let i=0;i<127;i++){const p=`${i}.json`;await fs.writeFile(join(root,p),'{}');if(!(await call('r',p,'read',p)).ok)throw Error('setup')}
 const first=create('r','one','race.json');await a.wait;const second=create('r','two','race.json');await Promise.race([c.wait,second]);b.open();await first;const other=await create('r','other','other.json');d.open();const result=await second;console.log('同路径首写失败后，成功占用文件数',127+Number(other.ok)+Number(result.ok));
 fs.link=async(x,y)=>{await orig(x,y);if(y===join(root,'late.json'))tools.discardApprovalVersions('late')};syncBuiltinESMExports();
 await create('late','late','late.json');await fs.writeFile(join(root,'late.json'),'[2]');console.log('清理后迟到绑定，下次同ID复查', (await call('late','after','check','late.json')).errorCode??'OK');
 fs.link=orig;syncBuiltinESMExports();
 for(const [p,s] of [['package.json','{"name":"demo"}'],['main.ts','import {missing} from "./absent";\nexport const x:number="bad";'],['view.tsx','export default () => <span/>'],['index.js','export const count=1;'],['tsconfig.json','{\n// comment\n"compilerOptions":{}\n}'],['data.json','{"a":1,"a":2}'],['big.ts','//'.padEnd(68000)+'\nexport const target=1;']]){
 await fs.writeFile(join(root,p),s);const r=await call('matrix',p,'check',p);console.log(p,r.ok,r.content.slice(0,110));}
 const e=await call('matrix','search','search','big.ts',{query:'target'});console.log('大文件检索',e.content.slice(0,160));
}finally{fs.link=orig;syncBuiltinESMExports();if(dirname(base)===tmpdir()&&base.startsWith(join(tmpdir(),'void-discovery-')))await fs.rm(base,{recursive:true,force:true})}
