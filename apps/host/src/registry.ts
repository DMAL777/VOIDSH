import { Context } from "@deepseek-ai/cordis";
import type { DatabaseSync } from "node:sqlite";
import type { SessionRepository } from "@voidsh/core";
import type { EnginePorts, PiEngine } from "@voidsh/engine-pi";
import type { GatewayOptions, ModelGateway } from "@voidsh/model-gateway";
import type { FileChangeNotice, FileToolConfig, FileTools } from "./builtins/services/file-tools.ts";
import type { SessionWorkspaces, SQLiteStore } from "./builtins/services/session-store.ts";

// 仅声明宿主消费的结构；替换件不必继承内置类，也不需要实现其私有状态。
export type Storage = SessionRepository & Partial<Pick<SQLiteStore, "readTranscript" | "writeTranscript" | "referencedUploads" | "readPiMetadata" | "writePiMetadata" | "readProviders" | "writeProviders" | "readQueue" | "writeQueue" | "latestCompact" | "saveCompact" | "undoCompact" | "pendingCompact" | "acceptCompact" | "rejectCompact" |
  "branchLinks" | "branchText" | "claimRetry" | "retryResult" | "appendRunEvent" | "readRunEvents" | "readToolTraces" | "readRun" | "readSessionRuns" | "renameSession" | "moveSessionGroup">> & { recoverInterrupted?(): ReadonlySet<string> } & Pick<SQLiteStore,
  "workspaces" | "sessionCwd" | "saveApproval" | "resolveApproval" | "listApprovals">;
export type Gateway = Pick<ModelGateway,
  "addConnection" | "listConnections" | "buildModel" | "streamFnFor" | "egress"> & Partial<Pick<ModelGateway, "removeConnection" | "discoverModels">>;
export type Engine = Pick<PiEngine, "run" | "abort">;
export type Files = Pick<FileTools, "register">;

export interface WorkspaceService {
  validate(input: string): string;
  assertSafe(canonical: string): void;
  /** 仅供 SQLite 存储适配器使用，保证工作区绑定与新建会话共用事务。 */
  createRegistry(db: DatabaseSync): SessionWorkspaces;
}

export interface ServiceFactories {
  compaction: import('./builtins/services/compaction.ts').Summarize;
  gateway: (options: GatewayOptions) => Gateway;
  engine: (ports: EnginePorts) => Engine;
  context: NonNullable<EnginePorts["transformContext"]>;
  workspace: (options: { protectedDirs: string[] }) => WorkspaceService;
  storage: (dir: string | undefined, workspace: WorkspaceService) => Storage;
  files: (config: FileToolConfig, onChange: (notice: FileChangeNotice) => void) => Files;
}
export type ServiceOverrides = Partial<ServiceFactories>;

/** Cordis 4.3 的 apply 在下一个微任务启动。把同步装配登记在子 Fiber 的
 * effect 上，连尚未激活就被撤销的子作用域也可以清理。省略 ctx 兼容独立调用。 */
export function mountBuiltin(ctx: Context | undefined, name: string, setup: () => () => void) {
  const child = ctx?.plugin({ name: `voidsh-${name}`, apply: () => {} });
  let cleanup: (() => void) | undefined;
  const release = () => {
    const fn = cleanup;
    cleanup = undefined;
    fn?.();
  };
  try {
    if (child) child.effect(() => { cleanup = setup(); return release; });
    else cleanup = setup();
  } catch (error) {
    void child?.dispose();
    throw error;
  }
  let closing: Promise<void> | undefined;
  return () => {
    if (!closing) {
      closing = Promise.resolve().then(async () => { await child?.dispose(); });
      release();
    }
    return closing;
  };
}

type BuiltinServices = { [K in keyof ServiceFactories as `voidsh:${K}`]: ServiceFactories[K] };
declare module '@deepseek-ai/cordis' {
  interface Context extends BuiltinServices {}
}

/** 宿主同步取得工厂，其他插件用 inject: ['voidsh:engine'] 等声明依赖。 */
export class ServiceRegistry {
  readonly #owner: Context;
  #closing?: Promise<void>;
  #active = true;

  constructor(defaults: ServiceFactories, overrides: ServiceOverrides = {}, ctx = new Context()) {
    const factories = { ...defaults, ...overrides };
    const keys = Object.keys(factories) as Array<keyof ServiceFactories>;
    for (const key of keys) {
      if (!Object.hasOwn(defaults, key) || typeof factories[key] !== 'function') {
        throw new TypeError(`invalid service factory: ${key}`);
      }
    }
    this.#owner = ctx.plugin({ name: 'voidsh-services', apply: () => {} }).ctx;
    this.#owner.effect(() => () => { this.#active = false; });
    try {
      for (const key of keys) {
        this.#owner.provide(`voidsh:${key}`, new Proxy(factories[key], {
          apply: (target, receiver, args) => {
            if (!this.#active) throw new Error(`inactive builtin: ${key}`);
            return Reflect.apply(target, receiver, args);
          },
        }));
      }
    } catch (error) {
      void this.dispose();
      throw error;
    }
  }

  get<K extends keyof ServiceFactories>(name: K): ServiceFactories[K] {
    // 构造期 provider 尚未 ACTIVE，只有同步装配入口允许提前读取。
    const factory = this.#owner.get(`voidsh:${name}`, false);
    if (!this.#active || !factory) throw new Error(`inactive builtin: ${name}`);
    return factory as ServiceFactories[K];
  }

  dispose(): Promise<void> {
    this.#active = false;
    return this.#closing ??= Promise.resolve(this.#owner.fiber.dispose());
  }
}
