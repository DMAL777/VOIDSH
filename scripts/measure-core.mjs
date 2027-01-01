// 独立测量进程，不修改发行产物。每次用全新目录，冷启动不含构建。
import { execFileSync } from 'node:child_process';
import { globSync, mkdtempSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

if (process.argv[2] === '--sample') {
  const { Server } = await import('node:http');
  const listen = Server.prototype.listen;
  Server.prototype.listen = function(...args) {
    this.once('listening', async () => {
      const response = await fetch(`http://127.0.0.1:${this.address().port}/`);
      assert.equal(response.status, 200);
      await response.text();
      const readyMs = Date.now() - Number(process.argv[4]);
      setTimeout(() => {
        console.log(JSON.stringify({ readyMs, rssBytes: process.memoryUsage.rss() }));
        process.exit(0);
      }, 1000);
    });
    return listen.apply(this, args);
  };
  await import(pathToFileURL(process.argv[3]));
} else {
  mkdirSync('.tmp', { recursive: true });
  const dir = mkdtempSync(resolve('.tmp/measure-'));
  const out = join(dir, 'build');
  const run = (args, options = {}) => JSON.parse(execFileSync(process.execPath, args,
    { encoding: 'utf8', timeout: 120000, ...options }).trim().split('\n').at(-1));
  const build = run(['scripts/build-core.mjs','--out',out]);
  const files = globSync('**/*', { cwd: out }).map(f => join(out,f)).filter(f => statSync(f).isFile());
  const totalBytes = files.reduce((n,f) => n + statSync(f).size,0);
  const webGzipBytes = globSync('apps/web/public/**/*').filter(f => statSync(f).isFile())
    .reduce((n,f) => n + gzipSync(readFileSync(f)).length,0);
  const samples = [];
  for (let i=0; i<3; i++) {
    const probe = (await import('node:net')).createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const env = { ...process.env, VSH_MOCK_SCENARIOS:'1', VSH_TEST_FIXTURES:'1',VSH_PORT:String(port), VSH_WORKSPACE_ROOT:join(dir,`workspace-${i}`) };
    for (const k of Object.keys(env)) if (!/^(SystemRoot|TEMP|TMP|HOME|USERPROFILE|PATH|VSH_TEST_FIXTURES|VSH_MOCK_SCENARIOS|VSH_PORT|VSH_WORKSPACE_ROOT)$/i.test(k)) delete env[k];
    samples.push(run([process.argv[1], '--sample', join(out,'apps/host/src/main.ts'),String(Date.now())],{env, timeout:30000}));
  }
  const median = key => samples.map(s => s[key]).sort((a,b)=>a-b)[1];
  const report = { node:process.version, platform:process.platform, arch:process.arch, packages:build.packages,
    totalBytes, webGzipBytes, readyMs:median('readyMs'), rssBytes:median('rssBytes'), samples };
  const reference = JSON.parse(readFileSync(new URL('./core-baseline.json', import.meta.url),'utf8'));
  const comparable = ['node','platform','arch'].every(k => report[k] === reference[k]);
  const deltaPercent = {};
  for (const k of ['packages','totalBytes','webGzipBytes','readyMs','rssBytes']) {
    deltaPercent[k] = +((report[k] / reference[k] - 1) * 100).toFixed(2);
  }
  console.log(JSON.stringify({ ...report, comparable, deltaPercent }));
  if (process.argv.includes('--gate')) {
    assert.ok(comparable, '请在相同平台和 Node 版本复测');
    for (const [key, limit] of Object.entries({packages:0,totalBytes:10,webGzipBytes:10,readyMs:30,rssBytes:20})) {
      assert.ok(deltaPercent[key] <= limit, `${key} 增长超过 ${limit}%，需复测与审查`);
    }
  }
}
