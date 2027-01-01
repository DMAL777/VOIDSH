import { randomUUID } from 'node:crypto';
import type { AuthorizationRequest, RunId, RunStatus, VshEvent, VshErrorCode } from '@voidsh/contracts';
import type { ToolDispatcher } from '@voidsh/core';
import type { EnginePorts } from '@voidsh/engine-pi';
import type { PiRun } from './adapters/pi-events.ts';
import type { Gateway, ServiceFactories } from './registry.ts';
import { resolveCall, type attachPolicy } from './builtins/policy.ts';

interface HostPorts {
  gateway: Pick<Gateway,'streamFnFor'>;
  model: EnginePorts['model'];
  transform: ServiceFactories['context'];
  policy: ReturnType<typeof attachPolicy>;
  bash: boolean;
  active(): boolean;
  beforeStep(): boolean;
  onStatus?: (status:number) => void;
  publish(event: VshEvent): void;
  changeStatus(run: RunId, status: RunStatus): void;
}

export function enginePorts(host: HostPorts, runId: RunId, signal: AbortSignal, connectionId: string, dispatcher: ToolDispatcher<AuthorizationRequest>, pi?: PiRun): EnginePorts {
  // 网关的具体失败码只经这个闭包交给本次 run 的引擎；run 之间互不共享。

  // 工作区可重新装配工具，描述与执行必须取自同一份运行级注册表。
  const descriptors = structuredClone(dispatcher.descriptors()).filter(t => !pi || pi.visible(t.name));
  const ready = new Set<string>();
  let gatewayFailure: VshErrorCode | undefined;
  const ports: EnginePorts = {
    beforeStep: () => host.beforeStep(),
    emit: (event) => host.publish(event),
    gatewayFailure: () => gatewayFailure,
    // 模型出口只有一个：连接 ID 决定端点与凭据引用，扩展与引擎都拿不到 base URL 之外的自由。
    streamFn: host.gateway.streamFnFor(connectionId, (code) => {
      gatewayFailure = code;
    }, host.onStatus),
    model: host.model,
    ...(pi ? { piEvent: pi.report, thinkingLevel: pi.thinking() } : {}),
    transformContext: pi ? async messages => {
      const transformed = await host.transform(messages);
      return (await pi.report({ type: 'context', messages: transformed })).messages as typeof messages;
    } : host.transform,
    validateRawArgs: (tool, raw) => dispatcher.validateRawArgs(tool, raw),
    toolDescriptors: () => structuredClone(descriptors),
    beforeToolCall: async (r, id, tool, args, waitSignal) => {
      const combined = AbortSignal.any([signal, waitSignal]);
      try {
        if (pi) {
          const allowed = r === runId && await pi.check(id, tool, args, async title => {
            const policy = host.policy!;
            const request = policy.interceptor.request({ runId, callId: `pi-${randomUUID()}`, operation: `pi.${tool}`,
              capability: 'pi.approval', external: true, normalizedTarget: `Pi / ${tool}` }, args);
            if (!request) return false;
            const blocked = await resolveCall(request, combined, state => host.changeStatus(r, state),
              req => policy.waitForAuthorization(req, runId, combined, args, {
                preview: () => `Pi 扩展 · 仅允许一次，仍须通过宿主策略
${title.slice(0, 2048)}
${JSON.stringify(args).slice(0, 8192)}`,
              }), (key, decision) => policy.settle(r, key, decision));
            return !blocked;
          }, combined);
          if (!allowed) return { block: true, reason: 'Pi 扩展未允许此次操作' };
        }
        const request = await dispatcher.prepareCall(r, id, tool, args, combined);
        const policy = host.policy;
        if (!policy) return undefined;
        const blocked = await resolveCall(request, combined, state => host.changeStatus(r, state),
          req => policy.waitForAuthorization(req, runId, combined, args, dispatcher),
          (requestId, decision) => policy.settle(r, requestId, decision));
        if (pi && !blocked) ready.add(id);
        return blocked;
      } catch {
        return { block: true, reason: "工具调用准备失败，操作未执行" };
      }
    },
    runTool: async (r, callId, tool, args, toolSignal) => {
      if (pi && (r !== runId || !ready.delete(callId) || !pi.consume(callId, tool, args))) {
        return { callId, ok: false, content: 'Pi 扩展未授权或参数发生变化', errorCode: 'VSH_E_POLICY_DENIED' as const };
      }
      return dispatcher.execute(r, callId, tool, args, AbortSignal.any([signal, toolSignal]));
    },
    status: (status) => host.changeStatus(runId, status),
  };
  if (host.bash && descriptors.some(d => d.name === 'bash' && d.capability === 'shell.bash')) {
    pi?.bindBash(async (args, cancel) => {
      const id = `pi-exec-${randomUUID()}`;
      if (!host.active() || ports.validateRawArgs('bash', args)) throw Error('Bash 请求无效');
      const block = await ports.beforeToolCall(runId, id, 'bash', args, cancel);
      if (block) throw Error(block.reason);
      return (await ports.runTool(runId, id, 'bash', args, cancel)).details;
    });
  }
  return ports;
}
