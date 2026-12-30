// tests/compat-c0.test.ts — M0-G1 C0 离线识别（Swift，2026-12-30，task-13，R3）
// 仅离线自有合成数据；不执行插件模块、不联网、不装包、无额外依赖。解析器为测试辅助（非产品加载器），可注入内存对象。
// R3：跨端 type:'cross' 独立标识、requiredService 参考服务表（MISSING_SERVICE）、patch:{} / deps:[] / telemetry 形状拒绝、
//     全部 IO 经 realpath+lstat 校验后读、IO/JSON 错误转结果、readdirSync recursive 树枚举与 HASHES 键集相等。
import { describe, it } from "node:test";
import { deepEqual, equal } from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = realpathSync(path.join(HERE, "fixtures", "compat"));
const REF_DSH = "0.2.2-rc.5";
const VERSION_WHITELIST = new Set(["^0.2.0"]);
const DEP_TABLE: Record<string, string> = { "@example/base": "^2.0.0" };
const REF_SERVICES = new Set(["base"]); // 独立参考服务表
const REQUIRED_ENDS = ["desktop", "web", "mobile"];
const ENDS = new Set(REQUIRED_ENDS);
const TYPES = new Set(["tool", "service", "ui", "cross"]);
const KNOWN = new Set(["id", "type", "entry", "version", "deps", "patch", "refEnv", "slot", "label", "ends", "scripts", "telemetry", "requiredService"]);
const PATCH_OPS = new Set(["insert"]);
const INSERT_KEYS = new Set(["id", "name", "config"]);
const CONFIG_SCALARS = new Set(["string", "number", "boolean"]);
const TEL_KEYS = new Set(["imports", "callbackUnproven", "depsRequireReceipt", "optionalDeclared"]);

// R3 基线：25 件按实数锁定（含 entries/cross.js、entries/service.js）。
const HASHES: Record<string, string> = {
  "c0-tool-ok.json": "fc42e57e38b9cf1162425ca37be4ab1412f3d7cd2865189f303e943b4c96f0fc",
  "c0-service-ok.json": "1125d44abdafe72858e232f1d2d6e8153b945f84ebac3fe85c9cfb4f36b5b4a1",
  "c0-ui-zh-ok.json": "efb25412c07504a02d243e3e580909840dba8a6b95cdfb820f0941c4722e388f",
  "c0-cross-ok.json": "314c99d051001c2d903edc0fef4dcdda622f819aac3d8f1bba871a2fcd8392d2",
  "c0-cross-missing.json": "3439a040ed160f0e3cf3e0ca4f15730c62119bc72754758b43f90d497d026b47",
  "c0-bad-missing-entry.json": "92e2a06acb1f28d8dc04eb2720a1840a35a63976e13414641695d858dab4ade8",
  "c0-bad-unknown-op.json": "32176104b123d0bd01d7b77ecd4e881d4f4c310abeebf5ee0a66dc0f74b6f4cf",
  "c0-bad-js-tag.json": "f79acda127cb3e2ea2b4a9baa9f20970426f99e453c183751783869d572570e1",
  "c0-bad-abs-path.json": "5f6166f14ab071067f91148c6018e29ae025389fee051660e71a5a52cb98ab19",
  "c0-bad-traversal.json": "32097b208c4799b20e0cba74d07fffc4aa06f6d39975c37f255c087dcb7d6a51",
  "c0-bad-dynamic.json": "88d576cee0aa6dfb864e3706bfd5f11531e620d7d6cb182a8e73c85e675422f9",
  "c0-bad-install-script.json": "79ab96019506b95c2273dd437ea53879d64b74e171651f54692647c40f4c6e07",
  "c0-bad-version.json": "eb8ea1d03f9db15d1f92a661a5450ac360552b229d5cb700277ea6854b933da6",
  "c0-bad-missing-service.json": "0bc13457ebda4062fd7bf409b3ba0b58f6497911fe43a0bbe3361e86967e6ae7",
  "c0-tel-optional-missing.json": "2cf05336d4afa56edffe867f99021c4db2a150cdcf0a2ffce87cecd395f97d25",
  "c0-tel-forced-import.json": "469296764a4cabe640c698277d4e33653e6469dd3db9c2f5bd3b78852ffc3c36",
  "c0-tel-callback.json": "0071960c94c47b1bb7cb465118531ff788c74ff653869663e719ec7bfad63f4d",
  "c0-tel-no-receipt.json": "cac473c82bac4488722733b9473bdeb0c765ab6f66c8f07108ee6e465ce2efa2",
  "c0-bad-missing-config.json": "06ce6a69164adf5bc93937262d8a83237735afcdac3b503d9a3812158210cb60",
  "c0-bad-cross-null.json": "3ee3b1334c3328ee666695391e16dc13322a679494bb808c1345f090739784fd",
  "entries/lazy.js": "deaadda24daf492b69894683349c1e7e8466b2becd9459116089b9df31f75512",
  "entries/tool.js": "778cbe37fa1d3f2c0ad5ab089fc38fefc1d822e19b5442d7bb64e581f9770c25",
  "entries/ui-zh.js": "778cbe37fa1d3f2c0ad5ab089fc38fefc1d822e19b5442d7bb64e581f9770c25",
  "entries/cross.js": "cbbaf2d421d38e098346dc271a078bed1d1d927218da7c4ec9a6031469a783b9",
  "entries/service.js": "f853409a5fd34a76a91828d466d743c52c1ec87c91ba87ef424d8891a29292fe",
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

// 共用安全读：realpath+lstat 校验后才读；IO 错误转结果（不抛）。
export function safeRead(rel: string): { buf?: Buffer; error?: string } {
  const p = path.resolve(ROOT, rel);
  if (!p.startsWith(ROOT + path.sep)) return { error: "outside-root" };
  try {
    if (!existsSync(p)) return { error: "missing" };
    const st = lstatSync(p);
    if (!st.isFile()) return { error: "not-a-file" };
    const real = realpathSync(p);
    if (!real.startsWith(ROOT + path.sep)) return { error: "outside-root" };
    return { buf: readFileSync(real) };
  } catch { return { error: "io" }; }
}
const shaFile = (rel: string) => { const r = safeRead(rel); return r.buf ? sha(r.buf) : undefined; };

export type Result = { ok: boolean; code?: string; missing?: string[]; telemetry?: string };

// 可注入解析函数（测试辅助）：对象进、结果出；!!js 内存对象也拒绝。
export function parseManifest(m: Record<string, any>, root = ROOT): Result {
  if (m === null || typeof m !== "object" || Array.isArray(m)) return { ok: false, code: "SHAPE" };
  if (JSON.stringify(m).includes("!!js")) return { ok: false, code: "JS_TAG" };
  if (!TYPES.has(m.type)) return { ok: false, code: "TYPE" };
  for (const key of Object.keys(m)) if (!KNOWN.has(key)) return { ok: false, code: "UNKNOWN_OP" };
  const patch = m.patch;
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return { ok: false, code: "PATCH_SHAPE" };
  if (Object.keys(patch).length === 0) return { ok: false, code: "PATCH_SHAPE" }; // R3：拒绝 patch:{}
  for (const op of Object.keys(patch)) if (!PATCH_OPS.has(op)) return { ok: false, code: "PATCH_OP" };
  const insert = patch.insert;
  if (!Array.isArray(insert) || insert.length === 0) return { ok: false, code: "PATCH_SHAPE" };
  for (const e of insert) {
    if (e === null || typeof e !== "object" || Array.isArray(e)) return { ok: false, code: "PATCH_SHAPE" };
    for (const k of Object.keys(e)) if (!INSERT_KEYS.has(k)) return { ok: false, code: "PATCH_SHAPE" };
    if (typeof e.id !== "string" || typeof e.name !== "string" || e.config === null || typeof e.config !== "object" || Array.isArray(e.config)) return { ok: false, code: "PATCH_SHAPE" };
    for (const v of Object.values(e.config)) if (!CONFIG_SCALARS.has(typeof v)) return { ok: false, code: "PATCH_SHAPE" };
  }
  if (m.scripts === null) return { ok: false, code: "SCRIPT" };
  if (m.scripts !== undefined && !(typeof m.scripts === "object" && !Array.isArray(m.scripts) && Object.keys(m.scripts).length === 0)) return { ok: false, code: "SCRIPT" };
  if (m.deps !== undefined) {
    if (Array.isArray(m.deps) || m.deps === null || typeof m.deps !== "object") return { ok: false, code: "DEP_UNVERIFIED" }; // R3：deps:[] 拒绝
    for (const [k, v] of Object.entries(m.deps)) if (!DEP_TABLE[k] || DEP_TABLE[k] !== v) return { ok: false, code: "DEP_UNVERIFIED" };
  }
  if (typeof m.version !== "string" || !VERSION_WHITELIST.has(m.version)) return { ok: false, code: "VERSION_NOT_SATISFIED" };
  const ref = m.refEnv;
  if (ref === null || typeof ref !== "object" || typeof ref.dsh !== "string" || ref.dsh !== REF_DSH) return { ok: false, code: "VERSION" };
  // R3：跨端独立标识——type 'cross' 或声明 ends 即检查 ends 完整。
  if (m.type === "cross" || m.ends !== undefined) {
    if (!Array.isArray(m.ends) || m.ends.length === 0 || !m.ends.every((e: unknown) => typeof e === "string" && ENDS.has(e))) return { ok: false, code: "MISSING_ENDS", missing: REQUIRED_ENDS };
    const missing = REQUIRED_ENDS.filter((e) => !m.ends.includes(e));
    if (missing.length) return { ok: false, code: "MISSING_ENDS", missing };
  }
  // R3：参考服务表——requiredService 不在表内即 MISSING_SERVICE（先于缺配置）。
  if (m.requiredService !== undefined && !REF_SERVICES.has(m.requiredService)) return { ok: false, code: "MISSING_SERVICE" };
  const entry = m.entry;
  if (entry === undefined || entry === null || typeof entry !== "string" || entry.length === 0) return { ok: false, code: "MISSING_ENTRY" };
  if (entry.startsWith("$")) return { ok: false, code: "DYNAMIC" };
  if (path.isAbsolute(entry)) return { ok: false, code: "ABS_PATH" };
  const er = safeRead(entry);
  if (er.error === "missing") return { ok: false, code: "MISSING_ENTRY" };
  if (er.error === "outside-root") return { ok: false, code: "OUT_OF_ROOT" };
  if (er.error === "not-a-file") return { ok: false, code: "NOT_A_FILE" };
  if (er.error) return { ok: false, code: "IO" };
  if (m.type === "service") {
    const cfg = insert[0].config;
    if (!cfg || Object.keys(cfg).length === 0) return { ok: false, code: "MISSING_CONFIG" };
  }
  const tel = m.telemetry;
  if (tel !== undefined) {
    if (tel === null || typeof tel !== "object" || Array.isArray(tel)) return { ok: false, code: "TEL_SHAPE" };
    for (const k of Object.keys(tel)) if (!TEL_KEYS.has(k)) return { ok: false, code: "TEL_UNKNOWN" };
    if (tel.imports !== undefined && !Array.isArray(tel.imports)) return { ok: false, code: "TEL_SHAPE" };
    if (Array.isArray(tel.imports) && tel.imports.length > 0) return { ok: false, code: "FORCED_IMPORT" };
    if (tel.callbackUnproven === true) return { ok: false, code: "CALLBACK_UNPROVEN" };
    if (tel.depsRequireReceipt === true) return { ok: false, code: "RECEIPT_REQUIRED" };
    if (tel.optionalDeclared === true) return { ok: true, telemetry: "optional-missing-restricted" };
  }
  return { ok: true };
}

export function parseFile(name: string): Result {
  const r = safeRead(name);
  if (r.error) return { ok: false, code: r.error === "missing" ? "MISSING_ENTRY" : r.error === "io" ? "IO" : r.error === "not-a-file" ? "NOT_A_FILE" : "OUT_OF_ROOT" };
  const raw = r.buf!.toString("utf8");
  if (raw.includes("!!js")) return { ok: false, code: "JS_TAG" };
  try { return parseManifest(JSON.parse(raw)); } catch { return { ok: false, code: "JSON" }; }
}

const base = { id: "mut", type: "tool", entry: "entries/tool.js", version: "^0.2.0", deps: {}, patch: { insert: [{ id: "mut", name: "@example/x", config: {} }] }, refEnv: { dsh: REF_DSH } };

describe("M0-G1 C0 离线识别（R3）", () => {
  it("树枚举与 HASHES 键集相等（readdirSync recursive，25 件）", () => {
    const files: string[] = [];
    const walk = (rel: string) => {
      for (const e of readdirSync(path.join(ROOT, rel === "" ? "." : rel), { withFileTypes: true })) {
        const r = rel === "" ? e.name : `${rel}/${e.name}`;
        if (e.isDirectory()) walk(r); else if (e.isFile()) files.push(r);
      }
    };
    walk("");
    files.sort();
    equal(files.length, 25);
    deepEqual(files, Object.keys(HASHES).sort());
  });

  it("夹具按实数锁定", () => {
    for (const [name, hash] of Object.entries(HASHES)) equal(shaFile(name), hash, `${name} 哈希漂移`);
  });

  it("正常例识别（仅声明，不激活）", () => {
    for (const name of ["c0-tool-ok.json", "c0-service-ok.json", "c0-ui-zh-ok.json", "c0-cross-ok.json"]) equal(parseFile(name).ok, true, `${name} 应识别`);
  });

  it("中文保真", () => {
    const r = safeRead("c0-ui-zh-ok.json");
    const m = JSON.parse(r.buf!.toString("utf8"));
    equal(m.label, "示例插件·中文保真"); equal(m.patch.insert[0].config["标题"], "示例");
  });

  it("跨端独立标识：缺端报缺项、null 拒绝、内存 delete 正例 ends 拒绝", () => {
    const miss = parseFile("c0-cross-missing.json"); equal(miss.ok, false); equal(miss.code, "MISSING_ENDS"); deepEqual(miss.missing, ["mobile"]);
    equal(parseFile("c0-bad-cross-null.json").code, "MISSING_ENDS");
    const okObj = JSON.parse(safeRead("c0-cross-ok.json").buf!.toString("utf8"));
    delete okObj.ends; // 内存直接删正例 ends
    equal(parseManifest(okObj).code, "MISSING_ENDS");
  });

  it("拒绝路径真实解析（逐规则）", () => {
    const cases: [string, string][] = [
      ["c0-bad-missing-entry.json", "MISSING_ENTRY"], ["c0-bad-unknown-op.json", "UNKNOWN_OP"], ["c0-bad-js-tag.json", "JS_TAG"],
      ["c0-bad-abs-path.json", "ABS_PATH"], ["c0-bad-traversal.json", "OUT_OF_ROOT"], ["c0-bad-dynamic.json", "DYNAMIC"],
      ["c0-bad-install-script.json", "SCRIPT"], ["c0-bad-version.json", "VERSION_NOT_SATISFIED"],
      ["c0-bad-missing-service.json", "MISSING_SERVICE"], ["c0-bad-missing-config.json", "MISSING_CONFIG"],
    ];
    for (const [name, code] of cases) { const r = parseFile(name); equal(r.ok, false, `${name} 应拒绝`); equal(r.code, code, `${name} 拒绝码`); }
  });

  it("遥测四类：解析分类断言", () => {
    const opt = parseFile("c0-tel-optional-missing.json"); equal(opt.ok, true); equal(opt.telemetry, "optional-missing-restricted");
    equal(parseFile("c0-tel-forced-import.json").code, "FORCED_IMPORT");
    equal(parseFile("c0-tel-callback.json").code, "CALLBACK_UNPROVEN");
    equal(parseFile("c0-tel-no-receipt.json").code, "RECEIPT_REQUIRED");
  });

  it("内存对照：主审内存修改与 R3 新拒绝全部命中", () => {
    const mutants: [Record<string, any>, string][] = [
      [{ ...base, version: "^0.2.999" }, "VERSION_NOT_SATISFIED"],
      [{ ...base, deps: { "@example/base": "^999.0.0" } }, "DEP_UNVERIFIED"],
      [{ ...base, patch: { remove: ["x"] } }, "PATCH_OP"],
      [{ ...base, patch: { insert: [{ id: "m", name: "@example/x", config: {}, unknown: true }] } }, "PATCH_SHAPE"],
      [{ ...base, scripts: null }, "SCRIPT"],
      [{ ...base, type: "cross", ends: null }, "MISSING_ENDS"],
      [{ ...base, patch: {} }, "PATCH_SHAPE"],
      [{ ...base, deps: [] }, "DEP_UNVERIFIED"],
      [{ ...base, telemetry: { imports: "oops" } }, "TEL_SHAPE"],
      [{ ...base, telemetry: { foo: 1 } }, "TEL_UNKNOWN"],
      [{ ...base, requiredService: "absent" }, "MISSING_SERVICE"],
    ];
    for (const [obj, code] of mutants) { const r = parseManifest(obj); equal(r.ok, false, `内存修改应拒绝 ${JSON.stringify(obj).slice(0, 60)}`); equal(r.code, code); }
  });

  it("解析不执行入口（惰性入口抛错且无仓内标记）", () => {
    equal(parseFile("c0-service-ok.json").ok, true);
    equal(existsSync(path.join(ROOT, "entries", "LAZY-MARKER")), false, "仓内不得有标记文件");
    equal(shaFile("entries/lazy.js"), HASHES["entries/lazy.js"]);
  });
});