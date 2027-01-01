// 一键运行独立的本机演示。模拟节点随机占用回环端口，不读取真实模型配置。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createMockServer } from '../tools/mock-model-server.mjs';

const root = mkdtempSync(join(tmpdir(), 'VoidSH-demo-'));
const server = createMockServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const env = {
  ...process.env, VSH_TEST_FIXTURES:'1',VSH_PORT: '28787', VSH_MOCK_PORT: String(server.address().port),
  VSH_WORKSPACE_ROOT: root, VSH_STORE_DIR: join(root, '.vsh-store'),
  VSH_MOCK_SCENARIOS: '1', VSH_MODEL_KEY: 'mock-only', VSH_CREDENTIAL_REF: 'VSH_MODEL_KEY',
  VSH_MODEL_ID: 'mock/stream', VSH_CONNECTION_ID: 'local-mock', VSH_DEMO_READONLY: '0',
  VSH_STREAM_IDLE_MS: '2500',
};
delete env.VSH_MODEL_BASE_URL;
const host = spawn(process.execPath, ['scripts/build-core.mjs', '--host'], {
  cwd: new URL('../', import.meta.url), env, stdio: 'inherit',
});
console.log('仅供本机演示，每次启动使用新的临时工作区。等待 [host] 地址后打开，Ctrl+C 退出。');
const stop = () => host.kill();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  const [code] = await once(host, 'exit');
  process.exitCode = code ?? 0;
} finally {
  server.close();
  server.closeAllConnections();
}
