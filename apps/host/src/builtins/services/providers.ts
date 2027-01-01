import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ModelConnectionSpec } from '@voidsh/contracts';
import { parseConnection } from '@voidsh/model-gateway';
import type { Gateway, Storage } from '../../registry.ts';

type Protocol = NonNullable<ModelConnectionSpec['protocol']>;
type Endpoint = { baseUrl:string; protocol:Protocol; apiKey:string };
type Provider = Endpoint & { id:string; name:string; generation:string; models:string[]; enabled:string[] };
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
  return [...new Set<string>(value.map(id=>id.trim()))];
}
function spec(target:Endpoint, id:string, modelId:string, credentialRef:string):ModelConnectionSpec {
  return {id,modelId,credentialRef,adapter:'openai-compatible',protocol:target.protocol,baseUrl:target.baseUrl,
    connectTimeoutMs:15000,streamIdleTimeoutMs:120000};
}
function links(p:Provider) {
  return p.enabled.map(model=>spec(p,`custom-${p.generation}-${createHash('sha256').update(model).digest('hex').slice(0,20)}`,model,`provider:${p.generation}`));
}

export class ProviderSettings {
  private rows:Provider[]=[];
  private revision=0;
  private gateway:Gateway;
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
      const rows:Provider[]=JSON.parse(Buffer.concat([decrypt.update(sealed.subarray(28)),decrypt.final()]).toString());
      this.install(rows);
      this.rows=rows;
      this.revision=revision;
    } catch { this.locked=true; }
  }
  private install(rows:Provider[]) {
    const used=new Set(this.gateway.listConnections().map(s=>s.id));
    const added:string[]=[];
    try {
      for(const connection of rows.flatMap(links)) {
        if(used.has(connection.id)) throw new SettingsError('连接 ID 冲突');
        this.gateway.addConnection(connection);
        added.push(connection.id);
      }
    } catch(error) { for(const id of added) this.gateway.removeConnection!(id); throw error; }
  }
  resolve(ref:string) {
    return this.temporary.get(ref) ?? this.rows.find(p=>`provider:${p.generation}`===ref)?.apiKey;
  }
  name(ref:string) { return this.rows.find(p=>`provider:${p.generation}`===ref)?.name; }
  snapshot() {
    if(this.locked) throw new SettingsError('无法解密或加载已有配置，请检查原用户密钥和存储目录。原配置已保留。',503);
    return {revision:this.revision,providers:this.rows.map(({id,name,protocol,baseUrl,models,enabled})=>
      ({id,name,protocol,baseUrl,models:[...models],enabled:[...enabled],hasKey:true}))};
  }
  private previous(id:unknown) {
    if(id===undefined || id===null || id==='') return;
    const old=this.rows.find(p=>p.id===id);
    if(!old) throw new SettingsError('供应商已删除，请重新打开设置',409);
    return old;
  }
  private endpoint(form:Form, old?:Provider):Endpoint {
    const {protocol,baseUrl,apiKey}=form;
    if(protocol!=='openai-completions' && protocol!=='openai-responses') throw new SettingsError('不支持此协议');
    let address:string;
    try {
      if(typeof baseUrl!=='string' || baseUrl.length>2048 || /[?#\\\s]/.test(baseUrl.trim())) throw Error();
      address=new URL(baseUrl.trim()).href.replace(/\/+$/,'');
      parseConnection(spec({protocol,baseUrl:address,apiKey:''},'check','',''));
    } catch {throw new SettingsError('请填写 HTTPS 或本机 HTTP 基础地址，不含账号、查询参数或片段');}
    if(apiKey!==undefined && typeof apiKey!=='string') throw new SettingsError('API Key 格式无效');
    const key=apiKey?.trim() || (old?.baseUrl===address && old.protocol===protocol ? old.apiKey : '');
    if(!key || !/^[!-~]{1,8192}$/.test(key)) throw new SettingsError('请填写有效 API Key，变更端点或协议后需要重新输入');
    return {protocol,baseUrl:address,apiKey:key};
  }
  async discover(form:Form) {
    this.snapshot();
    const target=this.endpoint(form,this.previous(form.id));
    const ref=`discovery:${randomUUID()}`;
    this.temporary.set(ref,target.apiKey);
    try {
      const models=await this.gateway.discoverModels!(spec(target,ref,'',ref));
      return {models:models.filter(id=>id!==target.apiKey)};
    } catch(error) {
      const code=(error as {code?:string})?.code;
      throw new SettingsError(code==='VSH_E_GATEWAY_UNAUTHORIZED'?'鉴权失败，请检查 API Key':
        code==='VSH_E_GATEWAY_REDIRECT_REFUSED'?'已拒绝重定向，请填写最终服务地址':'获取失败，请检查端点、网络和 /models 接口，或手动添加模型',502);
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
      if(!name || name.length>80 || /[\x00-\x1f]/.test(name)) throw new SettingsError('服务商名称须为 1 至 80 个字符');
      if(this.rows.some(p=>p!==old && p.name.toLowerCase()===name.toLowerCase())) throw new SettingsError('服务商名称已存在');
      const models=list(form.models), enabled=list(form.enabled), available=new Set(models);
      if(enabled.some(id=>!available.has(id))) throw new SettingsError('启用的模型必须在列表中');
      next={...endpoint,id:old?.id??randomUUID(),generation:randomUUID(),name,models,enabled};
    } else if(form.action!=='delete' || !old) throw new SettingsError('无效操作');
    const rows=this.rows.filter(p=>p!==old);
    if(next) rows.splice(old?this.rows.indexOf(old):rows.length,0,next);
    if(rows.length>100) throw new SettingsError('最多保存 100 个服务商');
    const nonce=randomBytes(12);
    const encrypt=createCipheriv('aes-256-gcm',this.scope?localKey(!this.revision):this.memoryKey,nonce);
    encrypt.setAAD(Buffer.from(JSON.stringify([this.scope,this.revision+1])));
    const body=Buffer.concat([encrypt.update(JSON.stringify(rows)),encrypt.final()]);
    if(next) this.install([next]);
    try {
      if(!this.store.writeProviders!(this.revision,Buffer.concat([nonce,encrypt.getAuthTag(),body]))) throw conflict();
    } catch(error) {
      if(next) for(const c of links(next)) this.gateway.removeConnection!(c.id);
      throw error;
    }
    if(old) for(const c of links(old)) this.gateway.removeConnection!(c.id);
    this.rows=rows;
    this.revision++;
    return {...this.snapshot(),savedId:next?.id,selected:next?links(next)[0]?.id:undefined};
  }
}
