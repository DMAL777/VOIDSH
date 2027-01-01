import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import type { RegisteredTool, ToolExecutor } from '@voidsh/core';
import type { AuthorizationRequest } from '@voidsh/contracts';

const windows = process.platform === 'win32';
const defaultMs = 120_000, maxMs = 600_000, maxBytes = 64 * 1024;

/** 仅解析宿主可信配置和系统安装目录，不从项目目录发现解释器。 */
export function findBash(configured?: string): string | undefined {
  const candidates = configured !== undefined ? [configured] : windows
    ? [process.env.ProgramFiles, process.env.ProgramW6432, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
        .filter((base): base is string => !!base).flatMap(base => ['usr/bin', 'bin'].map(dir => path.join(base, 'Git', dir, 'bash.exe')))
    : ['/bin/bash', '/usr/bin/bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash'];
  for (const file of candidates) {
    if (!path.isAbsolute(file)) continue;
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* 尝试下一处系统安装目录 */ }
  }
  if (configured !== undefined) throw new Error('VSH_BASH_PATH 需要可执行 Bash 的绝对路径');
}

function environment(executable: string, credentials: readonly string[]) {
  const env: NodeJS.ProcessEnv = {};
  const blocked = new Set(credentials.map(key => key.toUpperCase()));
  for (const key of ['HOME','USER','USERNAME','USERPROFILE','HOMEDRIVE','HOMEPATH','SYSTEMROOT','WINDIR','COMSPEC','PATHEXT',
    'ProgramFiles','ProgramFiles(x86)','LOCALAPPDATA','APPDATA','TEMP','TMP','TMPDIR','LANG','LC_ALL','LC_CTYPE','PATH']) {
    if (process.env[key] && !blocked.has(key.toUpperCase())) env[key] = process.env[key];
  }
  if (windows) {
    const bin = path.dirname(executable);
    const gitRoot = path.basename(path.dirname(bin)).toLowerCase() === 'usr' ? path.resolve(bin, '../..') : path.dirname(bin);
    env.PATH = [path.join(gitRoot, 'usr/bin'), path.join(gitRoot, 'mingw64/bin'), bin, env.PATH].filter(Boolean).join(path.delimiter);
    env.LANG = 'C.UTF-8';
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function validate(args: Record<string, unknown>) {
  if (Object.keys(args).some(k => k !== 'command' && k !== 'timeout_ms')) return '仅支持 command 和 timeout_ms';
  if (typeof args.command !== 'string' || !args.command.trim() || args.command.length > 12000 || args.command.includes('\0')) return 'command 必须为非空 Bash 命令，最多 12000 字符';
  const ms = args.timeout_ms;
  if (ms !== undefined && (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 1 || ms > maxMs)) return 'timeout_ms 必须是 1 到 600000 的整数';
}

export function bashTool(executable: string, cwd: string, credentials: readonly string[]): RegisteredTool<AuthorizationRequest> {
  const execute: ToolExecutor = async (args, { signal }) => {
    const invalid = validate(args);
    if (invalid) return { ok: false, content: invalid, errorCode: 'VSH_E_TOOL_FAILED' };
    if (signal.aborted) return { ok: false, content: '已取消', errorCode: 'VSH_E_ENGINE_CANCELLED' };
    const ms = Number(args.timeout_ms ?? defaultMs);
    return new Promise(resolve => {
      const child = spawn(executable, ['--noprofile', '--norc', '-c', String(args.command)], {
        cwd, env: environment(executable, credentials), windowsHide: true, detached: !windows,
        shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const capture = (stream: NodeJS.ReadableStream) => {
        const bytes = Buffer.alloc(maxBytes);
        let size = 0;
        stream.on('data', (chunk: Buffer) => {
          if (size < maxBytes) chunk.copy(bytes, size);
          size += chunk.length;
        });
        return () => bytes.toString('utf8', 0, Math.min(size, maxBytes)) + (size > maxBytes ? '\n[输出已截断]' : '');
      };
      const stdout = capture(child.stdout), stderr = capture(child.stderr);
      let stopped = '', done = false, fallback: NodeJS.Timeout | undefined;
      function finish(code: number | null, reason: string) {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', abort);
        clearTimeout(timer);
        clearTimeout(fallback);
        const summary = stopped || reason || `退出码 ${code}`;
        const ok = !stopped && code === 0;
        resolve({ ok, summary, details: { stdout: stdout(), stderr: stderr(), code: code ?? -1, killed: !!stopped }, content: `${summary}\nstdout:\n${stdout()}\nstderr:\n${stderr()}`,
          ...(!ok ? { errorCode: stopped === '已取消' ? 'VSH_E_ENGINE_CANCELLED' as const : 'VSH_E_TOOL_FAILED' as const } : {}) });
      }
      function stop(reason: string) {
        if (done || stopped) return;
        stopped = reason;
        const pid = child.pid;
        if (pid && !windows) {
          try { process.kill(-pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        } else if (pid && child.exitCode === null && child.signalCode === null) {
          const killer = spawn(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
            { windowsHide: true, stdio: 'ignore', timeout: 2000 });
          killer.on('error', () => child.kill());
          killer.on('close', code => { if (code !== 0 && !done) child.kill(); });
        }
        // 即使脱离进程树的子进程仍持有管道，也不无限等待。
        fallback = setTimeout(() => {
          child.kill('SIGKILL');
          child.stdout.destroy(); child.stderr.destroy();
          finish(null, reason);
        }, 2500);
      }
      const abort = () => stop('已取消');
      const timer = setTimeout(() => stop(`执行超时（${ms} ms）`), ms);
      signal.addEventListener('abort', abort, { once: true });
      child.once('error', () => finish(null, 'Bash 启动或执行失败，请检查解释器和工作目录'));
      child.once('close', (code, sig) => finish(code, sig ? `进程终止 ${sig}` : ''));
    });
  };
  return {
    name: 'bash', capability: 'shell.bash', description: '在会话工作目录用 Bash 执行一条非交互命令，支持管道和多行脚本。返回退出码、stdout、stderr。每次独立运行，默认超时 120 秒。',
    parameters: { type: 'object', required: ['command'], additionalProperties: false, properties: {
      command: { type: 'string', minLength: 1, maxLength: 12000 }, timeout_ms: { type: 'integer', minimum: 1, maximum: maxMs },
    } },
    validate, execute, resolveTarget: () => cwd, isExternal: () => true,
    preview: (_, args) => `以当前用户权限执行，可访问工作区外文件和网络。\n解释器：${executable}\n工作目录：${cwd}\n超时：${args.timeout_ms ?? defaultMs} ms\n完整命令：\n${args.command}`,
  };
}
