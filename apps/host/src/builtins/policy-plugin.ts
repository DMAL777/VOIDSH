import type { Context } from '@deepseek-ai/cordis';
import type { HttpRequests, PolicyMode, PolicyStatus } from '@voidsh/contracts';
import type { PolicyHook } from '@voidsh/policy';
import { DatabaseSync } from 'node:sqlite';
import { databasePath } from './services/session-store.ts';
import { mountPlugin } from '../plugins.ts';

type Settings = Pick<PolicyStatus,'enabled'|'mode'|'version'>;
type Fault = NonNullable<PolicyStatus['fault']>;
export type PolicyPlugin = (ctx:Context, mode:PolicyMode) => PolicyHook | Promise<PolicyHook>;
export const builtinPolicyPlugin:PolicyPlugin = (_, mode) => action => {
  if (mode === 'yolo') return {decision:'allow',reason:'自动执行'};
  if (!action.external && action.capability === 'file.read') return {decision:'allow',reason:'工作区读取'};
  return mode === 'ask' ? {decision:'ask',reason:'需用户确认'} : {decision:'deny',reason:'只读限制'};
};
function valid(s:Partial<Settings>):s is Settings {
  return typeof s.enabled==='boolean' && (s.mode==='ask'||s.mode==='read-only'||s.mode==='yolo') &&
    Number.isSafeInteger(s.version) && s.version!>=0;
}
type Instance = { hook?: PolicyHook; live:boolean; releases:Array<()=>void|Promise<void>> };
// 策略作用于所有配置。仅有明确的停用记录时允许无提供者运行，失联与主动停用分开处理。
export class PolicyController {
  private ctx:Context;
  private plugin:PolicyPlugin;
  private state:Settings={enabled:true,mode:'ask',version:0};
  private db?:DatabaseSync;
  private fault:Fault|undefined;
  private instance:Instance|undefined;
  private busy=false;
  private closed=false;
  constructor(ctx:Context, dir:string, plugin:PolicyPlugin=builtinPolicyPlugin){
    this.ctx=ctx;
    this.plugin=plugin;
    ctx.effect(()=>()=>this.dispose());
    try {
      this.db=new DatabaseSync(databasePath(dir,'policy.sqlite'));
      this.db.exec(`CREATE TABLE IF NOT EXISTS policy_settings (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, mode TEXT NOT NULL, version INTEGER NOT NULL)`);
      this.db.exec('CREATE TABLE IF NOT EXISTS policy_fault(id INTEGER PRIMARY KEY CHECK(id=1), code TEXT NOT NULL)');
      const row=this.db.prepare('SELECT enabled,mode,version FROM policy_settings WHERE id=1').get();
      if(row){
        const settings={enabled:row.enabled===1,mode:row.mode as PolicyMode,version:row.version as number};
        if((row.enabled!==0 && row.enabled!==1)||!valid(settings)||settings.version===0) throw Error('invalid policy');
        this.state=settings;
      }
      const fault=this.db.prepare('SELECT code FROM policy_fault WHERE id=1').get()?.code;
      if(fault!==undefined){
        if(!['load','reload','evaluate','unloaded'].includes(String(fault)))throw Error('invalid fault');
        this.fault=fault as Fault;
      }
    } catch {this.fail('storage');}
  }
  private fail(code:Fault){
    if(!this.closed && this.fault!==code) {
      this.fault=code;
      if(code!=='storage')try{
        this.db!.prepare('INSERT OR REPLACE INTO policy_fault VALUES(1,?)').run(code);
      }catch{this.fault='storage';}
      this.ctx.logger.warn(`策略故障，拒绝执行 (${code})`);
    }
  }
  status():PolicyStatus {
    const fault=this.closed?'unloaded':this.fault;
    return {...this.state,effective:fault||this.busy?'deny':this.state.enabled?this.state.mode:'yolo',...(fault?{fault}:{})};
  }
  evaluate:PolicyHook=action=>{
    const denied={decision:'deny',reason:'策略不可用'} as const;
    if(this.closed||this.busy||this.fault) return denied;
    if(!this.state.enabled) return {decision:'allow',reason:'无策略插件 / YOLO'};
    const active=this.instance;
    if(!active?.live || !active.hook){this.fail('unloaded');return denied;}
    try {
      const result=active.hook(action);
      if(result instanceof Promise){void result.catch(()=>{});throw Error('async policy');}
      const {decision,reason}=result;
      if(!['allow','deny','ask'].includes(decision)||typeof reason!=='string'||!reason.trim()||!active.live) throw Error('invalid policy');
      return {decision,reason};
    } catch {this.fail('evaluate');return denied;}
  };
  async start(){if(!this.fault) await this.replace(this.state,false);}
  async configure(input:HttpRequests['policy']){
    if(!input||this.closed||this.busy||this.fault==='storage'||!valid(input)||input.version!==this.state.version||
       ((!input.enabled||input.mode==='yolo') && input.confirmYolo!==true)) throw Error('invalid policy change');
    await this.replace({enabled:input.enabled,mode:input.mode,version:input.version+1},true);
    if(this.fault||this.closed)throw Error('policy failed');
    return this.status();
  }
  private async release(item?:Instance){
    if(item) for(const dispose of item.releases.splice(0))try{await dispose();}catch{this.fail('unloaded');}
  }
  private async replace(next:Settings,save:boolean){
    const candidate:Instance={live:false,releases:[]};
    this.busy=true;
    let stage:Fault=save?'reload':'load';
    try {
      if(next.enabled) await mountPlugin(this.ctx,{name:'voidsh-policy-provider'},{mode:next.mode},async ctx=>{
        candidate.live=true;
        ctx.effect(()=>()=>{
          candidate.live=false;
          if(this.instance===candidate)this.fail('unloaded');
        });
        const hook=await this.plugin(ctx,next.mode);
        if(typeof hook!=='function')throw Error('missing policy');
        candidate.hook=hook;
      },candidate.releases);
      if(this.closed||(next.enabled&&(!candidate.live||!candidate.hook)))throw Error('unloaded');
      if(save){
        stage='storage';
        this.db!.exec('BEGIN IMMEDIATE');
        try{
          const result=this.db!.prepare(`INSERT INTO policy_settings VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,mode=excluded.mode,version=excluded.version WHERE version=excluded.version-1`).run(+next.enabled,next.mode,next.version);
          if(result.changes!==1)throw Error('conflict');
          this.db!.exec('DELETE FROM policy_fault; COMMIT');
        }catch(e){this.db!.exec('ROLLBACK');throw e;}
      }
      const previous=this.instance;
      this.instance=next.enabled?candidate:undefined;
      this.state=next;
      this.fault=undefined;
      await this.release(previous);
    } catch {this.fail(stage);await this.release(candidate);}
    finally {this.busy=false;}
  }
  async dispose(){
    if(this.closed)return;
    this.closed=true;
    this.db?.close();
    await this.release(this.instance);
  }
}
