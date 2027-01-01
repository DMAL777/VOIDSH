import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ModelGateway, GatewayError } from '@voidsh/model-gateway';
import { SQLiteStore } from '../apps/host/src/builtins/services/session-store.ts';
import { ProviderSettings, SettingsError } from '../apps/host/src/builtins/services/providers.ts';

const form={action:'save',revision:0,name:'本机',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1234/v1',noAuth:true,models:['a','b'],enabled:['a','b']};

test('供应商编辑、模型改 ID、热更新、全局默认回退及删除重建',t=>{
  const store=new SQLiteStore();
  t.after(()=>store.close());
  const gw=new ModelGateway({resolveCredential:()=>undefined});
  const settings=new ProviderSettings(gw,store);
  assert.equal(settings.defaultId,'');
  const first=settings.change(form);
  assert.equal(first.defaultId,first.selected);
  const second=settings.change({...form,name:'第二家',revision:1,defaultModel:'b'});
  const p=second.providers[1]!;
  const a=p.metadata.a!.uid,b=p.metadata.b!.uid;
  assert.equal(p.hasKey,false);
  assert.equal(second.defaultId,b);
  assert.notEqual(first.defaultId,a);
  const updated={...form,id:p.id,name:'重命名',revision:2,models:['a','c'],enabled:['a','c'],
    baseUrl:'https://example.com/v2',protocol:'openai-responses',apiKey:crypto.randomUUID(),noAuth:false,
    metadata:{a:{uid:a},c:{uid:b,name:'展示名',contextWindow:16384}}};
  const result=settings.change(updated);
  assert.equal(result.defaultId,b);
  assert.equal(result.providers[1]!.hasKey,true);
  assert.ok(!JSON.stringify(result).includes(updated.apiKey));
  assert.deepEqual(settings.summary(b),{providerName:'重命名',providerId:p.id,displayName:'展示名'});
  const model=gw.buildModel(b);
  assert.deepEqual([model.id,model.api,model.baseUrl,model.contextWindow],['c',updated.protocol,updated.baseUrl,16384]);
  assert.equal(settings.resolve(gw.connection(b).spec.credentialRef),updated.apiKey);
  const edit={...updated,apiKey:undefined,enabled:['a'],revision:3};
  assert.equal(settings.change(edit).defaultId,a);
  assert.equal(settings.summary(b),undefined);
  assert.equal(settings.change({...edit,revision:4,models:['c'],enabled:[],metadata:{c:updated.metadata.c}}).defaultId,first.defaultId);
  assert.throws(()=>settings.change({...edit,revision:5}),/身份/);
  const recreated=settings.change({...edit,revision:5,metadata:{a:{},c:updated.metadata.c}});
  assert.notEqual(recreated.selected,a);
  assert.equal(recreated.defaultId,first.defaultId);
  assert.equal(settings.change({revision:6,id:first.savedId,action:'delete'}).defaultId,recreated.selected);
  assert.equal(settings.change({revision:7,id:p.id,action:'delete'}).defaultId,'');
  assert.deepEqual(gw.listConnections(),[]);
});

test('拒绝非法配置，注册失败或写入冲突后原连接与设置保持不变',t=>{
  const store=new SQLiteStore();
  t.after(()=>store.close());
  const gw=new ModelGateway({resolveCredential:()=>undefined});
  const settings=new ProviderSettings(gw,store);
  const saved=settings.change(form);
  const snapshot=settings.snapshot();
  const connections=gw.listConnections();
  const old=gw.connection(saved.defaultId);
  const edit={...form,id:saved.savedId,revision:1,baseUrl:'http://[::1]:8080'};
  for(const patch of [
    {models:['a','a']},{enabled:['a','a']},{enabled:['x']},{defaultModel:'x'},{metadata:{x:{}}},
    {metadata:{a:{uid:saved.defaultId},b:{uid:saved.defaultId}}},{metadata:{a:{uid:'unknown'}}},
    {metadata:{b:{contextWindow:4096}}},{metadata:{b:{contextWindow:5000.1}}},{metadata:{a:{name:1}}},
    {baseUrl:'https://localhost.example.org?key=invalid'},{noAuth:'yes'},{noAuth:false,apiKey:'*'.repeat(8)},
  ]) assert.throws(()=>settings.change({...edit,...patch}),SettingsError);
  const add=gw.addConnection.bind(gw);
  gw.addConnection=spec=>{ if(spec.modelId==='b') throw Error('注册失败'); return add(spec); };
  assert.throws(()=>settings.change(edit),/注册失败/);
  assert.equal(gw.connection(saved.defaultId),old);
  gw.addConnection=add;
  store.writeProviders=()=>false;
  assert.throws(()=>settings.change(edit),/配置已变化/);
  assert.equal(gw.connection(saved.defaultId),old);
  assert.deepEqual(gw.listConnections(),connections);
  assert.deepEqual(settings.snapshot(),snapshot);
});

test('发现屏蔽上游回显和未知错误，明确鉴权及超时原因',async t=>{
  const store=new SQLiteStore();
  t.after(()=>store.close());
  const gw=new ModelGateway({resolveCredential:()=>undefined});
  const settings=new ProviderSettings(gw,store);
  const apiKey=crypto.randomUUID();
  const target={...form,noAuth:false,apiKey};
  gw.discoverModels=async()=>['a',apiKey,`prefix-${apiKey}`];
  assert.deepEqual(await settings.discover(target),{models:['a']});
  gw.discoverModels=async()=>{throw new GatewayError('VSH_E_GATEWAY_UNAVAILABLE',apiKey);};
  await assert.rejects(settings.discover(target),e=>e instanceof SettingsError && !e.message.includes(apiKey));
  gw.discoverModels=async()=>{throw new GatewayError('VSH_E_GATEWAY_UNAVAILABLE','模型列表请求失败（HTTP 404）');};
  await assert.rejects(settings.discover(target),/HTTP 404/);
  gw.discoverModels=async()=>{throw new GatewayError('VSH_E_GATEWAY_UNAUTHORIZED');};
  await assert.rejects(settings.discover(form),/关闭免鉴权/);
  gw.discoverModels=async()=>{throw new GatewayError('VSH_E_GATEWAY_TIMEOUT');};
  await assert.rejects(settings.discover(target),/超时/);
});

test('独立用户目录中保存密文，跨进程恢复，缺失主密钥时保护原配置',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'voidsh-providers-'));
  const sample=crypto.randomUUID();
  const script=`
    import { SQLiteStore } from './apps/host/src/builtins/services/session-store.ts';
    import { ProviderSettings,keyDirectory } from './apps/host/src/builtins/services/providers.ts';
    import { ModelGateway } from './apps/model-gateway/src/index.ts';
    import assert from 'node:assert/strict';
    import path from 'node:path';
    const dir=process.env.TEST_STORE;
    assert.equal(keyDirectory,path.join(process.env.USERPROFILE,'.voidsh','keys'));
    const store=new SQLiteStore(dir);
    const gateway=new ModelGateway({resolveCredential:()=>undefined});
    import { createCipheriv,createHash,randomBytes } from 'node:crypto';
    import { mkdirSync,writeFileSync } from 'node:fs';
    const legacy={id:'old',generation:'legacy',apiKey:process.env.TEST_VALUE,protocol:'openai-responses',name:'local',baseUrl:'https://example.com/v1',models:['alpha','beta'],enabled:['alpha','beta']};
    const uid=model=>'custom-legacy-'+createHash('sha256').update(model).digest('hex').slice(0,20);
    if(process.env.STEP==='write') {
      const key=randomBytes(32), nonce=randomBytes(12);
      mkdirSync(keyDirectory,{recursive:true});
      writeFileSync(path.join(keyDirectory,'providers-v1'),key,{flag:'wx'});
      const cipher=createCipheriv('aes-256-gcm',key,nonce);
      cipher.setAAD(Buffer.from(JSON.stringify([path.resolve(dir),1])));
      const body=Buffer.concat([cipher.update(JSON.stringify([legacy])),cipher.final()]);
      assert.ok(store.writeProviders(0,Buffer.concat([nonce,cipher.getAuthTag(),body])));
    }
    const settings=new ProviderSettings(gateway,store,dir);
    const form={...legacy,action:'save',revision:1,defaultModel:'beta'};
    if(process.env.STEP==='write') {
      assert.equal(settings.defaultId,uid('alpha'));
      assert.equal(settings.snapshot().providers[0].noAuth,false);
      settings.change(form);
    }
    if(process.env.STEP==='missing') {
      assert.throws(()=>settings.change(form),/解密/);
      assert.equal(gateway.listConnections().length,0);
    } else {
      assert.equal(settings.snapshot().revision,2);
      assert.equal(settings.defaultId,uid('beta'));
      assert.equal(settings.snapshot().providers[0].metadata.alpha.uid,uid('alpha'));
      const [connection]=gateway.listConnections();
      assert.equal(settings.resolve(connection.credentialRef),form.apiKey);
      assert.equal(gateway.buildModel(connection.id).api,form.protocol);
    }
    store.close();`;
  try {
    for(const step of ['write','missing','read']) {
      const home=step==='missing'?path.join(dir,'another'):dir;
      execFileSync(process.execPath,['--input-type=module','-e',script],{env:{...process.env,TEST_VALUE:sample,TEST_STORE:dir,HOME:home,USERPROFILE:home,STEP:step}});
      assert.ok(!readFileSync(path.join(dir,'sessions.sqlite')).includes(sample));
    }
  } finally {
    if(path.dirname(dir)===path.resolve(tmpdir()) && path.basename(dir).startsWith('voidsh-providers-')) rmSync(dir,{recursive:true,force:true});
  }
});
