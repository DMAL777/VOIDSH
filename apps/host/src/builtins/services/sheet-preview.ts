import { readFile, stat } from "node:fs/promises";
import { posix } from "node:path";
import { Worker, parentPort, workerData } from "node:worker_threads";
import * as XLSX from "@e965/xlsx";
import { SaxesParser } from "saxes";
import { openPromise, type Entry, type ZipFile } from "yauzl";

const MiB = 1024 * 1024;
const LIMIT = 16_000;
const MAX_ROWS = 1_048_576;
const MAX_COLS = 16_384;
type Cell = string | number; // 数字只用于 XLSX 共享字符串索引。
type Row = { number: number; cells: Cell[] };
type Request = { filePath: string; format: string; startRow: number; sheetIndex: number };

function clean(value: string) {
  return value.replace(/[\r\n\t\0]/g, " ");
}

// 不按工作表声明的尺寸分配。先收集有界的行，再只解析这些行引用的共享字符串。
class Preview {
  names: string[] = [];
  rows: Row[] = [];
  strings = new Map<number, string>();
  budget = LIMIT;
  truncated = false;
  request: Request;

  constructor(request: Request) { this.request = request; }

  addSheet(name: string) {
    if (this.names.length >= 1024) throw new Error("工作表数量超限");
    this.names.push(clean(name.slice(0, 256)));
  }

  selected() {
    const name = this.names[this.request.sheetIndex];
    if (name === undefined) throw new Error(`工作表索引越界（共 ${this.names.length} 张）`);
    return name;
  }

  addRow(number: number, cells: Cell[]) {
    if (number < this.request.startRow || !cells.length) return;
    let end = cells.length;
    while (end && (cells[end - 1] ?? "") === "") end--;
    if (!end) return;
    this.budget -= String(number).length + 2;
    const row: Row = { number, cells: [] };
    for (let i = 0; i < end; i++) {
      if (this.budget <= 0) { this.truncated = true; break; }
      const value = cells[i] ?? "";
      if (typeof value === "number") this.strings.set(value, "");
      row.cells.push(value);
      this.budget -= 1 + (typeof value === "string" ? value.length : 0);
    }
    this.rows.push(row);
    if (this.budget <= 0) this.truncated = true;
  }

  render() {
    const list = this.names.map((name, i) => `[${i}] ${name}`).join("，");
    const { sheetIndex, startRow } = this.request;
    let result = `工作表：${list.length > 2048 ? list.slice(0, 2048) + "…（列表已截断）" : list}\n当前工作表：[${sheetIndex}] ${this.selected()}，从第 ${startRow} 行起（行号及单元格以制表符分隔）`;
    if (!this.rows.length) result += "\n（无数据）";
    const marker = "\n…（预览已截断）";
    for (const row of this.rows) {
      result += `\n${row.number}:`;
      for (const cell of row.cells) {
        result += "\t" + clean(typeof cell === "number" ? this.strings.get(cell) ?? "" : cell);
        if (result.length > LIMIT - marker.length) return result.slice(0, LIMIT - marker.length) + marker;
      }
    }
    return result + (this.truncated ? marker : "");
  }
}

// 只打开实际需要的 ZIP 项；同时检查目录声明和流中真实展开字节数，不落盘。
class Archive {
  zip: ZipFile;
  entries = new Map<string, Entry>();
  constructor(zip: ZipFile) { this.zip = zip; }

  async index() {
    let total = 0;
    if (this.zip.entryCount > 4096) throw new Error("表格压缩包条目过多");
    for await (const entry of this.zip.eachEntry()) {
      total += entry.uncompressedSize;
      if (entry.isEncrypted() || entry.fileName.length > 1024 || this.entries.has(entry.fileName) ||
          total > 1024 * MiB || entry.uncompressedSize > 768 * MiB ||
          entry.uncompressedSize > Math.max(4 * MiB, entry.compressedSize * 200)) {
        throw new Error("表格压缩包异常或解压大小超限");
      }
      this.entries.set(entry.fileName, entry);
    }
  }

  async xml(path: string, configure: (parser: SaxesParser) => void, done = () => false, max = 768 * MiB) {
    const entry = this.entries.get(path);
    if (!entry) throw new Error(`缺少表格组件：${path.slice(0, 128)}`);
    if (entry.uncompressedSize > max) throw new Error("表格组件过大");
    const parser = new SaxesParser();
    parser.on("doctype", () => { throw new Error("表格不允许 XML DTD"); });
    configure(parser);
    const stream = await this.zip.openReadStreamPromise(entry);
    const decoder = new TextDecoder();
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > max || size > entry.uncompressedSize) throw new Error("表格解压大小超限");
      parser.write(decoder.decode(chunk, { stream: true }));
      if (done()) return;
    }
    parser.write(decoder.decode()).close();
  }
}

function local(name: string) { return name.slice(name.indexOf(":") + 1); }

async function xlsx(archive: Archive, view: Preview) {
  const ids: string[] = [];
  await archive.xml("xl/workbook.xml", p => p.on("opentag", ({ name, attributes: a }) => {
    if (local(name) === "sheet") {
      view.addSheet(a.name ?? "");
      ids.push(a["r:id"] ?? "");
    }
  }), undefined, 4 * MiB);
  view.selected();
  let path = "", strings = "xl/sharedStrings.xml";
  await archive.xml("xl/_rels/workbook.xml.rels", p => p.on("opentag", ({ name, attributes: a }) => {
    if (local(name) !== "Relationship" || a.TargetMode === "External" || !a.Target) return;
    const target = posix.resolve("/xl", a.Target).slice(1);
    if (a.Id === ids[view.request.sheetIndex]) path = target;
    if (a.Type?.endsWith("/sharedStrings")) strings = target;
  }), undefined, 4 * MiB);

  let row = 0, col = 0, cells: Cell[] = [], type = "", value = "", capture = false;
  await archive.xml(path, p => {
    p.on("opentag", ({ name, attributes: a }) => {
      if (view.truncated) return;
      const tag = local(name);
      if (tag === "row") {
        row = Number(a.r ?? row + 1);
        if (!Number.isInteger(row) || row < 1 || row > MAX_ROWS) throw new Error("表格行号异常");
        cells = []; col = 0;
      } else if (row >= view.request.startRow && tag === "c") {
        if (a.r) {
          const letters = /^([A-Z]{1,3})\d+$/.exec(a.r)?.[1];
          if (!letters) throw new Error("表格列号异常");
          col = 0;
          for (const c of letters) col = col * 26 + c.charCodeAt(0) - 64;
          col--;
        }
        if (col >= MAX_COLS) throw new Error("表格列号超限");
        type = a.t ?? ""; value = "";
      } else if (tag === "v" || tag === "t") capture = true;
    });
    p.on("text", text => { if (capture && value.length < LIMIT) value += text.slice(0, LIMIT - value.length); });
    p.on("closetag", ({ name }) => {
      if (view.truncated || row < view.request.startRow) return;
      const tag = local(name);
      if (tag === "v" || tag === "t") capture = false;
      if (tag === "c") {
        cells[col++] = type === "s" && value ? Number(value) : type === "b" ? (value === "1" ? "TRUE" : "FALSE") : value;
      } else if (tag === "row") view.addRow(row, cells);
    });
  }, () => view.truncated);

  if (!view.strings.size) return;
  // 共享表顺序未必与工作表相同；独立限制解析缓存，不能提前耗尽输出额度而漏掉首行。
  let index = -1, remaining = view.strings.size, budget = 8 * MiB;
  capture = false;
  await archive.xml(strings, p => {
    p.on("opentag", ({ name }) => {
      if (local(name) === "si") { index++; value = ""; }
      if (local(name) === "t") capture = view.strings.has(index);
    });
    p.on("text", text => { if (capture && value.length < LIMIT) value += text.slice(0, LIMIT - value.length); });
    p.on("closetag", ({ name }) => {
      if (local(name) === "t") capture = false;
      if (local(name) === "si" && view.strings.has(index)) {
        budget -= value.length;
        if (budget < 0) throw new Error("预览所需共享字符串过大");
        view.strings.set(index, value); remaining--;
      }
    });
  }, () => !remaining);
  if (remaining) throw new Error("共享字符串索引异常");
}

function repeat(raw: string | undefined, max: number) {
  const n = Number(raw ?? 1);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error("表格重复次数超限");
  return n;
}

async function ods(archive: Archive, view: Preview) {
  let active = false, row = 1, rows = 1, col = 0, cols = 1, cells: Cell[] = [];
  let value = "", fallback = "", capture = false;
  await archive.xml("content.xml", p => {
    p.on("opentag", ({ name, attributes: a }) => {
      if (name === "table:table") {
        active = view.names.length === view.request.sheetIndex;
        view.addSheet(a["table:name"] ?? "");
      }
      if (!active || view.truncated) return;
      if (name === "table:table-row") {
        rows = repeat(a["table:number-rows-repeated"], MAX_ROWS);
        col = 0; cells = [];
      } else if (name === "table:table-cell" || name === "table:covered-table-cell") {
        cols = repeat(a["table:number-columns-repeated"], MAX_COLS);
        value = "";
        fallback = a["office:value"] ?? a["office:string-value"] ?? a["office:date-value"] ?? a["office:boolean-value"] ?? "";
      } else if (name === "text:p") {
        capture = true;
        if (value && value.length < LIMIT) value += " ";
      } else if (capture && name === "text:s" && value.length < LIMIT) value += " ".repeat(repeat(a["text:c"], LIMIT));
    });
    p.on("text", text => { if (capture && value.length < LIMIT) value += text.slice(0, LIMIT - value.length); });
    p.on("closetag", ({ name }) => {
      if (name === "table:table") active = false;
      if (!active || view.truncated) return;
      if (name === "text:p") capture = false;
      if (name === "table:table-cell" || name === "table:covered-table-cell") {
        if (col + cols > MAX_COLS) throw new Error("表格列号超限");
        if (value || fallback) for (let i = 0; i < cols; i++) cells[col + i] = value || fallback;
        col += cols;
      } else if (name === "table:table-row") {
        if (row + rows - 1 > MAX_ROWS) throw new Error("表格行数超限");
        if (cells.length) {
          for (let i = Math.max(row, view.request.startRow); i < row + rows && !view.truncated; i++) view.addRow(i, cells);
        }
        row += rows;
      }
    });
  });
}

async function parse(request: Request) {
  if ((await stat(request.filePath)).size > 100 * MiB) throw new Error("表格超过 100 MiB");
  const view = new Preview(request);
  if (request.format === "xls") {
    // 只允许 OLE/BIFF，避免自动探测把改名的 ZIP 交给非流式解析器。
    const data = await readFile(request.filePath);
    if (data.subarray(0, 8).toString("hex") !== "d0cf11e0a1b11ae1") throw new Error("不支持的 XLS 文件");
    const book = XLSX.read(data, { type: "buffer", dense: true,
      cellFormula: false, cellHTML: false, cellText: false, bookVBA: false });
    for (const name of book.SheetNames) view.addSheet(name);
    view.selected();
    const rows = book.Sheets[book.SheetNames[request.sheetIndex]!]!["!data"] ?? [];
    for (let i = request.startRow - 1; i < rows.length && !view.truncated; i++) {
      if (rows[i]) view.addRow(i + 1, rows[i]!.map(cell => String(cell?.v ?? "")));
    }
  } else {
    const zip = await openPromise(request.filePath, { autoClose: false });
    try {
      const archive = new Archive(zip);
      await archive.index();
      if (request.format === "xlsx") await xlsx(archive, view);
      else await ods(archive, view);
    } finally { zip.close(); }
  }
  return view.render();
}

// XML 异常长 token 和旧版二进制格式解析均在限时、限堆的独立线程中进行。
if (parentPort && workerData?.sheetPreview) {
  parentPort.postMessage(await parse(workerData.sheetPreview));
}

let queue = Promise.resolve();
export async function sheetPreview(filePath: string, name: string, startRow = 1, sheetIndex = 0): Promise<string> {
  const format = /\.(xlsx|xls|ods)$/i.exec(name)?.[1]?.toLowerCase();
  if (!format) throw new Error("不支持的表格格式");
  if (!Number.isInteger(startRow) || startRow < 1 || startRow > MAX_ROWS || !Number.isInteger(sheetIndex) || sheetIndex < 0) {
    throw new Error("表格起始行或工作表索引无效");
  }
  const task = queue.then(() => new Promise<string>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { sheetPreview: { filePath, format, startRow, sheetIndex } },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const timer = setTimeout(() => { reject(new Error("表格预览超时")); void worker.terminate(); }, 30_000);
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => { clearTimeout(timer); reject(new Error("表格预览线程异常退出")); });
  }));
  queue = task.then(() => {}, () => {});
  return task;
}
