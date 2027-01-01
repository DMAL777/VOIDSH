import type { AuthorizationRequest, ModelConnectionSpec, RunBudget, VshErrorCode } from '@voidsh/contracts';
import type { ToolDispatcher } from '@voidsh/core';
import type { ServiceOverrides } from './registry.ts';
import type { PiExtension } from './adapters/pi-events.ts';
import type { PolicyFactory } from './builtins/policy.ts';
import type { PluginConfig } from './plugins.ts';
import type { AutoCompact } from './compact-coordinator.ts';


export interface RuntimeConfig {
  contextWorkspace?: boolean;
  runtimeMeter?: boolean;
  autoCompact?: AutoCompact;
  budget?: RunBudget;
  retention?: {maxCompletedRuns?:number; maxCompletedEvents?:number};
  connection?: ModelConnectionSpec;
  /**
   * 额外已批准连接。M0 用它注册同一 mock 节点上的场景端点（工具、重定向、断流、鉴权失败），
   * 好让网关与引擎走完全相同的代码路径；真实部署按需注册，不会自动发现。
   */
  extraConnections?: ModelConnectionSpec[];
  fileRoots: string[];
  backupDir: string;
  /** 受保护的数据库目录。测试可省略或显式传 :memory:。 */
  storeDir?: string;
  /** S04（task-31）：显式只读演示（VSH_DEMO_READONLY=1）——注册表与模型声明都只有 read。 */
  readOnlyDemo?: boolean;
  systemPrompt?: string;
  /** 仅供可信装配端注入，不从网页、模型或会话数据解析。 */
  plugins?: PluginConfig;
  services?: ServiceOverrides;
  piFlags?: Record<string, boolean | string>;
  piExtensions?: readonly PiExtension[];
  managedPolicy?: import('./builtins/policy-plugin.ts').PolicyPlugin;
  policy?: PolicyFactory | false;
  files?: false;
  fileDiscovery?: boolean;
  /** 嵌入方显式启用，标准宿主默认开启。 */
  bash?: boolean | string;
  tools?: (dispatcher: ToolDispatcher<AuthorizationRequest>) => void;
}

/** 运行时已随所属上下文释放：旧引用不得再开新运行（带 code，供调用方分类）。 */
export class RuntimeUnavailableError extends Error {
  readonly code: VshErrorCode = "VSH_E_ENGINE_UNAVAILABLE";
  constructor(message = "runtime is no longer available") {
    super(message);
    this.name = "RuntimeUnavailableError";
  }
}

export function validateConfig(config:RuntimeConfig):RuntimeConfig {
    if (config.readOnlyDemo && config.plugins && Object.keys(config.plugins.catalog).length) {
      throw new Error("只读演示不允许附加插件");
    }
    if (config.piExtensions?.length && (config.policy === false || config.readOnlyDemo)) throw new Error('Pi 扩展需要标准审批宿主');
    const result = config.piExtensions ? { ...config, piExtensions: config.piExtensions.slice() } : config;
    if (config.budget) {
      for (const [key,value] of Object.entries(config.budget)) {
        if (!Number.isSafeInteger(value) || value <= 0 || (key==='timeoutMs' && value>2147483647)) throw RangeError('无效运行预算');
      }
      return {...result,budget:{...config.budget}};
    }
    return result;
}
