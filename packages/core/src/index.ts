/** @voidsh/core 的包入口：只导出宿主需要的内部件，其余留在各自模块内。 */
export { AuthorizationBroker } from "@voidsh/policy";
export { RunRegistry } from "./run-registry.ts";
export { ToolDispatcher } from "./tools.ts";
export type { DispatchResult, RegisteredTool, TargetResolver, ToolExecutor } from "./tools.ts";
export type { SessionRepository, RunJournalEntry } from "./session-repository.ts";
