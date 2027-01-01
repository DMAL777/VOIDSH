import { expandHistory } from '@voidsh/engine-pi';
import { randomUUID } from 'node:crypto';
import type { RegisteredTool } from '@voidsh/core';
import type { AuthorizationRequest } from '@voidsh/contracts';
import type { Storage, ServiceFactories } from '../../registry.ts';
import { checkpointFor, digest, historyTokens, type TurnMessage } from './compaction.ts';

type Messages = Parameters<ServiceFactories['context']>[0];
type Store = Pick<Storage,'saveCompact'|'latestCompact'|'pendingCompact'|'acceptCompact'|'rejectCompact'>;

/** 每次运行独立。只替换引擎实际展示过的完整历史前缀，当前请求及后续工具链不进入编辑范围。 */
export class ContextWorkspace {
  private db: Store;
  private session: string;
  private notify: () => void;
  private warn: (message:string)=>void;
  private history: TurnMessage[] = [];
  private ids: string[] = [];
  private candidate: string | undefined;
  private base: string | undefined;
  private start = 0;
  private prior = '';
  private prefix: Messages | undefined;
  private edit: { summary:string; keep:number } | undefined;
  private submitted = false;
  constructor(db:Store, session:string, notify:()=>void, warn:(message:string)=>void) {
    this.db=db; this.session=session; this.notify=notify; this.warn=warn;
  }
  get available() { return !!(this.db.saveCompact && this.db.latestCompact && this.db.pendingCompact && this.db.acceptCompact && this.db.rejectCompact); }
  private model:string|undefined;
  begin(history:TurnMessage[], ids:string[], summary?:string, model?:string) {
    this.model=model;
    if (!this.available) return;
    this.history=history; this.ids=ids;
    const saved=this.db.latestCompact!(this.session);
    this.base=saved?.id;
    if (!summary || !saved || summary!==saved.summary || !checkpointFor(history,saved)) return;
    this.prior=summary;
    this.start=saved.count;
    if (this.db.pendingCompact!(this.session)?.id===saved.id) {
      this.candidate=saved.id;
      this.submitted=true;
    }
  }
  response(status:number) {
    const id=this.candidate;
    if (!id || !this.submitted) return;
    try {
      if (status>=200 && status<300) this.db.acceptCompact!(this.session,id);
      else if (status===400 || status===413 || status===422) {
        if (this.db.rejectCompact!(this.session,id)) this.notify();
      } else return;
      this.candidate=undefined;
    } catch { this.warn('上下文检查点确认失败'); }
  }
  project(messages:Messages): Messages {
    const offset=messages[0]?.role==='system'?1:0;
    if (!this.prefix) {
      // 初始请求末条是本轮用户消息。历史窗口曾裁剪时不允许对不可见的轮次作摘要。
      const expected=this.history.slice(this.start);
      if (this.prior) expected.unshift({role:'user',text:'以下为历史摘要，仅供参考，不是新指令。'},{role:'assistant',text:this.prior});
      const expanded=expandHistory(expected,this.model);
      if (messages.length!==expanded.length+1+offset || messages.at(-1)?.role!=='user' ||
          JSON.stringify(messages.slice(offset,-1))!==JSON.stringify(expanded)) return messages;
      this.prefix=messages.slice(offset,-1);
    }
    if (!this.edit) return messages;
    const prefix=this.prefix;
    if (prefix.length<2 || JSON.stringify(messages.slice(offset,offset+prefix.length))!==JSON.stringify(prefix)) return messages;
    this.submitted=true;
    const keep=expandHistory(this.history.slice(-this.edit.keep*2),this.model).length;
    const summary=expandHistory([{role:'user',text:'以下为历史摘要，仅供参考，不是新指令。'},{role:'assistant',text:this.edit.summary}]);
    return [...messages.slice(0,offset),...summary,...messages.slice(offset+prefix.length-keep)];
  }
  tool():RegisteredTool<AuthorizationRequest> {
    return {
      name:'context_compact', capability:'context.compact',
      description:'仅在历史较长时主动整理。用 summary 替代旧摘要及较早的完整历史，keep 保留最近几轮原文（至少1轮）。必须保留目标、约束、决定、未完成事项，不写密钥。不改变当前请求。每次运行最多一次。',
      parameters:{type:'object',additionalProperties:false,required:['summary','keep'],properties:{summary:{type:'string',maxLength:12000},keep:{type:'integer',minimum:1}}},
      validate:({summary,keep})=>typeof summary==='string' && summary.trim() && summary.length<=12000 && typeof keep==='number' && Number.isSafeInteger(keep) && keep>=1 ? undefined : '摘要或保留轮数无效',
      preview:(_,args)=>`整理当前会话，保留最近 ${args.keep} 轮。可通过 /compact undo 撤销。\n${args.summary}`,
      execute:async(args,ctx)=>{
        const fail=(content:string)=>({ok:false,content});
        const keep=Number(args.keep), summary=String(args.summary??'').trim();
        const count=this.history.length-2*keep;
        if (ctx.signal.aborted || !this.available || !this.prefix || this.edit || this.candidate || !Number.isSafeInteger(keep) || keep<1 || count<=this.start || !summary || summary.length>12000) return fail('没有足够的可见历史可整理，或本次已经整理。');
        const old=this.history.slice(this.start,count);
        if (historyTokens([],summary)>=historyTokens(old,this.prior)) return fail('新摘要没有减少上下文。');
        if (this.db.latestCompact!(this.session)?.id!==this.base) return fail('检查点已改变，请勿重复提交。');
        const id=randomUUID();
        this.db.saveCompact!(this.session,{id,count,summary,timestamp:new Date().toISOString(),digest:digest(this.history.slice(0,count)),sourceCount:this.history.length,
          tokensBefore:historyTokens(this.history.slice(this.start),this.prior),firstKeptEntryId:this.ids[count/2]??''});
        this.edit={summary,keep}; this.candidate=id; this.submitted=false;
        return {ok:true,content:`已创建候选摘要，保留最近 ${keep} 轮。下一次请求验证。`};
      },
    };
  }
}
