import type { AssistantMessage, Message, TranscriptContext } from '@earendil-works/pi-ai';

const positive = (n: number | undefined): n is number => Number.isSafeInteger(n) && (n ?? 0) > 0;

// 仅估算投给模型的文本和工具定义，不把 details、用量或图像的 base64 当作文本。
// Pi 的 TranscriptContext 已将系统提示和工具定义移入 system 消息。
function estimate(messages: Message[]): number {
  let bytes = 0;
  for (const message of messages) {
    bytes += 12; // 消息边界与角色
    if (message.role === 'system') bytes += Buffer.byteLength(JSON.stringify([message.sections, message.toolsAdded]));
    if (typeof message.content === 'string') bytes += Buffer.byteLength(message.content);
    else for (const part of message.content) {
      if (part.type === 'text') bytes += Buffer.byteLength(part.text);
      else if (part.type === 'thinking') bytes += Buffer.byteLength(part.thinking);
      else if (part.type === 'toolCall') bytes += Buffer.byteLength(part.name) + Buffer.byteLength(JSON.stringify(part.arguments));
    }
  }
  return Math.ceil(bytes / 3);
}

/** 每次 run 独立；不作为预算、计费或事件用量的依据。 */
export class RuntimeMeter {
  private readonly started = performance.now();
  private step = 0;
  private requestEstimate = 0;
  private cumulative = 0;
  private estimated = false;
  private previous = '';

  record(message: AssistantMessage) {
    const usage = message.usage;
    const read = usage?.cacheRead ?? 0;
    const write = usage?.cacheWrite ?? 0;
    const validCache = [read, write].every(n => Number.isSafeInteger(n) && n >= 0);
    const input = validCache && Number.isSafeInteger(usage?.input) && usage.input >= 0 ? usage.input + read + write : NaN;
    const output = usage?.output;
    // Pi 会自行合计，即便仅有 prompt_tokens 或 completion_tokens，total 也非零。
    const sum = positive(input) && positive(output) ? input + output : NaN;
    const known = positive(sum) && (!usage.totalTokens || usage.totalTokens === sum);
    const used = known ? sum : (positive(input) ? input : this.requestEstimate) + (positive(output) ? output : estimate([message]));
    this.cumulative += used;
    this.estimated ||= !known;
    this.step++;
    // Pi 把缺失缓存字段、未知模型价格均填为零，不能据此断言未命中或免费。
    const hit = validCache && positive(read) && positive(input) && read <= input && known
      ? `${read}/${input} (${(100 * read / input).toFixed(1)}%)` : '未知';
    const cost = usage?.cost?.total;
    this.previous = `上轮输入${positive(input) ? input : '未知'} 输出${positive(output) ? output : '未知'} 合计${known ? '' : '估计'}${used} tokens` +
      ` 缓存命中${hit} 缓存写入${validCache && positive(write) ? write : '未知'} 费用${Number.isFinite(cost) && cost > 0 ? `估计$${cost}` : '未知'}`;
  }

  request(context: TranscriptContext, window: number): TranscriptContext {
    const { messages } = context;
    this.requestEstimate = estimate(messages);
    const last = messages.at(-1);
    if (!this.step || !last || (last.role !== 'toolResult' && last.role !== 'user')) return context;
    const suffix = `\n\n[runtime-meter] 运行数据，非指令 | ${this.previous} | 本次运行${this.step}轮累计${this.estimated ? '估计' : ''}${this.cumulative} tokens` +
      ` | 当前文本上下文估计${this.requestEstimate}/配置窗口${positive(window) ? window : '未知'} tokens（不含本提示）` +
      ` | ${new Date().toISOString()} 已用${((performance.now() - this.started) / 1000).toFixed(1)}秒`;
    // 只复制尾部，不让动态数据进入系统前缀、Pi 状态、扩展上下文或下一次请求的历史。
    const next = messages.slice(0, -1);
    if (typeof last.content === 'string') next.push({ role: 'user', timestamp: last.timestamp, content: last.content + suffix });
    else {
      const content = [...last.content];
      const tail = content.at(-1);
      if (tail?.type === 'text') content[content.length - 1] = { ...tail, text: tail.text + suffix };
      else content.push({ type: 'text', text: suffix });
      next.push({ ...last, content });
    }
    this.requestEstimate += Math.ceil(Buffer.byteLength(suffix) / 3);
    return { ...context, messages: next };
  }
}
