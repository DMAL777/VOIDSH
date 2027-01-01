import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdtempSync, openSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const inline = 64 * 1024, edge = 8 * 1024;
const limits = { fileBytes: 8 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, files: 32 };
type Entry = { file: string; fd: number | undefined; bytes: number };

/** 进程内共享预算。仅记录自己创建的文件，不扫描临时目录，不以会话/调用 ID 拼路径。 */
export class OutputStore {
  private root: { dir: string; dev: bigint; ino: bigint } | undefined;
  private entries = new Set<Entry>();
  private used = 0;
  private budget: typeof limits;

  private base: string;

  constructor(options: Partial<typeof limits> = {}, base = tmpdir()) {
    this.base = base;
    this.budget = { ...limits, ...options };
    if (!Object.values(this.budget).every(n => Number.isSafeInteger(n) && n > 0)) throw Error('无效的输出限额');
  }

  private directory() {
    if (!this.root) {
      if (!path.isAbsolute(this.base)) throw Error('需要绝对临时路径');
      const dir = mkdtempSync(path.join(this.base, 'voidsh-bash-'));
      const { dev, ino } = lstatSync(dir, { bigint: true });
      this.root = { dir, dev, ino };
    }
    const { dir, dev, ino } = this.root;
    const stat = lstatSync(dir, { bigint: true });
    if (!stat.isDirectory() || stat.dev !== dev || stat.ino !== ino) throw Error('输出目录已被替换');
    return dir;
  }

  private remove(entry: Entry) {
    this.directory();
    try { unlinkSync(entry.file); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    this.entries.delete(entry);
    this.used -= entry.bytes;
  }

  private reserve(bytes: number, files: number) {
    while (this.used + bytes > this.budget.totalBytes || this.entries.size + files > this.budget.files) {
      const oldest = Array.from(this.entries).find(e => e.fd === undefined);
      if (!oldest) return false; // 并发写入不可驱逐
      this.remove(oldest);
    }
    return true;
  }

  cleanup() {
    if (!this.root) return;
    for (const entry of this.entries) {
      try {
        if (entry.fd !== undefined) closeSync(entry.fd);
        this.remove(entry);
      } catch { /* 退出时尽力清理，不递归删除未知内容 */ }
    }
    try { rmdirSync(this.directory()); this.root = undefined; } catch { /* 目录被替换或非空 */ }
  }

  capture() {
    const prefix = Buffer.alloc(inline), tail = Buffer.alloc(edge);
    let size = 0, cursor = 0, failed = false, finished = false;
    let entry: Entry | undefined;
    const append = (data: Buffer) => {
      if (!entry || entry.fd === undefined || failed) return;
      const n = Math.min(data.length, Math.min(this.budget.fileBytes, this.budget.totalBytes) - entry.bytes);
      if (!n) return;
      if (!this.reserve(n, 0)) { failed = true; return; }
      for (let offset = 0; offset < n;) {
        const written = writeSync(entry.fd, data, offset, n - offset);
        if (!written) throw Error('无法写入输出');
        offset += written;
        entry.bytes += written;
        this.used += written;
      }
    };
    const write = (chunk: Buffer) => {
      if (finished) return;
      const previous = size;
      size += chunk.length;
      if (previous < inline) chunk.copy(prefix, previous);
      // 环形尾窗：即使超出磁盘硬上限，仍保留真正的末尾。
      const last = chunk.subarray(-edge);
      const copied = last.copy(tail, cursor);
      if (copied < last.length) last.copy(tail, 0, copied);
      cursor = (cursor + last.length) % edge;
      if (size <= inline || failed) return;
      try {
        if (!entry) {
          if (!this.reserve(0, 1)) { failed = true; return; }
          const file = path.join(this.directory(), `${randomUUID()}.log`);
          entry = { file, fd: openSync(file, 'wx', 0o600), bytes: 0 };
          this.entries.add(entry);
          append(prefix.subarray(0, previous));
        }
        append(chunk);
      } catch { failed = true; } // 磁盘不可用不改变命令退出状态，也不停止排空管道
    };
    const finish = () => {
      finished = true;
      if (size <= inline) return prefix.toString('utf8', 0, size);
      if (entry?.fd !== undefined) {
        try {
          this.directory();
          const disk = lstatSync(entry.file, { bigint: true });
          const written = fstatSync(entry.fd, { bigint: true });
          if (!disk.isFile() || disk.dev !== written.dev || disk.ino !== written.ino || disk.size !== BigInt(entry.bytes)) failed = true;
        } catch { failed = true; }
        try { closeSync(entry.fd); } catch { failed = true; }
        entry.fd = undefined;
      }
      let note = '临时存储不可用，未保存完整输出';
      if (entry && entry.bytes && !failed) {
        const saved = entry.bytes === size ? '完整输出' : `受限额影响，仅保存前 ${entry.bytes} 字节`;
        const file = process.platform === 'win32' ? entry.file.replaceAll('\\', '/') : entry.file;
        const quoted = `'${file.replaceAll("'", "'\\''")}'`;
        note = `${saved}（临时文件，自动清理）。Bash 按行重读：sed -n '101,150p' -- ${quoted}\n按字节重读：tail -c +8193 -- ${quoted} | head -c 4096`;
      }
      const isContinuation = (byte: number) => (byte & 0xc0) === 0x80;
      let stop = edge, start = 0;
      while (stop > edge - 3 && isContinuation(prefix[stop]!)) stop--;
      const suffix = Buffer.concat([tail.subarray(cursor), tail.subarray(0, cursor)]);
      while (start < 3 && isContinuation(suffix[start]!)) start++;
      const head = prefix.toString('utf8', 0, stop);
      const end = suffix.toString('utf8', start);
      return `${head}\n[输出已截断，共 ${size} 字节。${note}\n]\n${end}`;
    };
    return { write, finish };
  }
}

export const bashOutputStore = new OutputStore();
process.once('exit', () => bashOutputStore.cleanup());
