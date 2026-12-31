import type { DatabaseSync } from "node:sqlite";
import type { SessionRepository } from "@voidsh/core";
import type { EnginePorts, PiEngine } from "@voidsh/engine-pi";
import type { GatewayOptions, ModelGateway } from "@voidsh/model-gateway";
import type { FileChangeNotice, FileToolConfig, FileTools } from "./builtins/services/file-tools.ts";
import type { SessionWorkspaces, SQLiteStore } from "./builtins/services/session-store.ts";

// 仅声明宿主消费的结构；替换件不必继承内置类，也不需要实现其私有状态。
export type Storage = SessionRepository & Pick<SQLiteStore,
  "workspaces" | "sessionCwd" | "saveApproval" | "resolveApproval" | "listApprovals">;
export type Gateway = Pick<ModelGateway,
  "addConnection" | "listConnections" | "buildModel" | "streamFnFor" | "egress">;
export type Engine = Pick<PiEngine, "run" | "abort">;
export type Files = Pick<FileTools, "register">;

export interface WorkspaceService {
  validate(input: string): string;
  assertSafe(canonical: string): void;
  /** 仅供 SQLite 存储适配器使用，保证工作区绑定与新建会话共用事务。 */
  createRegistry(db: DatabaseSync): SessionWorkspaces;
}

export interface ServiceFactories {
  gateway: (options: GatewayOptions) => Gateway;
  engine: (ports: EnginePorts) => Engine;
  context: NonNullable<EnginePorts["transformContext"]>;
  workspace: (options: { protectedDirs: string[] }) => WorkspaceService;
  storage: (dir: string | undefined, workspace: WorkspaceService) => Storage;
  files: (config: FileToolConfig, onChange: (notice: FileChangeNotice) => void) => Files;
}
export type ServiceOverrides = Partial<ServiceFactories>;

/** 按宿主实例封存工厂。只在装配时覆盖；工厂抛错不静默回退到默认实现。 */
export class ServiceRegistry {
  readonly #factories: Readonly<ServiceFactories>;

  constructor(defaults: ServiceFactories, overrides: ServiceOverrides = {}) {
    const factories = { ...defaults, ...overrides };
    for (const key of Object.keys(factories)) {
      if (!Object.hasOwn(defaults, key) || typeof factories[key as keyof ServiceFactories] !== "function") {
        throw new TypeError(`invalid service factory: ${key}`);
      }
    }
    this.#factories = Object.freeze(factories);
  }

  get<K extends keyof ServiceFactories>(name: K): ServiceFactories[K] {
    return this.#factories[name];
  }
}
