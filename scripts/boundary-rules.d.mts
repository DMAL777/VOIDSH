// 边界规则引擎的类型声明（引擎本身是 .mjs；这里只声明给测试与 CLI 用的部分，
// 与 tools/mock-model-server.d.mts 同一办法）。
export interface AreaConfig {
  external: string[];
  node: string[];
  /** 入站受限区（inboundOnly）里网络模块允许具名导入的符号清单。 */
  nodeSymbols?: Record<string, string[]>;
  /** true = 网络模块只许清单内具名符号与类型（host/tools，主审 R1）。 */
  inboundOnly?: boolean;
  deps: string[];
  note: string;
}

export interface Violation {
  rule: string;
  file: string;
  found: string;
  why: string;
}

export declare const AREA_CONFIG: Record<string, AreaConfig>;
export declare const EGRESS_EXEMPT: Record<string, string>;
export declare function collectImports(text: string, fileName: string): string[];
export declare function packageNameOf(spec: string): string;
export declare function analyzeSource(input: { area: string; relFile: string; text: string; root: string }): Violation[];