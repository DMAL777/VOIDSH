import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';

test('历史窗口：跳过空白回复整轮，保留代码缩进和原始会话，重启前后一致',async()=>{
  const {stdout}=await promisify(execFile)(process.execPath,['tests/s01-accept.mjs','blank'],{timeout:60000});
  assert.match(stdout,/blank PASS/);
});

test('历史窗口：完整轮、UTF-8 精确上限与宿主重启', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['tests/s01-accept.mjs', 'window'], { timeout: 60000 });
  assert.match(stdout, /window PASS/);
});
