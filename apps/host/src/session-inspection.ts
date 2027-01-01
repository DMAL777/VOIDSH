import type {HttpResponses,SessionSnapshot} from '@voidsh/contracts';
import type {VshRuntime} from './runtime.ts';
import {buildHistory} from './history.ts';
import {checkpointFor,historyTokens} from './builtins/services/compaction.ts';

export async function contextReport(rt:VshRuntime,id:string,connection:string):Promise<HttpResponses['context']> {
  const messages=await rt.historyWithStatus(id);
  const states=new Map(messages.map(m=>[m.runId,m.runStatus]));
  const {history}=buildHistory(messages,id,'',key=>{
    const status=states.get(key);
    return status ? {sessionId:id,status} : undefined;
  },undefined,rt.sessions.readTranscript?.bind(rt.sessions));
  const active=checkpointFor(history,rt.sessions.latestCompact?.(id));
  const tokens=historyTokens(history.slice(active?.count ?? 0),active?.summary);
  let window:number|null=null;
  const selected=rt.connections().find(c=>c.id===connection);
  if(selected?.providerId){
    const data=await rt.modelSettings('list');
    if('providers' in data) window=data.providers.find(p=>p.id===selected.providerId)?.metadata[selected.modelId]?.contextWindow ?? null;
  } else if(selected && selected.id===(process.env.VSH_CONNECTION_ID??'local-mock') && Number.isSafeInteger(Number(process.env.VSH_CONTEXT_WINDOW)) && Number(process.env.VSH_CONTEXT_WINDOW)>0) window=Number(process.env.VSH_CONTEXT_WINDOW);
  return {tokens,window,source:window?'configured':'unknown',canUndo:!!active};
}

// 只收集固定类别和任务序号。异常消息、插件参数、路径和凭据从不进缓冲区。
export class SessionDiagnostics {
  private failures=new Map<string,string[]>();
  pluginFailure(session:string){
    const rows=this.failures.get(session)??[];
    rows.push('VSH_E_PI_COMMAND_FAILED');
    this.failures.set(session,rows.slice(-20));
    if(this.failures.size>128) this.failures.delete(this.failures.keys().next().value!);
  }
  clear(id:string){this.failures.delete(id);}
  report(id:string,runs:SessionSnapshot['runs']):HttpResponses['diagnostics']{
    const entries:HttpResponses['diagnostics']['entries']=[];
    runs.forEach(({events,status},index)=>{
      const run=index+1;
      for(const {event} of events) if(event.type==='tool_finished'&&!event.ok) entries.push({scope:'tool',run,code:'VSH_E_TOOL_FAILED'});
      const final=events.findLast(e=>e.event.type==='run_finished')?.event;
      if(status==='failed'||status==='cancelled') entries.push({scope:'host',run,code:final?.type==='run_finished'&&final.reason&&/^VSH_E_[A-Z0-9_]{1,64}$/.test(final.reason)? final.reason : status==='failed'?'VSH_E_RUN_FAILED':'VSH_E_CANCELLED'});
    });
    for(const code of this.failures.get(id)??[]) entries.push({scope:'plugin',run:0,code});
    return {entries:entries.slice(-100)};
  }
}
