import { randomUUID } from 'node:crypto';
import type { ChatMessage, QueuedInput, VshEvent } from '@voidsh/contracts';
import type { Storage } from '../../registry.ts';

/** 每次只向 Pi 交付一条。尚未交付的消息留在宿主，允许按版本编辑和撤回。 */
export function createSteering(storage: Storage, runId: string, publish: (event: VshEvent) => void) {
  let rows: QueuedInput[] = [];
  let closed = false;
  function commit(next: QueuedInput[], message?: ChatMessage) {
    if (!storage.writeQueue) throw Error('存储不支持追加消息');
    storage.writeQueue(runId, next, message);
    rows = next;
    if (message?.addition) publish({ type:'queue_consumed', runId, id:message.id, mode:message.addition,
      text: (message.content[0] as {text:string}).text });
    publish({ type:'queue_changed', runId });
  }
  function replace(item: QueuedInput, changes: Partial<QueuedInput>, message?: ChatMessage) {
    commit(rows.map(r => r === item ? {...r,...changes,revision:r.revision+1} : r), message);
  }
  return {
    hasPending: () => rows.some(r => r.state === 'pending' || r.state === 'delivering'),
    change({action,mode,id,revision,text}: Record<string,unknown>) {
      if (closed) throw Error('运行已结束');
      if (action !== 'remove' && (typeof text !== 'string' || !text.trim() || text.length > 16384)) throw Error('无效消息');
      if (action === 'add') {
        if ((mode !== 'steer' && mode !== 'followUp') || rows.length >= 128 || rows.filter(r => r.state === 'pending').length >= 16) throw Error('队列不可用');
        commit([...rows,{id:randomUUID(),mode,text:text as string,state:'pending',revision:1}]);
        return;
      }
      const item = rows.find(r => r.id === id && r.state === 'pending' && r.revision === revision);
      if (!item) throw Error('消息已变更');
      if (action === 'remove') commit(rows.filter(r => r !== item));
      else if (action === 'edit') replace(item,{text:text as string});
      else throw Error('无效操作');
    },
    next(canFollow: boolean) {
      if (closed) return;
      const item = rows.find(r => r.state === 'pending' && r.mode === 'steer') ??
        (canFollow ? rows.find(r => r.state === 'pending') : undefined);
      if (!item) return;
      replace(item,{state:'delivering'});
      return { id:item.id, mode:item.mode, text:item.text };
    },
    consume(id:string, previousReply:string) {
      const item = rows.find(r => r.id === id && r.state === 'delivering');
      if (closed || !item) throw Error('追加消息不可用');
      replace(item,{state:'consumed'},{id,runId,role:'user',addition:item.mode,createdAt:new Date().toISOString(),
        ...(previousReply.trim() ? {previousReply} : {}),content:[{type:'text',text:item.text}]});
    },
    close() { closed = true; },
  };
}
export type Steering = ReturnType<typeof createSteering>;
