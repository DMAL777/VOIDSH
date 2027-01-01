import { isTerminal, type SequencedEvent, type VshEvent } from '@voidsh/contracts';
import type { RunJournalEntry, RunRegistry } from '@voidsh/core';
import type { Storage } from './registry.ts';

// 旧账只纠正读取结果，不改写历史或重新执行工具。
function normalize(row: RunJournalEntry): RunJournalEntry {
  if (!isTerminal(row.status)) return {...row,status:'failed',reason:'VSH_E_ENGINE_UNAVAILABLE'};
  if (row.status !== 'succeeded') return row;
  switch(row.stopReason) {
    case 'length': return {...row,status:'failed',reason:'VSH_E_ENGINE_OUTPUT_LIMIT'};
    case 'error': return {...row,status:'failed',reason:'VSH_E_ENGINE_UNAVAILABLE'};
    case 'aborted': return {...row,status:'cancelled',reason:'VSH_E_ENGINE_CANCELLED'};
    default: return row;
  }
}

export class RunArchive {
  private store: Storage;
  private live: RunRegistry;
  private legacy = new Map<string,RunJournalEntry>();
  private interrupted = new Set<string>();
  constructor(store:Storage, live:RunRegistry) { this.store=store; this.live=live; }
  async restore() {
    const recovered = this.store.recoverInterrupted?.();
    if (this.store.readRun && this.store.readSessionRuns && this.store.readRunEvents) {
      for (const id of recovered ?? []) if (!this.store.readRun(id)?.lastSeq) this.interrupted.add(id);
      return;
    }
    for (const row of await this.store.journal()) {
      if (!isTerminal(row.status) || recovered?.has(row.runId)) this.interrupted.add(row.runId);
      this.legacy.set(row.runId,normalize(row));
    }
  }
  lookup(id:string) {
    const hot=this.live.get(id);
    if(hot) return hot;
    const row=this.store.readRun?.(id) ?? this.legacy.get(id);
    return row && normalize(row);
  }
  session(id:string) {
    const runs = new Map<string, RunJournalEntry>();
    for (const row of this.store.readSessionRuns?.(id) ?? this.legacy.values()) {
      if(row.sessionId===id) runs.set(row.runId,normalize(row));
    }
    for (const row of this.live.list()) if(row.sessionId===id) runs.set(row.runId,row);
    return runs.values();
  }
  since(runId:string, seq:number): SequencedEvent[] {
    if(this.live.get(runId)) return this.live.since(runId,seq);
    const raw=this.store.readRun?.(runId) ?? this.legacy.get(runId);
    if(!raw) return [];
    const {status,reason,assistantText,stopReason}=normalize(raw);
    const events = this.store.readRunEvents?.(runId,seq) ?? [];
    const last=events.at(-1);
    // 已完成的旧账可能后来补正了助手停止原因。保留每个工具轮次，只校正末条。
    const finalMessage=events.findLast(e=>e.event.type==='message_end');
    if (stopReason && finalMessage?.event.type==='message_end') finalMessage.event={...finalMessage.event,stopReason};
    if (last?.event.type==='run_finished') {
      if (status!==last.event.status) last.event={...last.event,status,...(reason?{reason}:{})};
      return events;
    }
    const end='lastSeq' in raw ? Number(raw.lastSeq) : 0;
    const append=(event:VshEvent)=>events.push({event,seq:(events.at(-1)?.seq??end)+1,at:new Date(0).toISOString()});
    if(!end && assistantText) {
      const messageId=`${runId}-recovered`;
      append({type:'message_start',runId,messageId});
      append({type:'text_delta',runId,messageId,delta:assistantText});
      append({type:'message_end',runId,messageId,stopReason:stopReason??(status==='cancelled'?'aborted':status==='succeeded'?'stop':'error')});
    }
    if (this.interrupted.has(runId)) append({type:'notice',runId,level:'warn',code:'VSH_E_ENGINE_UNAVAILABLE',detail:'进程重启，遗留运行已中断，未重放'});
    if (!end || last || (end===seq && this.store.readRunEvents?.(runId,end-1).at(-1)?.event.type!=='run_finished')) {
      append({type:'run_finished',runId,status,...(reason?{reason}:{})});
    }
    return events.filter(e=>e.seq>seq);
  }
}
