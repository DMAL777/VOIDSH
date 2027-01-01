import type { AttachmentBlock, ImageBlock, RunAttachment, RunId, SessionId, StopReason, TextBlock, VshErrorCode, VshEvent } from '@voidsh/contracts';
import type { RunRegistry } from '@voidsh/core';
import type { RunOutcome } from '@voidsh/engine-pi';
import type { Storage } from './registry.ts';

function userBlocks(originalPrompt: string, attachments?: readonly RunAttachment[]): (TextBlock | ImageBlock | AttachmentBlock)[] {
  const blocks: (TextBlock | ImageBlock | AttachmentBlock)[] = [];
  if (originalPrompt.length > 0 || !attachments?.length) {
    blocks.push({ type: "text", text: originalPrompt });
  }
  for (const att of attachments ?? []) {
    if (att.kind === 'upload') {
      blocks.push({type:'attachment', uploadId:att.id, name:att.name, bytes:att.bytes, mimeType:att.mimeType});
    } else if (att.kind === "image") {
      blocks.push({
        type: "image",
        mimeType: att.mimeType,
        data: att.data,
        name: att.name,
        bytes: Buffer.from(att.data, "base64").byteLength,
      });
    } else {
      blocks.push({
        type: "attachment",
        name: att.name,
        mimeType: att.mimeType,
        bytes: Buffer.byteLength(att.text, "utf8"),
        text: att.text,
      });
    }
  }
  return blocks;
}

/** 限定入账顺序：开跑前写用户消息；回复和账本落盘后才能发布成功终态。 */
export function runJournal(sessions:Storage,runs:RunRegistry,warn:(message:string)=>void) {
  async function begin(runId:RunId,session:SessionId,originalPrompt:string,publish:(e:VshEvent)=>void,attachments?:readonly RunAttachment[]) {
    // journal 落盘失败（recordRunStart / 用户消息 append）就地收口：不留 queued 占位、不发模型请求。
    let started = false;
    try {
      await sessions.createSession(session);
      await sessions.recordRunStart(runId, session);
      started = true;
      publish({ type: "run_started", runId, sessionId: session });
      await sessions.appendMessage(session, {
        id: `${runId}-user`,
        role: "user",
        runId,
        content: userBlocks(originalPrompt, attachments),
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      // journal 落盘失败：abort 这个尚未开跑的 run，收口 failed 终态（不留 queued 占位），原错误上抛给调用方。
      // 存储码而非引擎码：这不是「进程重启遗留中断」，UI 得如实说保存失败。
      // 此处 engine.run 还没被调用，模型请求必然未发出。

      if (started) await writeFailure(runId, "VSH_E_STORAGE_WRITE_FAILED");
      runs.finish(runId, "failed", "VSH_E_STORAGE_WRITE_FAILED");
      throw error;
    }
  }
  async function writeFailure(run: RunId, reason: VshErrorCode): Promise<void> {
    try {
      await sessions.recordRunFinish(run, "failed", reason);
    } catch {
      warn(`journal write failed for ${run}`);
    }
  }

  /**
   * 引擎正常收尾的统一入口（.then 路径）：先持久助手消息与 journal、再封注册表终态。
   * 持久失败就地降级 failed+存储码（不谎报进程重启）、绝不外抛——then 里抛出会被 .catch
   * 接住，catch 里同一故障再抛就是 unhandled rejection，run 反而停在非终态。
   * 取消优先由 registry 保证：cancelRequested 时 finish 拒非 cancelled 终态。
   */
  async function persistAndFinish(runId: RunId, session: SessionId, status: RunOutcome["status"], reason: VshErrorCode | undefined, text?: string, stopReason?: StopReason): Promise<void> {
    try {
      if (text) {
        await sessions.appendMessage(session, {
          id: `${runId}-assistant`,
          role: "assistant",
          runId,
          content: [{ type: "text", text }],
          ...(stopReason ? { stopReason } : {}),
          createdAt: new Date().toISOString(),
        });
      }
      if (runs.get(runId)?.terminal !== false) return;
      await sessions.recordRunFinish(runId, status, reason, text);
      runs.finish(runId, status, reason);
    } catch {
      if (runs.get(runId)?.terminal !== false) return;
      await writeFailure(runId, "VSH_E_STORAGE_WRITE_FAILED");
      runs.finish(runId, "failed", "VSH_E_STORAGE_WRITE_FAILED");
    }
  }
  return {begin,writeFailure,persistAndFinish};
}
