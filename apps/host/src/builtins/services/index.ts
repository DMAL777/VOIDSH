import type { Context } from "@deepseek-ai/cordis";
import { PiEngine } from "@voidsh/engine-pi";
import { ModelGateway } from "@voidsh/model-gateway";
import { FilePolicy } from "@voidsh/policy";
import { ServiceRegistry } from "../../registry.ts";
import type { ServiceFactories, ServiceOverrides } from "../../registry.ts";
import { summarize } from './compaction.ts';
import { transformContext } from "./context.ts";
import { FileTools } from "./file-tools.ts";
import { SQLiteStore } from "./session-store.ts";
import { SQLiteWorkspaces, validateWorkspacePath } from "./workspace.ts";

const defaults: ServiceFactories = {
  gateway: options => new ModelGateway(options),
  engine: ports => new PiEngine(ports),
  context: transformContext,
  compaction: summarize,
  workspace({ protectedDirs }) {
    const guard = new FilePolicy([], protectedDirs);
    return {
      validate: validateWorkspacePath,
      assertSafe: path => guard.assertSafe(path),
      createRegistry(db) {
        return new SQLiteWorkspaces(db, path => this.assertSafe(path), path => this.validate(path));
      },
    };
  },
  storage: (dir, workspace) => new SQLiteStore(dir, undefined, db => workspace.createRegistry(db)),
  files: (config, onChange) => new FileTools(config, onChange),
};

export function createBuiltinRegistry(overrides: ServiceOverrides = {}, ctx?: Context): ServiceRegistry {
  return new ServiceRegistry(defaults, overrides, ctx);
}
