import type { Stats } from "node:fs";
import type { CallId, RunId, VshErrorCode } from "@voidsh/contracts";

export interface FileCall {
  runId: RunId;
  callId: CallId;
  signal?: AbortSignal;
  approvedTarget?: string;
  shortNames?: boolean;
}

export type FileResult = { ok: boolean; content: string; summary?: string; errorCode?: VshErrorCode };

export function fail(code: VshErrorCode, message: string) {
  return { ok: false as const, content: message, summary: message, errorCode: code };
}

/** 两份 lstat 是否指同一份内容身份：任何一项变了都说明目标被换过或改过。 */
export function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size;
}

export function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === code;
}

/**
 * P062：是否含孤立代理项（代理对未配对的一半）。这种文本没有合法 UTF-8 编码：
 * 写入会被静默替换成 U+FFFD（内容损坏），路径会被文件系统映射成 U+FFFD（误选别的文件）。
 * 成对代理项（合法 emoji 等）不受影响。
 */
export function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1; // 成对：跳过低代理位
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true; // 孤立低代理
    }
  }
  return false;
}

/**
 * P059 末端通用捕获的安全诊断：只按 errno 白名单映射固定文案，永不拼接原生
 * path/name/message/stack，白名单外的 code 不回显（固定兜底）。
 */
export function safeDiag(error: unknown): string {
  if (isErrno(error, "ENOENT")) return "文件操作失败：目标不存在，请核对路径后重试";
  if (isErrno(error, "ENOTDIR")) return "文件操作失败：路径中有路径段不是目录，请核对路径";
  if (isErrno(error, "EISDIR")) return "文件操作失败：目标是一个目录，此操作需要普通文件";
  if (isErrno(error, "EACCES") || isErrno(error, "EPERM")) return "文件操作失败：权限不足，未绕过";
  if (isErrno(error, "EBUSY")) return "文件操作失败：资源被占用，请稍后重试";
  if (isErrno(error, "ENOSPC")) return "文件操作失败：磁盘空间不足";
  if (isErrno(error, "EEXIST")) return "文件操作失败：目标已存在";
  return "文件操作失败：未知错误";
}
