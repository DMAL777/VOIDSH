import {isTerminal,type ChatMessage,type HttpResponses} from '@voidsh/contracts';
import type {VshRuntime} from './runtime.ts';
const text=(m:ChatMessage)=>m.content.map(b=>b.type==='text'?b.text:'').join('');
export async function historyActions(rt:VshRuntime,id:string,body?:Record<string,unknown>):Promise<HttpResponses['actions']|undefined>{
  const db=rt.sessions;
  const snapshot=await rt.sessionSnapshot(id);
  if(!snapshot) return;
  const {messages,runs}=snapshot;
  const idle=runs.every(r=>isTerminal(r.status));
  const questions=messages.filter(m=>m.role==='user'&&!m.addition&&text(m).trim());
  const last=runs.at(-1);
  const failed=last?.status==='failed'&&questions.find(m=>m.runId===last.runId);
  const eligible=idle && failed && failed.content.every(b=>b.type==='text') && !messages.some(m=>m.runId===last?.runId&&m.addition);
  if(!body){
    const links=db.branchLinks?.()??[];
    const family=new Set([id]);
    const adjacent=new Map<string,string[]>();
    for(const {id:child,parent} of links) if(parent){
      for(const [a,b] of [[child,parent],[parent,child]] as const){const list=adjacent.get(a)??[];list.push(b);adjacent.set(a,list);}
    }
    for(const node of family) for(const other of adjacent.get(node)??[]) family.add(other);
    const parents=new Map(links.map(r=>[r.id,r.parent]));
    return {branches:[...family].map(id=>({id,parent:parents.get(id)??null})),choices:idle?questions.map(m=>({messageId:m.id,preview:text(m).slice(0,120)})):[],
      retry:eligible&&last&&failed&&db.retryResult?.(last.runId)===undefined?{runId:last.runId,preview:text(failed).slice(0,160),tools:last.events.filter(e=>e.event.type==='tool_requested').length,changes:last.events.filter(e=>e.event.type==='file_change').length}:null};
  }
  if(body.action==='retry' && body.confirmed===true && typeof body.runId==='string' && runs.some(r=>r.runId===body.runId&&r.status==='failed')){
    const prior=db.retryResult?.(body.runId);
    if(prior) return {runId:prior};
    if(!eligible||!last||!failed||last.runId!==body.runId||typeof body.connection!=='string'||!rt.connections().some(c=>c.id===body.connection)||!db.claimRetry?.(last.runId)) return;
    // 在任何可能的副作用前占位。崩溃后若不能证明是否已执行，禁止自动补发。
    const runId=await rt.startRun(text(failed),id,body.connection);
    db.retryResult?.(last.runId,runId);
    return {runId};
  }
  if(!idle||body.action!=='branch'||!db.branchText) return;
  const selected=questions.find(m=>m.id===body.messageId);
  if(!selected) return;
  const before=messages.slice(0,messages.indexOf(selected));
  const answers=new Map(before.filter(m=>m.role==='assistant'&&m.runStatus==='succeeded').map(m=>[m.runId,text(m)]));
  const pairs=before.flatMap(m=>{
    const answer=answers.get(m.runId);
    return m.role==='user'&&m.runId&&!m.addition&&m.runStatus==='succeeded'&&text(m).trim()&&answer?.trim()?[{question:text(m),answer}]:[];
  });
  const destination=rt.newSessionId();
  db.branchText(id,destination,selected.id,pairs);
  return {destination,draft:text(selected)};
}
