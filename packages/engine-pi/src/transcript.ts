import type { AssistantMessage, JsonObject, JsonValue, Message, TextContent, ToolCall, Usage } from '@earendil-works/pi-ai';

const text = (text: string): TextContent => ({ type: 'text', text });
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0;
const validName = (v: unknown): v is string => nonempty(v) && /^[a-zA-Z0-9_.-]{1,64}$/.test(v);
const validId = (v: unknown): v is string => nonempty(v) && !/\s/.test(v);

function usage(raw: unknown): Usage {
  const u = object(raw) ? raw : {};
  const c = object(u.cost) ? u.cost : {};
  return {
    input: number(u.input), output: number(u.output), cacheRead: number(u.cacheRead), cacheWrite: number(u.cacheWrite),
    totalTokens: number(u.totalTokens),
    cost: { input: number(c.input), output: number(c.output), cacheRead: number(c.cacheRead), cacheWrite: number(c.cacheWrite), total: number(c.total) },
  };
}

// 拒绝循环、非 JSON 对象及半截参数，避免序列化把 NaN 等静默改成 null。
function json(value: unknown, path = new Set<object>()): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value !== 'object') return Number.isFinite(value);
  if (path.has(value) || path.size >= 128) return false;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  path.add(value);
  const valid = Object.values(value).every(item => json(item, path));
  path.delete(value);
  return valid;
}

function toolCall(block: Record<string, unknown>): ToolCall | undefined {
  const { id, name, arguments: args } = block;
  if (!validId(id) || !validName(name) || block.argumentsError !== undefined || block.partialJson !== undefined) return;
  if (!object(args) || !json(args)) return;
  return { type: 'toolCall', id, name, arguments: args as JsonObject,
    ...(nonempty(block.thoughtSignature) && { thoughtSignature: block.thoughtSignature }),
    ...(nonempty(block.namespace) && { namespace: block.namespace }) };
}

// Anthropic 会把缺签名的推理降级成正文。Responses 会直接 JSON.parse 签名。
function reasoning(block: Record<string, unknown>, api: string): Extract<AssistantMessage['content'][number], {type:'thinking'}> | undefined {
  const { thinking, thinkingSignature, redacted } = block;
  if (typeof thinking !== 'string') return;
  if (!nonempty(thinkingSignature)) {
    if (redacted || !thinking.trim() || api !== 'openai-completions') return;
    return { type: 'thinking', thinking };
  }
  if (api.includes('responses')) {
    try {
      const item: unknown = JSON.parse(thinkingSignature);
      if (!object(item) || item.type !== 'reasoning' || !Array.isArray(item.summary)) return;
    } catch { return; }
  }
  return { type: 'thinking', thinking, thinkingSignature, ...(redacted === true && { redacted }) };
}

function visibleText(block: unknown, keepBlank = false): TextContent | undefined {
  if (!object(block)) return;
  if (block.type === 'image') return text('[图片已省略]');
  if (block.type === 'text' && typeof block.text === 'string' && (keepBlank || block.text.trim())) return text(block.text);
  return;
}

/** 仅从已展示的 content 构建历史，绝不从工具详情、异常或网络元数据重建正文。 */
export function visibleMessage(message: unknown): Message | undefined {
  if (!object(message)) return;
  const { role, content, stopReason } = message;
  const timestamp = number(message.timestamp);
  if (role === 'user' && nonempty(content)) return { role, content, timestamp };
  if (!Array.isArray(content)) return;
  if (role === 'user' || role === 'toolResult') {
    const blocks = content.map(b => visibleText(b, role === 'toolResult')).filter(b => b !== undefined);
    if (role === 'user') return blocks.length ? { role, content: blocks, timestamp } : undefined;
    const { toolCallId, toolName, isError } = message;
    if (!validId(toolCallId) || !validName(toolName) || typeof isError !== 'boolean') return;
    return { role, toolCallId, toolName, content: blocks, isError, timestamp };
  }
  if (role !== 'assistant') return;
  const complete = stopReason === 'stop' || stopReason === 'toolUse' || stopReason === 'length';
  const blocks: AssistantMessage['content'] = [];
  const ids = new Set<string>();
  for (const block of content) {
    if (!object(block)) continue;
    const visible = visibleText(block);
    if (visible) {
      if (complete && nonempty(block.textSignature)) visible.textSignature = block.textSignature;
      blocks.push(visible);
    } else if (complete && block.type === 'thinking' && nonempty(message.api) && nonempty(message.provider) && nonempty(message.model)) {
      const thought = reasoning(block, message.api);
      if (thought) blocks.push(thought);
    } else if (complete && block.type === 'toolCall') {
      const call = toolCall(block);
      if (!call || ids.has(call.id)) continue;
      ids.add(call.id);
      blocks.push(call);
    }
  }
  if (!blocks.some(b => b.type !== 'thinking')) return;
  return {
    role, timestamp, content: blocks, usage: usage(message.usage),
    api: nonempty(message.api) ? message.api : 'openai-completions',
    provider: nonempty(message.provider) ? message.provider : 'history', model: nonempty(message.model) ? message.model : 'history',
    stopReason: ids.size ? 'toolUse' : complete ? (stopReason === 'length' ? 'length' : 'stop') : 'pending',
  };
}

function notice(source: AssistantMessage, message: string, timestamp: number): AssistantMessage {
  const { api, provider, model } = source;
  return { role: 'assistant', api, provider, model, content: [text(message)], stopReason: 'stop', usage: usage(undefined), timestamp };
}

function arrange(messages: readonly Message[], cancellation?: string): Message[] {
  const out: Message[] = [];
  const pending = new Map<string, ToolCall>();
  // 中途的系统更新对角色交替透明，延迟到批次结束后再发，避免拆散工具结果。
  const updates: Message[] = [];
  function flushUpdates() {
    out.push(...updates);
    updates.length = 0;
  }
  let source: AssistantMessage | undefined;
  function finishBatch(beforeUser: boolean) {
    if (!source) return;
    for (const call of pending.values()) {
      out.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name, timestamp: source.timestamp,
        isError: true, content: [text(cancellation ?? '未收到工具结果，请核实文件现状。')] });
    }
    pending.clear();
    const last = out.at(-1);
    if (last?.role === 'toolResult' && beforeUser) {
      out.push(notice(source, '工具结果如上。', last.timestamp));
    }
  }
  for (const m of messages) {
    if (m.role === 'system') {
      updates.push(m);
      continue;
    }
    if (m.role === 'toolResult') {
      if (pending.get(m.toolCallId)?.name !== m.toolName) continue;
      pending.delete(m.toolCallId);
      out.push(m);
      continue;
    }
    finishBatch(m.role === 'user');
    const last = out.at(-1);
    if (m.role === 'user') {
      if (last?.role !== 'user') {
        flushUpdates();
        out.push(m);
      }
      else {
        const a = last.content, b = m.content;
        const content = typeof a === 'string' && typeof b === 'string' ? `${a}\n\n${b}` :
          [...(typeof a === 'string' ? [text(a)] : a), text('\n\n'), ...(typeof b === 'string' ? [text(b)] : b)];
        out[out.length - 1] = { ...last, content };
      }
      continue;
    }
    if (!last) continue;
    const content = m.content.filter(b => {
      if (b.type !== 'toolCall') return true;
      if (pending.has(b.id)) return false;
      pending.set(b.id, b);
      return true;
    });
    let current = content.length === m.content.length ? m : { ...m, content };
    source = current;
    // Pi 在转换时会整个跳过 aborted/error，必须先把可见前缀转为正常助手文本。
    if (m.stopReason === 'pending' || m.stopReason === 'aborted' || m.stopReason === 'error') {
      current = { ...current, stopReason: 'stop' };
    }
    if (last.role === 'assistant') {
      out[out.length - 1] = { ...current, content: [...last.content, ...current.content] };
    } else {
      flushUpdates();
      out.push(current);
    }
  }
  finishBatch(false);
  flushUpdates();
  const tail = out.at(-1);
  if (!cancellation || !tail) return out;
  if (tail.role === 'toolResult' && source) {
    out.push(notice(source, cancellation, tail.timestamp));
  } else if (tail.role === 'user' || tail.role === 'assistant') {
    const final = typeof tail.content === 'string' ? text(tail.content) : tail.content.at(-1);
    if (final?.type === 'text' && final.text.endsWith(cancellation)) return out;
    if (tail.role === 'user') out[out.length - 1] = { ...tail, content: typeof tail.content === 'string'
      ? `${tail.content}\n\n${cancellation}` : [...tail.content, text(cancellation)] };
    else out[out.length - 1] = { ...tail, content: [...tail.content, text(cancellation)] };
  }
  return out;
}

/** 发送前合并相邻角色。保留本次请求的图片以及正在等待模型续答的完整工具批次。 */
export function normalizeRoles(messages: readonly Message[]): Message[] {
  return arrange(messages);
}

export function closeTranscript(messages: readonly Message[], cancelled: boolean, changes: readonly string[]): Message[] {
  const marker = [...changes, '【运行已中止】上一轮失败或取消，不能假定操作已回滚；继续前请核实文件现状。先用可用的只读工具确认，不要盲目重复写入。'].join('\n');
  return arrange(messages.map(visibleMessage).filter(m => m !== undefined), cancelled ? marker : undefined);
}
