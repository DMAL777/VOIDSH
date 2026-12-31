import type { EnginePorts } from "@voidsh/engine-pi";

// 只裁旧的成功结果，每组至少保留最新一次。原始消息和工具调用配对不变。
export const transformContext: NonNullable<EnginePorts["transformContext"]> = async (messages) => {
  const read = { left: 64 * 1024, latest: true, hint: "已省略…请按需重新读取" };
  const scan = { left: 32 * 1024, latest: true, hint: "已省略…请按需重新搜索" };
  const result = messages.slice();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "toolResult" || m.isError) continue;
    const group = ["read", "file.read"].includes(m.toolName) ? read : ["search", "list", "file.search", "file.list"].includes(m.toolName) ? scan : null;
    if (!group) continue;
    if (group.left >= 0) {
      for (const part of m.content) if (part.type === "text") group.left -= Buffer.byteLength(part.text);
    }
    if (!group.latest && group.left < 0) result[i] = { ...m, content: [{ type: "text", text: group.hint }] };
    group.latest = false;
  }
  return result;
};
