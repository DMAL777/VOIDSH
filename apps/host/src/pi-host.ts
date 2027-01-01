import { PiSession } from './adapters/pi-session.ts';
import { openPi, type PiExtension } from './adapters/pi-events.ts';
import { historyTokens } from './builtins/services/compaction.ts';
import type { ToolDescriptor } from '@voidsh/contracts';
import type { CompactCoordinator } from './compact-coordinator.ts';
import type { Storage, Gateway, WorkspaceService } from './registry.ts';

interface PiPorts {
  extensions: readonly PiExtension[];
  flags: Record<string,boolean|string>;
  compacting: CompactCoordinator;
  sessions: Pick<Storage,'sessionCwd'|'history'>;
  workspace: Pick<WorkspaceService,'assertSafe'>;
  defaultCwd: string;
  resources(): {tools:ToolDescriptor[];models:Map<string,ReturnType<Gateway['buildModel']>>};
  allowed(): ReadonlySet<string> | undefined;
  model(id:string): ReturnType<Gateway['buildModel']>;
  defaultConnection(): string;
  sessionList(): Promise<string[]>;
  createSession(): Promise<{id:string}>;
  reloadResources(): void;
}

export class PiHost {
  private readonly host: PiPorts;
  constructor(host: PiPorts) { this.host=host; }
  private readonly piSessions = new Map<string, PiSession>();
  tools: string[] = [];
  commands: { name: string; description: string }[] = [];
  dispose() { this.piSessions.clear(); }
  async probe() {
    if (!this.host.extensions.length) return;
    const {tools,models}=this.host.resources();
    const probe=await openPi(this.host.extensions,tools,'',this.host.defaultCwd,true,{models:[...models.values()], flags:this.host.flags});
    try { this.commands=probe.list(); this.tools=probe.extra.map(t=>t.name); } finally {await probe.close();}
  }
  async piBindings(session: string, connection = this.host.defaultConnection()) {
    const history = await this.host.sessions.history(session);
    const state = this.piSessions.get(session) ?? new PiSession();
    this.piSessions.set(session, state);
    const effective = this.host.compacting.context(this.host.compacting.snapshot(session, history));
    const contextTokens = historyTokens(effective.history, 'summary' in effective ? effective.summary : '');
    return { contextTokens, session: state, history, flags: this.host.flags, models: [...this.host.resources().models.values()],
      current: this.host.resources().models.get(connection) ?? this.host.model(connection) };
  }
  async command(session: string, name: string, args: string, currentConnection?: string): Promise<{text:string; editor?:string | undefined; destination?:string; connection?:string}> {
    const allowed=this.host.allowed();
    if ((name !== 'compact' && !this.commands.some(c => c.name === name))) throw new Error('未知扩展命令');
    const cwd = await this.host.sessions.sessionCwd(session) ?? this.host.defaultCwd;
    this.host.workspace.assertSafe(cwd);
    let destination: string | undefined;
    const bindings = await this.piBindings(session, currentConnection);
    const pi = await openPi(this.host.extensions, this.host.resources().tools, session, cwd, false, {
      ...bindings, ...(allowed ? { allowed: allowed } : {}),
      switchSession: async id => {
        if (destination || (id !== undefined && !(await this.host.sessionList()).includes(id))) return false;
        destination = id ?? (await this.host.createSession()).id;
        return true;
      }, reload: () => this.host.reloadResources(),
    });
    try {
      if (name === 'compact') {
        try { return { text: await this.host.compacting.manual(session,currentConnection ?? this.host.defaultConnection(),{customInstructions:args},pi,args.trim() === 'undo') }; }
        catch (error) {
          const reason = error instanceof Error && ['没有新的完整轮次','会话忙','扩展取消压缩','存储不支持压缩'].includes(error.message) ? error.message : '摘要生成或保存失败';
          return { text:`${reason}，历史保持不变` };
        }
      }
      let text = await pi.command(name, args);
      const selected = pi.info.model;
      const connection = selected && (selected.id !== bindings.current.id || selected.baseUrl !== bindings.current.baseUrl) ? [...this.host.resources().models].find(([,m]) =>
        m.id === selected.id && m.provider === selected.provider && m.baseUrl === selected.baseUrl)?.[0] : undefined;
      if (pi.pending.length) text = [text, await this.host.compacting.manual(session,connection ?? currentConnection ?? this.host.defaultConnection(),pi.pending.shift()!,pi)].filter(Boolean).join('\n');
      return { text, ...(connection ? { connection } : {}), ...(destination ? { destination } : {}), editor: pi.info.editor?.slice(0, 65536) };
    } finally { await pi.close(); }
  }
}
