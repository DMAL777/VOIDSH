import assert from 'node:assert/strict';
import test from 'node:test';
import { closeTranscript, normalizeRoles, visibleMessage } from '../packages/engine-pi/src/transcript.ts';

type Message = ReturnType<typeof closeTranscript>[number];
type Assistant = Extract<Message, {role:'assistant'}>;
const text = (text: string) => ({type:'text' as const, text});
const user = (content = '开始') => ({role:'user' as const, content, timestamp:1});
const call = (id: string) => ({type:'toolCall' as const, id, name:'edit', arguments:{path:`${id}.ts`}});
const assistant = (content: Assistant['content'], stopReason: Assistant['stopReason'] = 'stop'): Assistant => ({
  role:'assistant', content, api:'openai-completions', provider:'mock', model:'mock', timestamp:2, stopReason,
  usage:{input:1, output:1, totalTokens:2, cacheRead:0, cacheWrite:0, cost:{input:0, output:0, cacheRead:0, cacheWrite:0, total:0}},
});
const batch = (...ids: string[]) => assistant(ids.map(call), 'toolUse');
const result = (toolCallId: string) => ({role:'toolResult' as const, toolCallId, toolName:'edit', content:[text('已裁剪')], isError:false, timestamp:3});
const done = assistant([text('完成')]);

// 模拟 OpenAI 的 tool 序列。不能依赖 SDK 代补缺失结果，否则会掩盖存档错误。
function openAI(messages: Message[]) {
  const pending = new Map<string, string>();
  let expected = 'user';
  for (const m of messages) {
    if (m.role === 'toolResult') {
      assert.equal(pending.get(m.toolCallId), m.toolName);
      pending.delete(m.toolCallId);
      expected = 'assistant';
      continue;
    }
    assert.equal(pending.size, 0);
    assert.equal(m.role, expected);
    if (m.role === 'assistant') {
      assert.ok(['stop','length','toolUse'].includes(m.stopReason));
      for (const block of m.content) if (block.type === 'toolCall') {
        assert.ok(block.id && block.name && !pending.has(block.id));
        pending.set(block.id, block.name);
      }
      expected = 'user';
    } else expected = 'assistant';
  }
  assert.equal(pending.size, 0);
}

// Anthropic 把相邻结果折为一个 user 块，该块必须紧跟且恰好覆盖上条的 tool_use。
function anthropic(messages: Message[]) {
  let uses: string[] = [];
  let previous = 'assistant';
  for (let i = 0; i < messages.length;) {
    const m = messages[i++]!;
    assert.notEqual(m.role, 'system');
    const role = m.role === 'toolResult' ? 'user' : m.role;
    assert.notEqual(role, previous);
    previous = role;
    if (role === 'user') {
      const ids: string[] = [];
      if (m.role === 'toolResult') {
        ids.push(m.toolCallId);
        while (messages[i]?.role === 'toolResult') {
          const next = messages[i++]!;
          if (next.role === 'toolResult') ids.push(next.toolCallId);
        }
      }
      assert.deepEqual(ids.sort(), uses.sort());
      uses = [];
    } else if (m.role === 'assistant') {
      assert.ok(m.content.some(b => b.type === 'toolCall' || (b.type === 'text' && b.text.trim())));
      assert.ok(!['aborted','error','pending'].includes(m.stopReason));
      uses = m.content.filter(b => b.type === 'toolCall').map(b => b.id);
      assert.equal(new Set(uses).size, uses.length);
    }
  }
  assert.equal(uses.length, 0);
}
function replay(history: Message[]) {
  const messages = normalizeRoles([...history, user('继续')]);
  openAI(messages);
  anthropic(messages);
  assert.equal(messages.at(-1)?.role, 'user');
  assert.match(JSON.stringify(messages.at(-1)), /继续/);
}
const verify = '上一轮失败或取消，不能假定操作已回滚；继续前请核实文件现状。先用可用的只读工具确认，不要盲目重复写入。';
function marked(history: Message[]) {
  assert.ok(JSON.stringify(history.at(-1)?.content).includes(verify));
  assert.deepEqual(closeTranscript(history, true, []), history);
}
function interrupted(m: Message | undefined) {
  assert.ok(m?.role === 'assistant');
  assert.equal(m.stopReason, 'stop');
  const last = m.content.at(-1);
  assert.ok(last?.type === 'text');
  assert.match(last.text, /中止/);
  assert.match(last.text, /核实文件现状/);
}

test('T01 首 token 前取消不伪造回复', () => {
  for (const tail of [[], [assistant([], 'aborted')], [assistant([{type:'thinking', thinking:'私有'}], 'pending')]]) {
    const history = closeTranscript([user(), ...tail], true, []);
    assert.deepEqual(history.map(m => m.role), ['user']);
    assert.match(JSON.stringify(history[0]?.content), /开始.*中止/);
    marked(history);
    replay(history);
  }
});

test('T02 文本中断保留可见前缀，标记置尾且输入不变', () => {
  for (const reason of ['pending','aborted','error'] as const) {
    const partial = assistant([text('写到这里'), {type:'thinking', thinking:'私有'}], reason);
    const before = structuredClone(partial);
    const history = closeTranscript([user(), partial], true, ['改动 a.ts']);
    assert.deepEqual(partial, before);
    assert.match(JSON.stringify(history), /写到这里.*a\.ts/);
    assert.doesNotMatch(JSON.stringify(history), /私有/);
    interrupted(history.at(-1));
    replay(history);
  }
});

test('T03 已完成助手和完整批次原样保留', () => {
  const input = [user(), batch('a','b'), result('a'), result('b'), done];
  for (const cancelled of [false,true]) {
    const history = closeTranscript(input, cancelled, []);
    if (!cancelled) assert.deepEqual(history, input);
    else {
      assert.deepEqual(history.slice(0,-1), input.slice(0,-1));
      assert.match(JSON.stringify(history.at(-1)?.content), /完成.*中止/);
      marked(history);
    }
    replay(history);
  }
});

test('T04 并行工具仅部分返回，缺失各项独立补齐且包含文件提示', () => {
  const history = closeTranscript([user(), batch('a','b','c'), result('b')], true, ['改动 a.ts','审批未完成']);
  const results = history.filter(m => m.role === 'toolResult');
  assert.deepEqual(results.map(r => r.toolCallId).sort(), ['a','b','c']);
  for (const r of results) {
    if (r.toolCallId === 'b') assert.deepEqual(r, result('b'));
    else {
      assert.equal(r.isError, true);
      assert.match(JSON.stringify(r.content), /取消|中止/);
      assert.match(JSON.stringify(r.content), /a\.ts/);
      assert.match(JSON.stringify(r.content), /审批未完成/);
    }
  }
  interrupted(history.at(-1));
  replay(history);
});

test('T05 工具全部返回后中止，保留真实结果再追加助手', () => {
  const input = [user(), batch('a'), result('a')];
  const history = closeTranscript(input, true, ['a.ts']);
  assert.deepEqual(history.slice(0,-1), input);
  interrupted(history.at(-1));
  assert.match(JSON.stringify(history.at(-1)), /a\.ts/);
  replay(history);
});

test('T06 保留已消费 steer，合并相邻用户时不丢文本或改变顺序', () => {
  const history = closeTranscript([user(), batch('a'), result('a'), user('改变方向')], true, []);
  assert.equal(history.at(-1)?.role, 'user');
  assert.match(JSON.stringify(history.at(-1)?.content), /改变方向.*中止/);
  marked(history);
  replay(history);
  const merged = normalizeRoles([user(), {...user(), content:[text('改变方向')]}, user('继续')]);
  assert.equal(merged.length, 1);
  assert.match(JSON.stringify(merged), /开始.*改变方向.*继续/);
});

test('T07 只留下可见字段，图片占位，丢弃私有元数据', () => {
  for (const invalid of [null, {}, {role:'system',content:'私有'}, {role:'custom',content:'私有'}]) assert.equal(visibleMessage(invalid), undefined);
  const image = {type:'image', data:'私有', mimeType:'image/png'};
  for (const m of [user(), result('a')]) {
    const clean = visibleMessage({...m, content:[{...text('已裁剪'), raw:'私有'}, image], headers:'私有', details:'私有', nestedCalls:'私有'});
    assert.ok(clean && clean.role === m.role);
    assert.doesNotMatch(JSON.stringify(clean), /私有|mimeType|details|headers/);
    assert.match(JSON.stringify(clean.content), /已裁剪.*(?:图片|图像|image)/i);
  }
  const clean = visibleMessage({...done, diagnostics:['私有'], errorMessage:'私有', headers:'私有'});
  assert.deepEqual(clean, done);
});

test('T08 无效调用和孤立结果不可回传', () => {
  const clean = visibleMessage({...done, content:[text('完成'), call(''), {...call('x'), name:''}, {...call('y'), arguments:[]},
    {...call('z'), argumentsError:'私有'}, {...call('w'), arguments:{x:NaN}}]});
  assert.deepEqual(clean, done);
  const history = closeTranscript([user(), result('x'), batch('a'), result('a'), result('a'), done], false, []);
  assert.deepEqual(history, [user(), batch('a'), result('a'), done]);
  replay(history);
});

test('T09 两个模拟器独立拒绝乱序、缺项、重复结果和角色冲突，接受多轮闭合', () => {
  for (const check of [openAI, anthropic]) {
    for (const input of [[user(),user()], [user(),done,done], [user(),result('a')], [user(),batch('a'),result('b')],
      [user(),batch('a','b'),result('a')], [user(),batch('a'),result('a'),result('a')], [user(),batch('a'),user(),result('a')]]) {
      assert.throws(() => check(input));
    }
  }
  const input = [user(), batch('a'), result('a'), batch('b','c')];
  const history = closeTranscript(input, true, []);
  assert.deepEqual(history.slice(0, input.length), input);
  interrupted(history.at(-1));
  replay(history);
});

test('已完成且允许的推理及签名原样保留，拒绝无签名 Anthropic 推理和损坏的 Responses 签名', () => {
  const thinking = {type:'thinking' as const, thinking:'推理', thinkingSignature:'signed'};
  const signed = {...assistant([thinking, {...text('文本'), textSignature:'msg'}, {...call('a'), name:'file.read', thoughtSignature:'sig'}], 'toolUse'), api:'anthropic-messages' as const};
  assert.deepEqual(visibleMessage(signed), signed);
  for (const m of [{...signed, stopReason:'pending'}, {...signed, api:'openai-responses'},
    {...signed, content:[{...thinking, thinkingSignature:''}, text('完成')]}]) {
    assert.doesNotMatch(JSON.stringify(visibleMessage(m)), /推理|signed/);
  }
  const blank = {...result('a'), toolName:'file.read', content:[text('  \n '), text('')]};
  assert.deepEqual(visibleMessage(blank), blank);
  const system = {role:'system' as const, content:'规则', timestamp:0};
  assert.deepEqual(normalizeRoles([system, user(), signed, blank]), [system, user(), signed, blank]);
  const normalized = normalizeRoles([system, user(), batch('a','a'), result('a'), system, user('下一轮')]);
  assert.equal(normalized.filter(m => m.role === 'system').length, 2);
  const turns = normalized.filter(m => m.role !== 'system');
  openAI(turns);
  anthropic(turns);
});
