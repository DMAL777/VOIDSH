import { readFileSync, globSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import assert from 'node:assert/strict';

const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const json = path => JSON.parse(read(path));
const baseline = json('upstreams.lock.json');
const lock = read('pnpm-lock.yaml');
const digest = createHash('sha256').update(lock).digest('hex');
assert.equal(digest, baseline.pnpmLockSha256, '锁文件变更，请审查依赖差异后更新基线');
const assets = new Map();
for (const item of baseline.upstreams) {
  const key = `${item.package}@${item.version}`;
  const header = item.package.startsWith('@') ? `'${key}'` : key;
  assert.ok(lock.includes(`\n  ${header}:\n    resolution: {integrity: ${item.integrity}}`), key);
  assets.set(item.package, item.version);
}
const direct = {};
for (const file of ['package.json', ...globSync('{apps,packages}/*/package.json')].sort()) {
  const manifest = json(file);
  for (const group of ['dependencies','devDependencies','optionalDependencies','peerDependencies']) {
    for (const [name, version] of Object.entries(manifest[group] ?? {})) {
      if (name.startsWith('@voidsh/') && version === 'workspace:*') continue;
      assert.match(version, /^\d+\.\d+\.\d+$/, `${file}: ${name} 必须精确钉版`);
      const id = `${dirname(file).replaceAll('\\','/')}:${group}:${name}`;
      direct[id] = version;
      if (group !== 'devDependencies') assert.equal(version, assets.get(name), id);
      const installed = json(join(dirname(file),'node_modules',name,'package.json'));
      assert.equal(installed.name, name);
      assert.equal(installed.version, version, `${id} 安装版本漂移`);
    }
  }
}
assert.deepEqual(direct, baseline.direct, '直接依赖或归属发生漂移');
console.log(`上游检查通过：${assets.size} 项资产，${Object.keys(direct).length} 处直接引用`);
