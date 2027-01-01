import type { ChatMessage, RunId, RunStatus, SessionId } from "@voidsh/contracts";

/** 仅拼接同会话、成功且无矛盾的完整轮次，异常历史仅传统计信息。 */
export function buildHistory(messages: readonly ChatMessage[], session: SessionId, runId: RunId,
  lookup: (id: RunId) => { sessionId: SessionId; status: RunStatus } | undefined, userIds?: string[]) {
  const textOf = (m: ChatMessage): string =>
    m.content.map((b) => {
      if (b.type === "text") return b.text;
      if (b.type === "image") return `\n[图片：${b.name ?? b.mimeType}]`;
      if (b.type === "attachment") {
        if (b.uploadId && b.mimeType.startsWith('image/')) return `\n[历史图片：${b.name}，id=${b.uploadId}，可用 attachment_read 重新查看]`;
        if (b.uploadId) return `
[附件：${b.name}，id=${b.uploadId}]`;
        return b.text !== undefined
          ? `\n\n[附件：${b.name}]\n\`\`\`\n${b.text}\n\`\`\``
          : `\n[附件：${b.name}]`;
      }
      return "";
    }).join("");
  const ids = new Map<string,string>();
  const additions = new Map<RunId, Map<string, ChatMessage>>();
  const byRun = new Map<RunId, { user?: string; assistant?: string }>();
  const contradicted = new Set<string>();
  let lastUserId: RunId | undefined;
  for (const m of messages) {
    if (m.runId === undefined) continue;
    const owner = lookup(m.runId)?.sessionId;
    if (owner !== undefined && owner !== session) continue;
    if (m.role === "user" && m.runId !== runId) lastUserId = m.runId;
    const text = textOf(m);
    // P091：纯空白文本视为空跳过（双方同判），否则下游丢弃会造成 user,user；非空原文首尾空白逐字保留。
    if (text.trim() === "") continue;
    const slot = byRun.get(m.runId) ?? {};
    if (m.role === "user") {
      if (m.addition === 'steer' || m.addition === 'followUp') {
        const entries = additions.get(m.runId) ?? new Map<string, ChatMessage>();
        entries.set(m.id,m);
        additions.set(m.runId,entries);
        continue;
      }
      if (slot.user === undefined) { slot.user = text; if (userIds) ids.set(m.runId,m.id); }
      else if (slot.user !== text) contradicted.add(`${m.runId}\u0000user`);
    } else if (m.role === "assistant") {
      if (slot.assistant === undefined) slot.assistant = text;
      else if (slot.assistant !== text) contradicted.add(`${m.runId}\u0000assistant`);
    }
    byRun.set(m.runId, slot);
  }
  const history: { role: "user" | "assistant"; text: string }[] = [];
  let missingReplies = 0;
  let historyGaps = 0; // task-6 F11：矛盾轮/孤答案被跳过——只传条数供固定提示，不含正文、不拼回可疑历史
  for (const [rid, pair] of byRun) {
    if (lookup(rid)?.status !== "succeeded") continue;
    // task-5：同 run 同角色文本矛盾的整轮不传（不计缺回复、不动原始账本），其他正常轮不受影响。
    if (contradicted.has(`${rid}\u0000user`) || contradicted.has(`${rid}\u0000assistant`)) {
      historyGaps += 1; // F11：矛盾轮
      continue;
    }
    if (pair.assistant === undefined && pair.user !== undefined) missingReplies += 1;
    if (pair.user === undefined) {
      if (pair.assistant !== undefined) historyGaps += 1; // F11：孤答案（本轮 user 缺失）
      continue;
    }
    if (pair.assistant === undefined) continue;
    userIds?.push(ids.get(rid)!);
    // 连续纠偏合并为一条用户上下文，已有正式回答的后续任务另起一对，保持压缩检查点按对计数。
    let prompt = pair.user;
    for (const entry of additions.get(rid)?.values() ?? []) {
      if (entry.previousReply?.trim()) {
        history.push({ role: 'user', text: prompt }, { role: 'assistant', text: entry.previousReply });
        userIds?.push(entry.id);
        prompt = textOf(entry);
      } else prompt += `

${textOf(entry)}`;
    }
    history.push({ role: "user", text: prompt }, { role: "assistant", text: pair.assistant });
  }
  const lastStatus = lastUserId === undefined ? undefined : lookup(lastUserId)?.status;
  const prevRunBroken = lastStatus === "failed" || lastStatus === "cancelled";
  const lastSlot = lastUserId === undefined ? undefined : byRun.get(lastUserId);
  const prevReplyMissing = lastStatus === "succeeded" && lastSlot?.user !== undefined && lastSlot?.assistant === undefined;
  return {
    history,
    ...(missingReplies > 0 ? { missingReplies } : {}),
    ...(historyGaps > 0 ? { historyGaps } : {}),
    ...(prevRunBroken ? { prevRunFailed: true } : {}),
    ...(prevReplyMissing ? { prevReplyMissing: true } : {}),
  };
}
