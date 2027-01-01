// 架构边界检查的自检（MAINTENANCE.md §3 第 5 条「用故意违规样本验证检查生效」）。
// 规则：R-EXT/R-DIR/R-REL/R-NODE/R-EGRESS/R-URL/R-LISTEN/R-NEVER，每条有正反例，
// 反例断言命中预期规则编号（一样本多规则时断言预期规则在列）。
// R1（主审退修 2026-12-30）：listen 逐调用判第二实参/对象 host、不能证明即拒；
// host/tools 网络模块仅放行明确入站符号与类型；tools 取消 node:* 通配；
// 禁用模块走 AST 含副作用与动态导入；web/tools 出站按字面量判本机，动态不可判诚实记录。
// R2（主审批准重构 2026-12-30，L1–L5）：字面量归一（无替换模板同义）、具名导入对照原始导出名、
// listen 绑定证明作用域敏感（块/解构遮蔽、展开、重复 host 均拒）、零出站区（除 gateway/web）任何
// 出站调用即拒（含本机字面量、动态、globalThis./window. 成员形态）、测试矩阵按规则语义定归属。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AREA_CONFIG, EGRESS_EXEMPT, collectImports, analyzeSource } from "../scripts/boundary-rules.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootF = root.replace(/\\/g, "/");
const analyze = (area: string, relFile: string, text: string) => analyzeSource({ area, relFile, text, root: rootF });

test("collectImports 用 AST 收集：注释与字符串里的假 import 不算", () => {
  assert.deepEqual(collectImports(`
    // import { a } from "@voidsh/core";
    /* import fs from "node:fs"; */
    const s = "import x from 'node:os'";
    import { b } from "@voidsh/contracts";
    export { c } from "./other";
    await import("node:path");
    const r = require("node:util");
  `, "fixture.ts"), ["@voidsh/contracts", "./other", "node:path", "node:util"]);
});

test('宿主仅导入 TS 纯解析函数，不放行模块加载能力',()=>{
  const check=(src:string)=>analyze('apps/host','src/file-tools.ts',src);
  const valid='import { stripTypeScriptTypes } from "node:module";';
  assert.deepEqual(check(valid),[]);
  assert.ok(analyze('packages/core','src/a.ts',valid).length>0);
  for(const src of [
    'import { createRequire as stripTypeScriptTypes } from "node:module";',
    'import { stripTypeScriptTypes, registerHooks } from "node:module";',
    'import * as mod from "node:module";', 'import mod from "node:module";',
    'export * from "node:module";', 'export {createRequire} from "node:module";',
    'await import("node:module");', 'require("node:module");',
  ]) assert.ok(check(src).some(v=>v.rule==='R-NODE'),src);
});

test("正例：干净文件零违规", () => {
  for (const [area, text] of [
    ["packages/core", `import type { AuthorizationResult } from "@voidsh/contracts";\nexport const x = 1;\n`],
    ["packages/policy", `import { createHash } from "node:crypto";\nexport const h = createHash("sha256");\n`],
    ["apps/model-gateway", `import http from "node:http";\nexport const s = http.createServer;\n`],
    ["apps/host", `import { createServer } from "node:http";\nimport type { ServerResponse } from "node:http";\nimport path from "node:path";\nimport { hostname } from "node:os";\nexport const x = [createServer, path, hostname];\n`],
    ["apps/web", `export function boot(){ /* 纯浏览器 */ }\n`],
    ["tools", `import { createServer } from "node:http";\nexport const s = createServer;\n`],
  ] as const) {
    assert.deepEqual(analyze(area, "src/ok.ts", text), [], `${area} 干净样本不得有违规`);
  }
});

test("R-EXT：允许清单外的外部包", () => {
  const v = analyze("packages/core", "src/a.ts", `import { z } from "zod";\n`);
  assert.equal(v.length, 1);
  assert.equal(v[0]?.rule, "R-EXT");
  assert.match(v[0]?.found ?? "", /zod/);
  assert.deepEqual(analyze("packages/engine-pi", "src/a.ts", `import { x } from "@earendil-works/pi-ai";\n`), []);
  assert.equal(analyze("packages/engine-pi", "src/a.ts", `import { x } from "zod";\n`)[0]?.rule, "R-EXT");
});

test("1D：上游只允许指定层的精确入口", () => {
  for (const [area, spec] of [
    ["apps/host", "@earendil-works/pi-agent-core"],
    ["apps/host", "@deepseek-ai/cordis/lib/index.js"],
    ["packages/engine-pi", "@earendil-works/pi-ai/api/openai-completions"],
    ["apps/model-gateway", "@earendil-works/pi-ai/dist/models.js"],
    ["packages/core", "@deepseek-ai/cordis"],
  ] as const) {
    assert.equal(analyze(area, "src/a.ts", `import type { X } from "${spec}";`)[0]?.rule, "R-EXT");
  }
});

test("R-DIR：依赖矩阵外的内部包", () => {
  const v = analyze("packages/policy", "src/a.ts", `import { X } from "@voidsh/engine-pi";\n`);
  assert.equal(v.length, 1);
  assert.equal(v[0]?.rule, "R-DIR");
  assert.equal(analyze("packages/core", "src/a.ts", `import { H } from "@voidsh/host";\n`)[0]?.rule, "R-DIR");
  assert.deepEqual(analyze("packages/core", "src/a.ts", `import { A } from "@voidsh/contracts";\n`), []);
  assert.equal(analyze("packages/core", "src/a.ts", `import { B } from "@voidsh/policy";`)[0]?.rule, "R-DIR");
});

test("R-REL：跨包相对导入", () => {
  const v = analyze("packages/core", "src/a.ts", `import { X } from "../../host/src/host";\n`);
  assert.equal(v.length, 1);
  assert.equal(v[0]?.rule, "R-REL");
  assert.deepEqual(analyze("packages/core", "src/a.ts", `import { X } from "./sub/b";\n`), []);
  assert.equal(analyze("packages/core", "src/a.ts", `import { X } from "../../apps/web/src/x";\n`)[0]?.rule, "R-REL");
});

test("R-NODE：允许清单外的 node 内置", () => {
  const v = analyze("packages/core", "src/a.ts", `import { readFileSync } from "node:fs";\n`);
  assert.equal(v.length, 1);
  assert.equal(v[0]?.rule, "R-NODE");
  assert.equal(analyze("apps/web", "src/a.ts", `import p from "node:path";\n`)[0]?.rule, "R-NODE");
});

test("R-NODE R1：host/tools 网络模块仅放行明确入站符号与类型，默认/命名空间/动态取客户端均拒", () => {
  // 主审复现①：host 里 request 出站客户端未拦
  const v = analyze("apps/host", "src/h.ts", `import { request } from "node:http";\nrequest(u);\n`);
  assert.ok(v.some((x) => x.rule === "R-NODE" && /request/.test(x.found)), "request 应命中 R-NODE");
  // 默认导入 = 拿到整个模块对象（含 request/get）
  assert.ok(analyze("apps/host", "src/h.ts", `import http from "node:http";\n`).some((x) => x.rule === "R-NODE"));
  // 命名空间导入同理
  assert.ok(analyze("apps/host", "src/h.ts", `import * as http from "node:http";\n`).some((x) => x.rule === "R-NODE"));
  // 动态 import 拿客户端
  assert.ok(analyze("apps/host", "src/h.ts", `const m = await import("node:http");\nm.request(u);\n`).some((x) => x.rule === "R-NODE"));
  // 清单内符号放行；type-only 放行（运行时擦除）
  assert.deepEqual(analyze("apps/host", "src/h.ts", `import { createServer } from "node:http";\nimport type { IncomingMessage } from "node:http";\nexport const x = [createServer];\n`), []);
  // 混合导入：清单外符号在列即拒
  assert.ok(analyze("apps/host", "src/h.ts", `import { createServer, get } from "node:http";\n`).some((x) => x.rule === "R-NODE"));
  // 非网络模块（path/os/process）默认导入不受此限（实物 main.ts:12-14 形态）
  assert.deepEqual(analyze("apps/host", "src/h.ts", `import os from "node:os";\nimport process from "node:process";\nexport const x = [os, process];\n`), []);
});

test("R-NODE R1：tools 取消 node:* 通配，只准实需；禁用模块含副作用与动态导入命中 R-NEVER", () => {
  // tools 实需之外（主审：取消通配）
  assert.ok(analyze("tools", "src/t.ts", `import fs from "node:fs";\n`).some((x) => x.rule === "R-NODE"));
  // 实需内具名放行
  assert.deepEqual(analyze("tools", "src/t.ts", `import { createServer } from "node:http";\nimport { pathToFileURL } from "node:url";\nexport const x = [createServer, pathToFileURL];\n`), []);
  // 副作用导入（无绑定）也要命中 R-NEVER
  assert.ok(analyze("tools", "src/t.ts", `import "node:child_process";\n`).some((x) => x.rule === "R-NEVER"));
  // 动态导入命中 R-NEVER
  assert.ok(analyze("tools", "src/t.ts", `const cp = await import("node:child_process");\n`).some((x) => x.rule === "R-NEVER"));
  // require 形态命中 R-NEVER
  assert.ok(analyze("tools", "src/t.ts", `const cp = require("child_process");\n`).some((x) => x.rule === "R-NEVER"));
  // 任意区域禁用模块都命中（host 示例）
  assert.ok(analyze("apps/host", "src/h.ts", `import { execSync } from "node:child_process";\n`).some((x) => x.rule === "R-NEVER"));
  assert.ok(analyze("apps/host", "src/h.ts", `eval("1+1");\n`).some((x) => x.rule === "R-NEVER"));
  assert.ok(analyze("apps/host", "src/h.ts", `const f = new Function("return 1");\n`).some((x) => x.rule === "R-NEVER"));
});

test("R-EGRESS R1：web/tools 出站按字面量判，动态不可判放行并诚实记录", () => {
  // 主审复现③：web 目录整体豁免被打破——非本机字面量必须拦
  assert.ok(analyze("apps/web", "src/p.js", `fetch('https://example.invalid');\n`).some((x) => x.rule === "R-EGRESS"));
  assert.ok(analyze("apps/web", "src/p.js", `new WebSocket('wss://evil.example/e');\n`).some((x) => x.rule === "R-EGRESS"));
  // 协议相对非本机主机也拦
  assert.ok(analyze("apps/web", "src/p.js", `fetch('//evil.example/x');\n`).some((x) => x.rule === "R-EGRESS"));
  // 本机/相对路径放行（保留现有本机 api 封装形态）
  assert.deepEqual(analyze("apps/web", "src/p.js", `fetch('/api/runs');\nfetch('./rel');\nnew WebSocket('ws://127.0.0.1:8788/events');\n`), []);
  // 动态实参不可判 → 放行（app.js:37 api() 封装即此形态），边界记录在 PROGRESS
  assert.deepEqual(analyze("apps/web", "src/p.js", `async function api(path){ return fetch(path); }\n`), []);
  // 模型出口层仍整体豁免
  assert.deepEqual(analyze("apps/model-gateway", "src/g.ts", `export const g = () => fetch("https://api.minimax.io");\n`), []);
});

test("R-URL：硬编码端点只允许回环与模板拼接（豁免区外）", () => {
  assert.equal(analyze("packages/core", "src/a.ts", `export const u = "https://api.example.com/v1";\n`)[0]?.rule, "R-URL");
  assert.deepEqual(analyze("packages/core", "src/a.ts", `export const u = "http://127.0.0.1:8788/health";\n`), []);
  assert.deepEqual(analyze("packages/core", "src/a.ts", `export const u = "http://localhost:1/x";\n`), []);
  assert.deepEqual(analyze("apps/host", "src/a.ts", "export const u = `${origin}/api/runs`;\n"), []);
  assert.deepEqual(analyze("apps/model-gateway", "src/g.ts", `export const u = "https://api.minimax.io";\n`), []);
});

test("R-LISTEN R1：逐调用判 host，不能证明或缺省均拒，无文件文本兜底", () => {
  const mk = (body: string) => "const server = { listen(..._a: unknown[]) {} };\n" + body + "\n";
  // 字面量回环 → 干净；字面量非回环（含 0.0.0.0）→ 违规
  assert.deepEqual(analyze("apps/host", "src/a.ts", mk('server.listen(8788, "127.0.0.1");')), []);
  assert.equal(analyze("apps/host", "src/a.ts", mk('server.listen(8788, "0.0.0.0");'))[0]?.rule, "R-LISTEN");
  assert.equal(analyze("apps/host", "src/a.ts", mk('server.listen(8788, "192.168.1.5");'))[0]?.rule, "R-LISTEN");
  // '::1' 是回环（旧版文本兜底误拒，主审复现①）
  assert.deepEqual(analyze("apps/host", "src/a.ts", mk("server.listen(8080, '::1');")), []);
  // 主审复现①：注释里有 127.0.0.1 但实参 0.0.0.0 → 必须拒（文本兜底已删）
  assert.equal(analyze("apps/host", "src/a.ts", mk("server.listen(8080,'0.0.0.0'); // 127.0.0.1"))[0]?.rule, "R-LISTEN");
  // 主审复现①：缺省 host → 拒
  assert.equal(analyze("apps/host", "src/a.ts", mk("server.listen();"))[0]?.rule, "R-LISTEN");
  assert.equal(analyze("apps/host", "src/a.ts", mk("server.listen(8788);"))[0]?.rule, "R-LISTEN");
  // 顶层 const 回溯（main.ts 实物形态）→ 放行；0.0.0.0 → 拒
  const withHost = (value: string) => 'const host = "' + value + '";\n' + mk("server.listen(port, host);");
  assert.deepEqual(analyze("apps/host", "src/a.ts", withHost("127.0.0.1")), []);
  assert.equal(analyze("apps/host", "src/a.ts", withHost("0.0.0.0"))[0]?.rule, "R-LISTEN");
  // 主审复现①：函数参数遮蔽顶层 const → 不能证明，拒
  const shadow = 'const host = "127.0.0.1";\nfunction start(host: string) { server.listen(8000, host); }\n';
  assert.equal(analyze("apps/host", "src/a.ts", shadow)[0]?.rule, "R-LISTEN");
  // 对象形态 listen({ port, host })
  assert.deepEqual(analyze("apps/host", "src/a.ts", mk('server.listen({ port: 8788, host: "127.0.0.1" });')), []);
  assert.equal(analyze("apps/host", "src/a.ts", mk('server.listen({ port: 8788, host: "0.0.0.0" });'))[0]?.rule, "R-LISTEN");
  // 透传变量 → 不可证明，拒（旧版文件文本兜底会放行带注释的文件）
  assert.equal(analyze("tools", "src/a.ts", mk("server.listen(Number(process.env.PORT || 0), addr);"))[0]?.rule, "R-LISTEN");
});

test("R-NODE R2：具名导入对照原始导出名，别名不能冒充白名单（L2）", () => {
  // `request as createServer`：本地名是 createServer，原始导出名是 request → 拒
  assert.ok(analyze("apps/host", "src/h.ts", `import { request as createServer } from "node:http";\ncreateServer();\n`).some((x) => x.rule === "R-NODE" && /request/.test(x.found)), "别名导入应命中 R-NODE 且报原始导出名");
  // `createServer as make`：原始导出名在清单 → 放行
  assert.deepEqual(analyze("apps/host", "src/h.ts", `import { createServer as make } from "node:http";\nexport const s = make;\n`), []);
  // `export *` 归一为命名空间形态 → 拒
  assert.ok(analyze("apps/host", "src/h.ts", `export * from "node:http";\n`).some((x) => x.rule === "R-NODE"));
});

test("R-NEVER R2：无替换模板说明符归一后同样命中（L1）", () => {
  // 反引号无替换模板与字符串字面量同义：`import(\`node:child_process\`)` 必须拦
  assert.ok(analyze("tools", "src/t.ts", "const cp = await import(`node:child_process`);\n").some((x) => x.rule === "R-NEVER"), "无替换模板动态导入应命中 R-NEVER");
  // 注：静态 import 的说明符按语言规范只允许字符串字面量（模板仅见于动态 import()），无第二种静态形态可补。
});

test("R-LISTEN R2：块级/解构遮蔽、对象展开与重复 host 均拒（L3）", () => {
  const mk = (body: string) => "const server = { listen(..._a: unknown[]) {} };\n" + body + "\n";
  // 块级 const 遮蔽顶层 const → 不可证明
  const block = 'const host = "127.0.0.1";\n{ const host = "0.0.0.0"; server.listen(8080, host); }\n';
  assert.equal(analyze("apps/host", "src/a.ts", block)[0]?.rule, "R-LISTEN");
  // 解构形参遮蔽 → 不可证明
  const destructure = 'const host = "127.0.0.1";\nfunction start({ host }: { host: string }) { server.listen(8080, host); }\n';
  assert.equal(analyze("apps/host", "src/a.ts", destructure)[0]?.rule, "R-LISTEN");
  // 对象实参含展开 → 可覆写，拒
  const spread = 'const cfg = { host: "0.0.0.0" };\n' + mk('server.listen({ port: 8788, host: "127.0.0.1", ...cfg });');
  assert.equal(analyze("apps/host", "src/a.ts", spread)[0]?.rule, "R-LISTEN");
  // 重复 host 属性 → 歧义，拒
  const dup = mk('server.listen({ host: "127.0.0.1", host: "0.0.0.0" });');
  assert.equal(analyze("apps/host", "src/a.ts", dup)[0]?.rule, "R-LISTEN");
  // 无替换模板字面量 host 与字符串同义 → 放行
  assert.deepEqual(analyze("apps/host", "src/a.ts", mk("server.listen(8788, `127.0.0.1`);")), []);
});

test("R-EGRESS R2：除 gateway/web 外零出站，本机与动态、裸调用与成员形态均拒（L4）", () => {
  // 零出站区：本机字面量也拒（host/tools 仅入站）
  assert.ok(analyze("apps/host", "src/h.ts", `fetch('http://127.0.0.1:1/x');\n`).some((x) => x.rule === "R-EGRESS"), "host 本机 fetch 应命中 R-EGRESS");
  assert.ok(analyze("tools", "src/t.ts", `new WebSocket('ws://127.0.0.1:1/e');\n`).some((x) => x.rule === "R-EGRESS"), "tools 本机 WebSocket 应命中 R-EGRESS");
  // 零出站区：动态实参与相对路径同样拒
  assert.ok(analyze("packages/core", "src/a.ts", `export function go(url: string){ return fetch(url); }\n`).some((x) => x.rule === "R-EGRESS"), "core 动态 fetch 应命中 R-EGRESS");
  assert.ok(analyze("packages/core", "src/a.ts", `fetch('/api/runs');\n`).some((x) => x.rule === "R-EGRESS"), "core 相对路径 fetch 应命中 R-EGRESS");
  // 成员形态：globalThis./window. 上的裸客户端同判
  assert.ok(analyze("packages/core", "src/a.ts", `globalThis.fetch(u);\n`).some((x) => x.rule === "R-EGRESS"));
  assert.ok(analyze("packages/core", "src/a.ts", `window.fetch(u);\n`).some((x) => x.rule === "R-EGRESS"));
  // web 无替换模板字面量同义判定
  assert.deepEqual(analyze("apps/web", "src/p.js", "fetch(`/api/runs`);\n"), []);
  assert.ok(analyze("apps/web", "src/p.js", "new WebSocket(`wss://evil.example/${x}`);\n").some((x) => x.rule === "R-EGRESS"), "web 模板头部非本机应命中 R-EGRESS");
});

test("规则归属 R2：R-NODE 管模块准入，R-EGRESS 管调用（L5 测试假设）", () => {
  // 主审复测纠偏：模块形态的出站能力（core 默认导入 https）归 R-NODE，不归 R-EGRESS
  assert.equal(analyze("packages/core", "src/a.ts", `import https from "node:https";\nhttps.get(u);\n`)[0]?.rule, "R-NODE");
  // 调用形态归 R-EGRESS（core 是零出站区）
  assert.ok(analyze("packages/core", "src/a.ts", `https.get(u);\n`).every((x) => x.rule !== "R-NODE"));
});

test("豁免区必须带非空理由（EGRESS_EXEMPT 防「先放行再说」）", () => {
  assert.deepEqual(Object.keys(EGRESS_EXEMPT), ["apps/model-gateway"], "R1 起 tools/web 不再整体豁免出站");
  for (const [dir, reason] of Object.entries(EGRESS_EXEMPT)) {
    assert.ok(dir.length > 0 && reason.trim().length > 0, `豁免目录 ${dir} 必须带理由`);
    assert.ok(AREA_CONFIG[dir], `豁免目录 ${dir} 必须在 AREA_CONFIG 有区域配置`);
  }
});

test("真实工作区扫描：check-boundaries CLI 必须通过", () => {
  const out = execFileSync(process.execPath, [path.join(root, "scripts", "check-boundaries.mjs")], { encoding: "utf8" });
  assert.match(out, /架构边界检查通过/);
});
test('只有 Bash 执行器和系统目录外壳可具名静态导入 spawn', () => {
  const ok = "import { spawn } from 'node:child_process'";
  for (const file of ['src/builtins/services/bash.ts', 'src/builtins/services/os-shell.ts']) {
    assert.deepEqual(analyze('apps/host', file, ok), []);
    for (const source of ["import { exec } from 'node:child_process'", "import * as cp from 'node:child_process'", "export { spawn } from 'node:child_process'", "import('node:child_process')"]) {
      assert.ok(analyze('apps/host', file, source).some(v => v.rule === 'R-NEVER'));
    }
  }
  assert.ok(analyze('apps/host', 'src/runtime.ts', ok).some(v => v.rule === 'R-NEVER'));
});
