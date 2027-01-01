import path from 'node:path';
import { ToolDispatcher, type RunRegistry } from '@voidsh/core';
import type { AuthorizationRequest, VshEvent } from '@voidsh/contracts';
import { bashTool, findBash } from './builtins/services/bash.ts';
import { keyDirectory } from './builtins/services/providers.ts';
import type { RuntimeConfig } from './runtime-config.ts';
import type { attachPolicy } from './builtins/policy.ts';
import type { ServiceRegistry } from './registry.ts';

/** 每个显式 cwd 独立构建工具，绝不修改进程 cwd 或共享文件批准快照。 */
export function workspaceTools(config:RuntimeConfig, services:ServiceRegistry, runs:RunRegistry,
  policy:ReturnType<typeof attachPolicy>, publish:(event:VshEvent)=>void, warn:(message:string)=>void) {
  const dir=config.storeDir;
  const protectedDirs=dir && dir!==':memory:' ? [dir,keyDirectory] : [keyDirectory];
  const workspace=services.get('workspace')({protectedDirs:[config.backupDir,...protectedDirs].map(dir=>path.resolve(dir))});
  const requested=!config.readOnlyDemo && (config.bash===true || typeof config.bash==='string');
  const bashPath=requested ? findBash(typeof config.bash==='string'?config.bash:undefined) : undefined;
  if (requested && !bashPath) warn('未发现 Bash，已跳过 bash 工具。可设置 VSH_BASH_PATH');
  function build(roots:string[]) {
    const dispatcher=new ToolDispatcher<AuthorizationRequest>(runs,policy?.interceptor);
    // requireApprovalSnapshots：宿主侧覆盖类调用必须带着批准版本快照进执行入口，缺失即拒（P055 fail-closed）。
    config.tools?.(dispatcher);
    if (config.files !== false) {
      const files = services.get("files")({ roots, protectedDirs: protectedDirs, backupDir: config.backupDir, requireApprovalSnapshots: true }, (notice) => {
        publish({ type: "file_change", runId: notice.runId, callId: notice.callId, kind: notice.kind, target: notice.target, bytes: notice.bytes, recoverable: notice.recoverable });
      });
      files.register(dispatcher, config.readOnlyDemo, config.fileDiscovery ? "pi-discovery" : "pi");
    }
    if (bashPath) {
      const connections = [...config.connection ? [config.connection] : [], ...config.extraConnections ?? []];
      dispatcher.register(bashTool(bashPath, path.resolve(roots[0]!), connections.map(c => c.credentialRef)));
    }
    return dispatcher;
  }
  const defaults=build(config.fileRoots);
  function forRun(cwd?:string) {
    if (cwd===undefined) return defaults;
      try {
        if (workspace.validate(cwd) !== cwd) throw new Error();
        workspace.assertSafe(cwd);
      } catch {
        throw Object.assign(new Error("工作目录已失效"), { code: "VSH_E_WORKSPACE_INVALID" });
      }
    return build([cwd]);
  }
  return {workspace,defaults,forRun,bash:!!bashPath};
}
