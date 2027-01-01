import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ModelConnectionSpec, ModelMetadata } from '@voidsh/contracts';
import { GatewayError, isLoopback, parseConnection, type ModelGateway } from '@voidsh/model-gateway';
import type { Gateway, Storage } from '../../registry.ts';

type Protocol = NonNullable<ModelConnectionSpec['protocol']>;
type Endpoint = { baseUrl:string; protocol:Protocol; apiKey:string; noAuth:boolean };
type Metadata = Record<string,ModelMetadata & {uid:string}>;
type Provider = Endpoint & { id:string; name:string; generation:string; models:string[]; enabled:string[]; metadata:Metadata };
type Form = Record<string, unknown>;
export const keyDirectory = path.join(homedir(), '.voidsh', 'keys');
export class SettingsError extends Error {
  status:number;
  constructor(message:string, status=400) { super(message); this.status=status; }
}

// 本机独立主密钥不随项目数据库复制。读取已有设置时绝不自动生成替代密钥。
function localKey(create:boolean) {
  const file=path.join(keyDirectory,'providers-v1');
  if (create) mkdirSync(keyDirectory,{recursive:true,mode:0o700});
  if (!lstatSync(keyDirectory).isDirectory()) throw Error('invalid key directory');
  if (create && !lstatSync(file,{throwIfNoEntry:false})) writeFileSync(file,randomBytes(32),{flag:'wx',mode:0o600});
  const stat=lstatSync(file);
  if (!stat.isFile() || stat.nlink!==1 || stat.size!==32) throw Error('invalid key');
  return readFileSync(file);
}

function list(value:unknown) {
  if (!Array.isArray(value) || value.length>5000 || value.some(id=>typeof id!=='string' || !id.trim() || id.length>256 || /[\x00-\x1f\x7f]/.test(id))) {
    throw new SettingsError('模型列表无效，每个模型 ID 最多 256 字符');
  }
  const ids:string[]=value.map(id=>id.trim());
  if(new Set(ids).size!==ids.length) throw new SettingsError('模型 ID 重复');
  return ids;
}
function record(value:unknown):value is Form {
  return !!value && typeof value==='object' && !Array.isArray(value);
}
function metadataFor(models:Set<string>, input:unknown, old?:Provider):Metadata {
  if(input!==undefined && (!record(input) || Object.keys(input).some(id=>!models.has(id)))) {
    throw new SettingsError('模型元数据无效或模型不存在');
  }
  const known=new Set(Object.values(old?.metadata??{}).map(m=>m.uid));
  return Object.fromEntries([...models].map(id=>{
    // 老客户端省略元数据时按 ID 继承；新版明确提交无 uid 的条目表示新建。
    const previous=old && Object.hasOwn(old.metadata,id) ? old.metadata[id] : undefined;
    const item=input && Object.hasOwn(input,id) ? input[id] : previous??{};
    if(!record(item) || Object.keys(item).some(k=>!['uid','name','contextWindow'].includes(k))) throw new SettingsError('模型元数据格式无效');
    const {uid,name,contextWindow}=item;
    if(uid!==undefined && (typeof uid!=='string' || !known.delete(uid))) throw new SettingsError('模型身份无效或重复');
    const meta:ModelMetadata & {uid:string}={uid:uid??`custom-${randomUUID()}`};
    if(name!==undefined) {
      if(typeof name!=='string' || name.length>256 || /[\x00-\x1f\x7f]/.test(name)) throw new SettingsError('模型名称无效，最多 256 字符');
      if(name.trim()) meta.name=name.trim();
    }
    if(contextWindow!==undefined) {
      if(typeof contextWindow!=='number' || !Number.isSafeInteger(contextWindow) || contextWindow<=4096) throw new SettingsError('上下文窗口必须是大于 4096 的安全整数');
      meta.contextWindow=contextWindow;
    }
    return [id,meta];
  }));
}
function spec(target:Endpoint, id:string, modelId:string, credentialRef:string):ModelConnectionSpec {
  return {id,modelId,credentialRef,noAuth:target.noAuth,adapter:'openai-compatible',protocol:target.protocol,baseUrl:target.baseUrl,
    connectTimeoutMs:15000,streamIdleTimeoutMs:120000};
}
function links(p:Provider) {
  return p.enabled.map(model=>{
    const {uid,contextWindow}=p.metadata[model]!;
    const connection=spec(p,uid,model,`provider:${p.generation}`);
    if(contextWindow!==undefined) connection.contextWindow=contextWindow;
    return connection;
  });
}
function firstEnabled(rows:Provider[]) {
  const provider=rows.find(p=>p.enabled.length);
  return provider?.metadata[provider.enabled[0]!]!.uid??'';
}
function migrate(data:Provider[] | {rows:Provider[];defaultId:string}) {
  if(!Array.isArray(data)) return data;
  // v1 没有 uid，沿用原算法恢复已存会话的连接引用，下一次保存才写入新格式。
  const rows=data.map(p=>({...p,noAuth:false,metadata:Object.fromEntries(p.models.map(model=>[
    model,{uid:`custom-${p.generation}-${createHash('sha256').update(model).digest('hex').slice(0,20)}`}
  ]))}));
  return {rows,defaultId:firstEnabled(rows)};
}

export class ProviderSettings {
  private rows:Provider[]=[];
  private revision=0;
  private currentDefault='';
  private summaries=new Map<string,{providerId:string;providerName:string;displayName:string}>();
  private gateway:Gateway & Partial<Pick<ModelGateway,'replaceConnections'>>;
  private store:Storage;
  private scope:string;
  private temporary=new Map<string,string>();
  private memoryKey=randomBytes(32);
  private locked=false;
  constructor(gateway:Gateway,store:Storage,dir?:string) {
    this.gateway=gateway;
    this.store=store;
    this.scope=dir && dir!==':memory:' ? path.resolve(dir) : '';
    try {
      const entry=store.readProviders?.();
      if (!entry) return;
      const {revision,sealed}=entry;
      const decrypt=createDecipheriv('aes-256-gcm',this.scope?localKey(false):this.memoryKey,sealed.subarray(0,12));
      decrypt.setAAD(Buffer.from(JSON.stringify([this.scope,revision])));
      decrypt.setAuthTag(sealed.subarray(12,28));
      const {rows,defaultId}=migrate(JSON.parse(Buffer.concat([decrypt.update(sealed.subarray(28)),decrypt.final()]).toString()));
      this.replace([],rows.flatMap(links),()=>{});
      this.apply(rows,defaultId,revision);
    } catch { this.locked=true; }
  }
  get defaultId():string { return this.currentDefault; }
  summary(connectionId:string) {
    const value=this.summaries.get(connectionId);
    return value && {...value};
  }
  private apply(rows:Provider[], defaultId:string, revision:number) {
    this.rows=rows;
    this.revision=revision;
    this.currentDefault=defaultId;
    this.summaries.clear();
    for(const p of rows) for(const model of p.enabled) {
      const meta=p.metadata[model]!;
      this.summaries.set(meta.uid,{providerId:p.id,providerName:p.name,displayName:meta.name??model});
    }
  }
  private replace(previous:ModelConnectionSpec[], next:ModelConnectionSpec[], persist:()=>void) {
    const gateway=this.gateway;
    if(gateway.replaceConnections) return gateway.replaceConnections(previous.map(c=>c.id),next,persist);
    // 兼容仅实现旧注册接口的网关。
    const used=new Set(gateway.listConnections().map(c=>c.id));
    for(const c of previous) used.delete(c.id);
    for(const c of next) {
      if(used.has(c.id)) throw new SettingsError('连接 ID 冲突');
      used.add(c.id);
    }
    try {
      for(const c of previous) gateway.removeConnection!(c.id);
      for(const c of next) gateway.addConnection(c);
      persist();
    } catch(error) {
      for(const c of next) gateway.removeConnection!(c.id);
      for(const c of previous) gateway.addConnection(c);
      throw error;
    }
  }
  resolve(ref:string) {
    return this.temporary.get(ref) ?? this.rows.find(p=>!p.noAuth && `provider:${p.generation}`===ref)?.apiKey;
  }
  name(ref:string) { return this.rows.find(p=>`provider:${p.generation}`===ref)?.name; }
  snapshot() {
    if(this.locked) throw new SettingsError('无法解密或加载已有配置，请检查原用户密钥和存储目录。原配置已保留。',503);
    return {revision:this.revision,defaultId:this.defaultId,providers:this.rows.map(({id,name,protocol,baseUrl,models,enabled,metadata,noAuth,apiKey})=>
      ({id,name,protocol,baseUrl,models:[...models],enabled:[...enabled],metadata:structuredClone(metadata),noAuth,hasKey:!!apiKey}))};
  }
  private previous(id:unknown) {
    if(id===undefined || id===null || id==='') return;
    const old=this.rows.find(p=>p.id===id);
    if(!old) throw new SettingsError('供应商已删除，请重新打开设置',409);
    return old;
  }
  private endpoint(form:Form, old?:Provider):Endpoint {
    const {protocol,baseUrl,apiKey,noAuth=false}=form;
    if(typeof noAuth!=='boolean') throw new SettingsError('免鉴权设置无效');
    if(protocol!=='openai-completions' && protocol!=='openai-responses') throw new SettingsError('不支持此协议');
    let address:string;
    try {
      if(typeof baseUrl!=='string' || !/^https?:\/\//i.test(baseUrl.trim()) || baseUrl.length>2048 || /[?#\\\s]/.test(baseUrl.trim())) throw Error();
      address=new URL(baseUrl.trim()).href.replace(/\/+$/,'');
      parseConnection(spec({protocol,baseUrl:address,apiKey:'',noAuth:false},'check','',''));
    } catch {throw new SettingsError('请填写 HTTPS 或本机 HTTP 基础地址，不含账号、查询参数或片段');}
    if(apiKey!==undefined && typeof apiKey!=='string') throw new SettingsError('API Key 格式无效');
    if(apiKey?.includes('***')) throw new SettingsError('请勿提交掩码，请输入新的 API Key 或留空');
    if(noAuth) {
      if(!isLoopback(new URL(address).hostname)) throw new SettingsError('仅本机回环地址允许免鉴权');
      if(apiKey?.trim()) throw new SettingsError('免鉴权时请勿填写 API Key');
      return {protocol,baseUrl:address,noAuth,apiKey:''};
    }
    const key=apiKey?.trim() || (old?.baseUrl===address && old.protocol===protocol ? old.apiKey : '');
    if(!key || !/^[!-~]{1,8192}$/.test(key)) throw new SettingsError('请填写有效 API Key，变更端点或协议后需要重新输入');
    return {protocol,baseUrl:address,apiKey:key,noAuth};
  }
  async discover(form:Form) {
    this.snapshot();
    const target=this.endpoint(form,this.previous(form.id));
    const ref=`discovery:${randomUUID()}`;
    if(target.apiKey) this.temporary.set(ref,target.apiKey);
    try {
      const models=await this.gateway.discoverModels!(spec(target,ref,'',ref));
      return {models:models.filter(id=>!target.apiKey || !id.includes(target.apiKey))};
    } catch(error) {
      const code=(error as {code?:string})?.code;
      if(code==='VSH_E_GATEWAY_UNAUTHORIZED') throw new SettingsError(target.noAuth?'鉴权失败，请关闭免鉴权并填写 API Key':'鉴权失败，请检查 API Key',502);
      if(code==='VSH_E_GATEWAY_REDIRECT_REFUSED') throw new SettingsError('已拒绝重定向，请填写最终服务地址',502);
      if(code==='VSH_E_GATEWAY_TIMEOUT') throw new SettingsError('获取模型列表超时，请检查网络或服务状态',502);
      if(code==='VSH_E_GATEWAY_TARGET_NOT_ALLOWED') throw new SettingsError('网关拒绝请求，请检查目标地址和进程代理设置',502);
      if(error instanceof GatewayError && code==='VSH_E_GATEWAY_UNAVAILABLE') {
        // 只透传网关固定诊断及数字状态码，避免其他实现把上游正文或凭据放进 message。
        if(/^模型列表请求失败（HTTP [1-5]\d{2}）$/.test(error.message)) throw new SettingsError(error.message,502);
        if(['模型列表超过大小限制','模型列表格式无效','模型列表不是有效 JSON，请检查 /models 地址','私网推理节点不可达或已中断','读取模型列表失败'].includes(error.message)) {
          throw new SettingsError(error.message,502);
        }
      }
      throw new SettingsError('获取失败，请检查端点、网络和 /models 接口，或手动添加模型',502);
    } finally {this.temporary.delete(ref);}
  }
  change(form:Form) {
    this.snapshot();
    const conflict=()=>new SettingsError('配置已变化，请重新打开设置后再试',409);
    if(form.revision!==this.revision) throw conflict();
    const old=this.previous(form.id);
    let next:Provider|undefined;
    if(form.action==='save') {
      const endpoint=this.endpoint(form,old);
      const name=typeof form.name==='string'?form.name.trim():'';
      if(!name || name.length>80 || /[\x00-\x1f\x7f]/.test(name)) throw new SettingsError('服务商名称须为 1 至 80 个字符');
      if(this.rows.some(p=>p!==old && p.name.toLowerCase()===name.toLowerCase())) throw new SettingsError('服务商名称已存在');
      const models=list(form.models), enabled=list(form.enabled), available=new Set(models);
      if(enabled.some(id=>!available.has(id))) throw new SettingsError('启用的模型必须在列表中');
      if(form.defaultModel!==undefined && (typeof form.defaultModel!=='string' || !enabled.includes(form.defaultModel))) throw new SettingsError('默认模型必须已启用');
      const metadata=metadataFor(available,form.metadata,old);
      next={...endpoint,metadata,id:old?.id??randomUUID(),generation:randomUUID(),name,models,enabled};
    } else if(form.action!=='delete' || !old) throw new SettingsError('无效操作');
    const rows=this.rows.filter(p=>p!==old);
    if(next) rows.splice(old?this.rows.indexOf(old):rows.length,0,next);
    if(rows.length>100) throw new SettingsError('最多保存 100 个服务商');
    const previous=old?links(old):[], updated=next?links(next):[];
    let defaultId=this.defaultId;
    if(next && typeof form.defaultModel==='string') defaultId=next.metadata[form.defaultModel]!.uid;
    else if(!defaultId || (previous.some(c=>c.id===defaultId) && !updated.some(c=>c.id===defaultId))) {
      defaultId=updated[0]?.id??firstEnabled(rows);
    }
    const nonce=randomBytes(12);
    const encrypt=createCipheriv('aes-256-gcm',this.scope?localKey(!this.revision):this.memoryKey,nonce);
    encrypt.setAAD(Buffer.from(JSON.stringify([this.scope,this.revision+1])));
    const body=Buffer.concat([encrypt.update(JSON.stringify({rows,defaultId})),encrypt.final()]);
    this.replace(previous,updated,()=>{
      if(!this.store.writeProviders!(this.revision,Buffer.concat([nonce,encrypt.getAuthTag(),body]))) throw conflict();
    });
    this.apply(rows,defaultId,this.revision+1);
    return {...this.snapshot(),savedId:next?.id,selected:updated[0]?.id};
  }
}
