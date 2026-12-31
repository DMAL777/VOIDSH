/** 在独立的 Edge/Chromium 配置中回归布局。只连已启动的本机合成宿主，不接受远程 URL。
 * VSH_BROWSER_EXE 可指定浏览器；node scripts/check-web-layout.mjs 28787
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port <= 65535, '请指定隔离模拟宿主端口');
const profile = mkdtempSync(join(tmpdir(), 'voidsh-layout-'));
const browser = spawn(process.env.VSH_BROWSER_EXE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
  '--headless=new', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
  `--user-data-dir=${profile}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
let sessionId, serial = 0, buffer = '';
const pending = new Map();
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++serial;
    pending.set(id, { resolve, reject });
    browser.stdio[3].write(JSON.stringify({ id, sessionId, method, params }) + '\0');
  });
}
browser.stdio[4].setEncoding('utf8').on('data', chunk => {
  const messages = (buffer + chunk).split('\0');
  buffer = messages.pop();
  for (const message of messages) {
    const { id, result, error } = JSON.parse(message);
    if (!pending.has(id)) continue;
    const task = pending.get(id);
    pending.delete(id);
    if (error) task.reject(new Error(error.message)); else task.resolve(result);
  }
});
browser.once('exit', () => { for (const task of pending.values()) task.reject(new Error('浏览器已退出')); });
async function read(expression) {
  const response = await call('Runtime.evaluate', { expression, returnByValue: true });
  assert(!response.exceptionDetails, response.exceptionDetails?.exception?.description);
  return response.result.value;
}
async function until(expression) {
  const limit = Date.now() + 8000;
  while (!await read(expression)) {
    assert(Date.now() < limit, `超时：${expression}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
async function click(id) {
  const point = await read(`(() => {
    const node = document.getElementById('${id}');
    const r = node.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
    return node === document.elementFromPoint(x,y) ? {x,y} : null;
  })()`);
  assert(point, `${id} 被遮挡或超出视口`);
  for (const type of ['mousePressed','mouseReleased']) {
    await call('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
}
const timeout = setTimeout(() => browser.kill(), 60000);
try {
  const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
  ({ sessionId } = await call('Target.attachToTarget', { targetId, flatten: true }));
  await call('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  await until(`document.querySelector('#connSelect')?.value === 'local-mock'`);
  assert(await read(`document.querySelector('#conn').textContent.startsWith('mock/stream · 127.0.0.1:') && !!document.querySelector('option[value="local-mock-tool"]')`), '仅允许内建本机模拟场景');
  for (const [width,height] of [[1440,900],[1041,768],[1040,768],[390,844],[360,800],[1366,768],[768,1024],[1920,1080]]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height, mobile:false, deviceScaleFactor:1 });
    await call('Runtime.evaluate', { expression: 'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))', awaitPromise:true });
    await until(`document.getAnimations().every(a => a.playState !== 'running')`);
    await click('input');
    assert.equal(await read('document.activeElement.id'), 'input');
    const long = width === 1440 || width === 360;
    const text = long ? '长消息回归\n'.repeat(40) : `测试尺寸 ${width}`;
    await call('Input.insertText', { text });
    assert.equal(await read(`document.querySelector('#input').value`), text);
    await click('send');
    await until(`document.querySelector('#stop').disabled && document.querySelector('#status').textContent === '完成'`);
    assert(await read(`document.querySelector('#input').offsetHeight <= 90 && document.querySelector('#stop').getBoundingClientRect().bottom <= innerHeight && document.querySelector('.main').offsetHeight <= innerHeight`));
    if (long) assert(await read(`document.querySelector('#thread').scrollHeight > document.querySelector('#thread').clientHeight`));
    console.log(`${width}×${height} 点击、输入、发送、布局通过`);
  }
} finally {
  clearTimeout(timeout);
  sessionId = undefined;
  call('Browser.close').catch(() => {});
  setTimeout(() => browser.kill(), 2000).unref();
}
