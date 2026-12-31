/**
 * task-7 开发批次夹具（可离线运行；不实跑、不触盘、不接外部服务）。
 *
 * 三类合成场景：
 * 1. 合成写入（syntheticWrite）——BOM/CRLF/空串/超长行等边界内容的期望摘要与字节口径；
 * 2. 中断恢复（syntheticRecovery）——恢复期 journal×持久化 stopReason 组合的期望改判表；
 * 3. 路径隔离（syntheticPathIsolation）——越界/穿越/链接类路径的期望拒绝码。
 *
 * 系统级隔离与真实写入未授权：本文件只做纯数据断言，不创建临时目录、不写盘、
 * 不启动 runtime。真实写入验收由主审在授权环境中用 tests/project-batch.test.ts 进行。
 */

/** 1. 合成写入：内容 → 期望字节数与 UTF-8 摘要口径（与 file.write.* 落盘字节一致）。 */
export interface SyntheticWriteCase {
  name: string;
  content: string;
  /** 落盘字节 = UTF-8 编码（BOM 计入，若 content 含 \uFEFF）。 */
  expectedBytes: number;
  /** 期望的读回文本（readTextBounded 剥文件头 BOM 后）。 */
  expectedReadText: string;
}

export const syntheticWriteCases: SyntheticWriteCase[] = [
  { name: "crlf", content: "a\r\nb\r\n", expectedBytes: 6, expectedReadText: "a\r\nb\r\n" },
  { name: "lone-cr", content: "a\rb", expectedBytes: 3, expectedReadText: "a\rb" },
  { name: "bom", content: "\uFEFFabc", expectedBytes: 6, expectedReadText: "abc" },
  { name: "empty", content: "", expectedBytes: 0, expectedReadText: "" },
  { name: "blank", content: "   \n\t", expectedBytes: 5, expectedReadText: "   \n\t" },
];

/** 2. 中断恢复：journal 终态 × 持久化 stopReason → 期望注册表终态（task-6/P122 口径）。 */
export interface SyntheticRecoveryCase {
  name: string;
  journalStatus: "succeeded" | "failed" | "cancelled" | "running";
  persistedStopReason: string | undefined;
  expectedFinal: "succeeded" | "failed" | "cancelled";
  expectedReason?: string;
}

export const syntheticRecoveryCases: SyntheticRecoveryCase[] = [
  { name: "ok-stop", journalStatus: "succeeded", persistedStopReason: "stop", expectedFinal: "succeeded" },
  { name: "fake-length", journalStatus: "succeeded", persistedStopReason: "length", expectedFinal: "failed", expectedReason: "VSH_E_ENGINE_OUTPUT_LIMIT" },
  { name: "fake-error", journalStatus: "succeeded", persistedStopReason: "error", expectedFinal: "failed", expectedReason: "VSH_E_ENGINE_UNAVAILABLE" },
  { name: "fake-aborted", journalStatus: "succeeded", persistedStopReason: "aborted", expectedFinal: "cancelled", expectedReason: "VSH_E_ENGINE_CANCELLED" },
  { name: "tooluse-kept", journalStatus: "succeeded", persistedStopReason: "toolUse", expectedFinal: "succeeded" },
  { name: "unknown-kept", journalStatus: "succeeded", persistedStopReason: "whatever", expectedFinal: "succeeded" },
  { name: "interrupted", journalStatus: "running", persistedStopReason: undefined, expectedFinal: "failed", expectedReason: "VSH_E_ENGINE_UNAVAILABLE" },
];

/** 3. 路径隔离：路径 → 期望拒绝码（VSH_E_FS_OUT_OF_ROOTS 为统一守卫口径）。 */
export interface SyntheticPathCase {
  name: string;
  rawPath: string;
  expectedCode: "VSH_E_FS_OUT_OF_ROOTS" | "VSH_E_TOOL_FAILED" | "ok";
  note: string;
}

export const syntheticPathCases: SyntheticPathCase[] = [
  { name: "parent-traversal", rawPath: "../../etc/passwd", expectedCode: "VSH_E_FS_OUT_OF_ROOTS", note: "越出允许根" },
  { name: "absolute-outside", rawPath: "C:\\Windows\\System32\\config\\SAM", expectedCode: "VSH_E_FS_OUT_OF_ROOTS", note: "根外绝对路径" },
  { name: "non-string", rawPath: "", expectedCode: "VSH_E_FS_OUT_OF_ROOTS", note: "空串按既有语义走守卫" },
];

/** 纯函数断言助手：返回失败描述列表（空 = 通过），不实跑 IO。
 * 字节断言保留；读回期望 = 去掉文件头 BOM 的原文（其余逐字一致）。 */
export function checkSynthetic(write: SyntheticWriteCase): string[] {
  const enc = new TextEncoder().encode(write.content);
  const bad: string[] = [];
  if (enc.length !== write.expectedBytes) bad.push(`${write.name}: bytes ${enc.length} != ${write.expectedBytes}`);
  if (write.expectedReadText !== write.content.replace(/^\uFEFF/, "")) bad.push(`${write.name}: expectedReadText 应为去 BOM 原文`);
  return bad;
}
