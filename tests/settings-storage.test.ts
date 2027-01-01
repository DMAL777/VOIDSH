import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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
    const settings=new ProviderSettings(gateway,store,dir);
    const form={action:'save',revision:0,apiKey:process.env.TEST_VALUE,protocol:'openai-responses',name:'local',baseUrl:'https://example.com/v1',models:['alpha'],enabled:['alpha']};
    if(process.env.STEP==='write') settings.change(form);
    if(process.env.STEP==='missing') {
      assert.throws(()=>settings.change(form),/解密/);
      assert.equal(gateway.listConnections().length,0);
    } else {
      assert.equal(settings.snapshot().revision,1);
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
