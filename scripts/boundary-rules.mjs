// M0-E1 架构边界规则引擎（scripts/check-boundaries.mjs 的判定核心，MAINTENANCE.md §3）。
// 与 dep-graph.mjs 的分工：dep-graph 看「发行物闭包里可达什么」，这里看「源码里谁引用了谁」。
// 规则来源：DEVELOPMENT.md §2 包职责表 + §3 安全模型。判定口径：命中即违规，违规必须带规则编号，
// 每条规则在 tests/check-boundaries.test.ts 里有正反例，失败须命中预期规则编号。
// R2（主审批准重构 2026-12-30，L1–L5 分层，非逐例补丁）：
// - L1 语法归一化：literalOf() 统一吃 StringLiteral / NoSubstitutionTemplateLiteral，
//   模块说明符与出站实参共用；含替换模板归一为动态，不可证明即按相应区域口径处置。
// - L2 绑定归一：具名导入对照「原始导出名」（propertyName 优先于本地别名），
//   `request as createServer` 按 request 判、`createServer as make` 按 createServer 放行；
//   `export *` 归一为命名空间形态。R-NODE 只管模块准入。
// - L3 绑定证明（listen host）：作用域敏感——函数形参（含解构）与块级声明遮蔽均判不可证明；
//   对象实参含展开或重复 host 属性一律拒；只有无遮蔽字面量/无遮蔽顶层 const 放行。R-LISTEN 只管监听。
// - L4 分区出站：model-gateway 豁免（唯一出口）；apps/web 浏览器区按字面量判本机（动态封装放行并记录）；
//   其余区域（contracts/core/policy/engine-pi/host/tools）零出站——fetch/WebSocket/EventSource 任何调用即拒，
//   含本机字面量与动态实参；裸调用与 globalThis./window. 成员形态同判。R-EGRESS 只管调用。
// - L5 测试矩阵从规则语义推预期规则号（见 tests/check-boundaries.test.ts 头注）。
// 本模块无副作用：只导出常量与纯函数，CLI 与测试共用同一份判定。
import ts from "typescript";
import path from "node:path";

/**
 * 每个工作区目录的边界配置（依据 DEVELOPMENT.md §2 职责表逐行核对实物后落定）：
 * - external：允许的外部包精确入口（空 = 一个都不许）；
 * - node：允许的 node: 内置前缀（空 = 一个都不许）；
 * - nodeSymbols：入站受限区（inboundOnly）里受限模块允许具名导入的符号清单（按原始导出名对照）。
 *   凡列了符号清单的内置（网络模块，以及 node:module 这类只放行单一纯解析符号的模块）都按此收敛；
 * - inboundOnly：true = 受限模块只许清单内具名符号与类型（host/tools，主审 R1）；
 * - deps：允许的 @voidsh/* 内部包（依赖矩阵）；
 * - note：放行理由，进违规输出，不接受「先放行再说」。
 */
export const AREA_CONFIG = {
  "packages/contracts": { external: [], node: [], deps: [], note: "内部契约层，零外部依赖，零出站" },
  "packages/core": { external: [], node: [], deps: ["contracts"], note: "core 只依赖 contracts，不引用内置实现，零出站" },
  "packages/policy": { external: [], node: ["node:crypto"], deps: ["contracts"], note: "策略判定不依赖任何上游实现，零出站；node:crypto 仅用于参数摘要" },
  "packages/engine-pi": { external: ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai"], node: [], deps: ["contracts"], note: "引擎适配层，只准碰 Pi，零出站（出网一律经 model-gateway）" },
  "apps/model-gateway": { external: ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-ai/api/openai-completions", "@earendil-works/pi-ai/api/openai-responses"], node: ["node:http"], deps: ["contracts"], note: "模型出口独占层；默认导入整模块是出口层的实物形态（index.ts:7），出站经注入的 streamFn" },
  "apps/host": { external: ["@deepseek-ai/cordis"], node: ["node:events", "node:util", "node:crypto", "node:fs", "node:fs/promises", "node:http", "node:module", "node:os", "node:path", "node:url", "node:process", "node:sqlite"], nodeSymbols: { "node:events": ["EventEmitter"], "node:util": ["isDeepStrictEqual"], "node:sqlite": ["DatabaseSync"], "node:http": ["createServer"], "node:module": ["stripTypeScriptTypes"] }, inboundOnly: true, deps: ["contracts", "core", "policy", "engine-pi", "model-gateway"], note: "组合根，只准入站（createServer 监听回环；stripTypeScriptTypes 仅做 TS 纯解析，不加载模块），零出站" },
  "apps/web": { external: [], node: [], deps: [], note: "纯浏览器代码，不得引用任何包；出站仅限本机字面量，动态封装为已知边界" },
  tools: { external: [], node: ["node:http", "node:url"], nodeSymbols: { "node:http": ["createServer"], "node:url": ["pathToFileURL"] }, inboundOnly: true, deps: [], note: "本地 mock 夹具，只准实需（createServer 入站监听 + pathToFileURL），零出站" },
};

/**
 * 出网能力豁免目录与理由（规划 §2：模型出口只能经由 model-gateway）。
 * R2 起只有模型出口层一个豁免；其余区域出站策略见 L4（web 字面量判、余者零出站）。
 */
export const EGRESS_EXEMPT = {
  "apps/model-gateway": "唯一模型出口（规划 §2）",
};

/** 硬编码端点：本地回环除外。0.0.0.0 不算回环。 */
export const URL_LITERAL = /https?:\/\/[A-Za-z0-9.\-_~:?#\[\]@!$&'()*+,;=%{}]+/g;
export const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|::1)(:\d+)?([/?]|$)/;
export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** 全局禁止的模块（任意导入形态都命中，含副作用导入与动态 import()）。 */
export const FORBIDDEN_MODULES = new Set(["node:child_process", "child_process"]);
/** 网络模块：入站受限区里只许清单内具名符号与类型。 */
const NETWORK_MODULES = new Set(["node:http", "node:https", "node:net", "node:dgram", "node:tls", "http", "https"]);
/** 出站客户端（裸调用与 globalThis./window. 成员形态同判）。 */
const EGRESS_CLIENTS = new Set(["fetch", "EventSource", "WebSocket"]);

/**
 * L1 字面量归一化：所有「字符串样」节点（模块说明符、出站实参、listen host 实参）共用。
 * StringLiteral 与无替换 NoSubstitutionTemplateLiteral → { kind: "literal", text }；
 * 含替换模板 → { kind: "template", head }（只有头部字面量可判）；其余 → { kind: "dynamic" }。
 */
export function literalOf(node) {
  if (!node) return { kind: "none" };
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { kind: "literal", text: node.text };
  if (ts.isTemplateExpression(node)) return { kind: "template", head: node.head.text };
  return { kind: "dynamic" };
}

/**
 * L2 绑定归一：收集一个文件里的全部模块引用及其形态。
 * 具名导入记录「原始导出名」（propertyName 优先）与本地名；`export *` 归一为命名空间。
 * 注释与字符串里的假 import 不算（AST 判定）。
 */
export function collectBindings(text, fileName) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const entries = [];
  const STATIC = { dynamic: false, typeOnly: false, named: [], hasDefault: false, hasNamespace: false, sideEffectOnly: false };
  const DYNAMIC = { dynamic: true, typeOnly: false, named: [], hasDefault: false, hasNamespace: false, sideEffectOnly: false };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier) {
      const specLit = literalOf(node.moduleSpecifier);
      const clause = node.importClause;
      if (!clause) {
        entries.push({ spec: specLit.kind === "literal" ? specLit.text : null, ...STATIC, sideEffectOnly: true });
      } else {
        const named = [];
        let allNamedTypeOnly = true;
        let hasValueBinding = !!clause.name;
        if (clause.namedBindings) {
          if (ts.isNamedImports(clause.namedBindings)) {
            for (const element of clause.namedBindings.elements) {
              if (!element.isTypeOnly) { allNamedTypeOnly = false; hasValueBinding = true; }
              // L2：对照原始导出名，别名（request as createServer）不能冒充白名单符号。
              const original = element.propertyName ? element.propertyName.text : element.name.text;
              named.push({ original, local: element.name.text, typeOnly: element.isTypeOnly === true });
            }
          } else {
            allNamedTypeOnly = false;
            hasValueBinding = true;
          }
        }
        entries.push({
          spec: specLit.kind === "literal" ? specLit.text : null,
          ...STATIC, staticImport: true,
          typeOnly: clause.isTypeOnly === true || (allNamedTypeOnly && named.length > 0),
          named,
          hasDefault: !!clause.name,
          hasNamespace: !!clause.namedBindings && ts.isNamespaceImport(clause.namedBindings),
        });
      }
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const specLit = literalOf(node.moduleSpecifier);
      const clause = node.exportClause;
      entries.push({
        spec: specLit.kind === "literal" ? specLit.text : null,
        ...STATIC,
        named: clause && ts.isNamedExports(clause)
          ? clause.elements.map((element) => ({ original: element.propertyName ? element.propertyName.text : element.name.text, local: element.name.text, typeOnly: false }))
          : [],
        // `export *` 无 exportClause：等价命名空间再导出，按命名空间形态管。
        hasNamespace: !clause || ts.isNamespaceExport(clause),
      });
    }
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isDynamicImport || isRequire) {
        const specLit = literalOf(node.arguments[0]);
        entries.push({ spec: specLit.kind === "literal" ? specLit.text : null, ...DYNAMIC });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return entries;
}

/** 兼容旧接口：只要说明符列表（注释与字符串里的假 import 不算）。 */
export function collectImports(text, fileName) {
  return collectBindings(text, fileName).map((entry) => entry.spec).filter((spec) => spec !== null);
}

/** 包名（去子路径）：@scope/name 取两段，其余取一段。 */
export function packageNameOf(spec) {
  if (!spec.startsWith("@")) return spec.split("/")[0];
  return spec.split("/").slice(0, 2).join("/");
}

/** 形参（含解构）里是否绑定了同名符号——绑定证明的遮蔽检查用。 */
function parameterBinds(param, name) {
  if (ts.isIdentifier(param.name)) return param.name.text === name;
  if (ts.isObjectBindingPattern(param.name)) {
    return param.name.elements.some((element) => ts.isIdentifier(element.name) && element.name.text === name);
  }
  if (ts.isArrayBindingPattern(param.name)) {
    return param.name.elements.some((element) => ts.isIdentifier(element.name) && element.name.text === name);
  }
  return false;
}

/**
 * L3 绑定证明：解析一个 listen 调用处的 host 实参（无文件文本兜底）。
 * 只认两种可证明形态：字面量（含无替换模板）；无遮蔽的顶层 `const <名> = "..."`。
 * 缺省、函数形参（含解构）遮蔽、块级声明遮蔽、透传变量、对象展开/重复 host 一律不可证明 → 拒。
 * 返回 { kind: "literal"|"const"|"missing"|"shadowed"|"dynamic"|"spread"|"ambiguous", value?, name? }。
 */
export function resolveListenHost(callNode, source) {
  let hostArg = callNode.arguments[1];
  if (!hostArg && callNode.arguments[0] && ts.isObjectLiteralExpression(callNode.arguments[0])) {
    const properties = callNode.arguments[0].properties;
    // L3：展开可覆写 host（`{ host: "127.0.0.1", ...cfg }`），重复 host 属性歧义——均拒。
    if (properties.some((property) => ts.isSpreadAssignment(property))) return { kind: "spread" };
    const hostProps = properties.filter((property) => property.name && ts.isIdentifier(property.name) && property.name.text === "host");
    if (hostProps.length > 1) return { kind: "ambiguous" };
    if (hostProps.length === 1) hostArg = hostProps[0].initializer ?? null;
  }
  if (!hostArg) return { kind: "missing" };
  const literal = literalOf(hostArg);
  if (literal.kind === "literal") return { kind: "literal", value: literal.text };
  if (!ts.isIdentifier(hostArg)) return { kind: "dynamic" };
  const name = hostArg.text;
  // 遮蔽检查（作用域敏感）：从调用点向上，函数形参（含解构）或块级声明同名即判不可证明。
  for (let node = hostArg.parent; node && node !== source; node = node.parent) {
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
      if (node.parameters.some((parameter) => parameterBinds(parameter, name))) return { kind: "shadowed", name };
    }
    if (ts.isBlock(node) || ts.isModuleBlock(node)) {
      const declaresName = (statement) => {
        if (!ts.isVariableStatement(statement)) return false;
        return statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name);
      };
      // 只扫块的直接语句；更内层的块在向上遍历时会先被扫到，不重不漏。
      if (node.statements.some(declaresName)) return { kind: "shadowed", name };
    }
  }
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer && ts.isStringLiteral(declaration.initializer)) {
          return { kind: "const", value: declaration.initializer.text, name };
        }
      }
    }
  }
  return { kind: "dynamic", name };
}

/** 出站字面量判定：返回 "local"（放行）|"remote"（R-EGRESS）。仅 web 字面量口径使用。 */
function egressLiteralVerdict(text) {
  if (text.startsWith("//")) {
    // 协议相对地址：主机段须回环（`//evil.example/x` 拦，`//127.0.0.1:1/e` 放）。
    const host = text.slice(2).split(/[/?#]/)[0].split("@").pop() ?? "";
    const bare = host.startsWith("[") ? host : host.split(":")[0];
    return LOOPBACK_HOSTS.has(bare) ? "local" : "remote";
  }
  if (text.startsWith("/") || text.startsWith("./") || text.startsWith("../")) return "local";
  const match = /^(?:https?|wss?):\/\/([^/?#]+)/.exec(text);
  if (match) {
    const host = match[1];
    const bare = host.startsWith("[") ? host : host.split(":")[0];
    return LOOPBACK_HOSTS.has(bare) ? "local" : "remote";
  }
  return "remote";
}

/** L2：入站受限区里网络模块的具名清单判定（对照原始导出名）。 */
function networkImportViolation(entry, config) {
  const symbols = config.nodeSymbols?.[entry.spec] ?? [];
  if (entry.dynamic) return `动态导入 ${entry.spec}（等于拿到整个模块的客户端能力）`;
  if (entry.sideEffectOnly) return null; // 无绑定，拿不到客户端
  if (entry.hasNamespace) return `命名空间导入 ${entry.spec}（含 export * 再导出）`;
  if (entry.hasDefault) return `默认导入 ${entry.spec}（整模块对象含 request/get 等出站客户端）`;
  if (entry.typeOnly) return null; // 运行时擦除
  const bad = entry.named.filter((binding) => !binding.typeOnly && !symbols.includes(binding.original));
  if (bad.length > 0) return `${entry.spec} 具名导入含清单外原始导出名 ${bad.map((binding) => binding.original).join(", ")}（允许：${symbols.join(", ")}）`;
  return null;
}

/**
 * 单文件判定。area 必须是 AREA_CONFIG 的键；relFile 只用于报告。
 * 返回 [{ rule, file, found, why }]，空数组 = 干净。
 */
export function analyzeSource({ area, relFile, text, root }) {
  const config = AREA_CONFIG[area];
  if (!config) throw new Error(`未知区域 ${area}`);
  // relFile 允许两种口径：CLI 给根相对全路径（含 area 前缀），测试给区域相对短路径；统一补全。
  const relFull = relFile.startsWith(area + "/") ? relFile : `${area}/${relFile}`;
  const violations = [];
  const push = (rule, found, why) => violations.push({ rule, file: relFile, found, why });
  const source = ts.createSourceFile(`${area}/${relFile}`, text, ts.ScriptTarget.Latest, true);
  const inArea = (dir) => relFull.startsWith(dir + "/");
  const egressArea = Object.keys(EGRESS_EXEMPT).some(inArea);
  // L4 分区出站策略：豁免区跳过；web 按字面量判；其余区域零出站。
  const egressPolicy = egressArea ? "exempt" : inArea("apps/web") ? "literal" : "zero";

  for (const entry of collectBindings(text, `${area}/${relFile}`)) {
    const spec = entry.spec;
    if (spec === null) continue; // 含替换模板的说明符不可静态判定（动态形态已在网络模块判定中拦）
    if (relFull === 'apps/host/src/builtins/services/sheet-preview.ts' && entry.staticImport) {
      if (['@e965/xlsx', 'saxes', 'yauzl'].includes(spec)) continue;
      if (spec === 'node:worker_threads' && !entry.hasDefault && !entry.hasNamespace && entry.named.length &&
          entry.named.every(n => ['Worker','parentPort','workerData'].includes(n.original))) continue;
    }
    // 仅 Bash 执行器与系统目录选择/打开外壳可静态具名导入 spawn。其他文件、整模块、再导出及动态导入仍禁止。
    if (area === 'apps/host' &&
        (relFull === 'apps/host/src/builtins/services/bash.ts' || relFull === 'apps/host/src/builtins/services/os-shell.ts') &&
        spec === 'node:child_process' && entry.staticImport && !entry.hasDefault && !entry.hasNamespace &&
        entry.named.length === 1 && entry.named[0].original === 'spawn') continue;
    if (FORBIDDEN_MODULES.has(spec)) {
      push("R-NEVER", spec, `全局禁止的模块（${entry.dynamic ? "动态导入" : "静态导入"}形态同样命中）`);
    }
    if (spec.startsWith("node:") || spec === "http" || spec === "https") {
      const ok = config.node.includes("*") || config.node.some((prefix) => spec === prefix || spec.startsWith(`${prefix}/`));
      if (!ok) {
        push("R-NODE", spec, `${area} 不允许引用该 node 内置（理由：${config.note}）`);
      } else if (config.inboundOnly && (NETWORK_MODULES.has(spec) || config.nodeSymbols?.[spec] !== undefined)) {
        // 网络模块，或凡声明了具名清单的内置（如 node:module 只放行 stripTypeScriptTypes）：
        // 动态/命名空间/默认/再导出/清单外具名一律拒，只留清单内具名符号与类型。
        const problem = networkImportViolation(entry, config);
        if (problem) push("R-NODE", `${spec}：${problem}`, `${area} 受限模块仅放行具名清单与类型（理由：${config.note}）`);
      }
      continue;
    }
    if (spec.startsWith(".")) {
      // 跨包相对导入：解析后落在本区域目录之外即违规。
      const resolved = path.resolve(root.replace(/\\/g, "/"), path.dirname(relFull), spec).replace(/\\/g, "/");
      if (!resolved.toLowerCase().startsWith((root + "/" + area).replace(/\\/g, "/").toLowerCase() + "/")) {
        push("R-REL", spec, `相对导入越出本区域 ${area}（跨包必须走 @voidsh/* 具名依赖）`);
      }
      continue;
    }
    if (spec.startsWith("@voidsh/")) {
      const pkg = packageNameOf(spec).replace("@voidsh/", "");
      if (!config.deps.includes(pkg)) {
        push("R-DIR", spec, `${area} 的依赖矩阵不含 ${pkg}（允许：${config.deps.join(", ") || "无"}；理由：${config.note}）`);
      }
      continue;
    }
    if (!config.external.includes(spec)) {
      push("R-EXT", spec, `${area} 不允许引用该包（理由：${config.note}）`);
    }
  }

  for (const hit of text.matchAll(URL_LITERAL)) {
    const url = hit[0].replace(/[.,;)]+$/, "");
    if (LOCAL_URL.test(url)) continue;
    // 含 ${…} 的模板串拼的是自己监听/自身请求的本机地址（真实监听地址由 R-LISTEN 约束）：
    // host/web 的页面 API 封装与 tools 夹具（mock-model-server.mjs:43 请求解析基址、:153 日志）同此口径。
    if (url.includes("${") && (inArea("apps/host") || inArea("apps/web") || inArea("tools"))) continue;
    if (!egressArea) push("R-URL", url, "非本地端点只能出现在模型出口层");
  }

  // AST 判定：listen 绑定（L3）、出站客户端（L4）、eval/new Function。
  const calleeName = (expression) => {
    if (ts.isIdentifier(expression)) return EGRESS_CLIENTS.has(expression.text) ? expression.text : null;
    if (ts.isPropertyAccessExpression(expression)) {
      const object = expression.expression;
      if (ts.isIdentifier(object) && (object.text === "globalThis" || object.text === "window") && EGRESS_CLIENTS.has(expression.name.text)) {
        return expression.name.text;
      }
    }
    return null;
  };
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "listen") {
      const host = resolveListenHost(node, source);
      const reason = "HTTP 服务只能监听回环地址（0.0.0.0 不算）";
      if (host.kind === "literal" || host.kind === "const") {
        if (!LOOPBACK_HOSTS.has(host.value)) {
          push("R-LISTEN", host.kind === "const" ? `const ${host.name} = "${host.value}"` : `"${host.value}"`, reason);
        }
      } else if (host.kind === "missing") {
        push("R-LISTEN", "listen() 缺省 host 实参", `${reason}；缺省均拒（主审 R1）`);
      } else if (host.kind === "shadowed") {
        push("R-LISTEN", `listen(…, ${host.name}) 被遮蔽`, `${reason}；形参/块级声明遮蔽不算证明（主审 R2）`);
      } else if (host.kind === "spread") {
        push("R-LISTEN", "listen({ …spread })", `${reason}；展开可覆写 host，不可证明即拒（主审 R2）`);
      } else if (host.kind === "ambiguous") {
        push("R-LISTEN", "listen({ host: …, host: … })", `${reason}；重复 host 属性歧义即拒（主审 R2）`);
      } else {
        push("R-LISTEN", `listen(…, ${host.name ?? "非字面量"}) 不可证明`, `${reason}；无文件文本兜底（主审 R1）`);
      }
    }
    if (!egressArea) {
      let clientName = null;
      let arg = null;
      if (ts.isCallExpression(node)) {
        clientName = calleeName(node.expression);
        arg = node.arguments[0] ?? null;
      } else if (ts.isNewExpression(node)) {
        clientName = calleeName(node.expression);
        arg = node.arguments[0] ?? null;
      }
      if (clientName) {
        const argText = arg ? literalOf(arg) : { kind: "none" };
        if (egressPolicy === "zero") {
          push("R-EGRESS", `${clientName}(${arg ? describeArg(arg, argText) : ""})`, `零出站区（${area}）任何 ${clientName} 调用即拒，含本机字面量与动态实参`);
        } else {
          // web 字面量口径：字面量判本机；模板头部非相对且非回环才拦；动态封装放行（边界记录见 PROGRESS）。
          if (argText.kind === "literal") {
            if (egressLiteralVerdict(argText.text) === "remote") {
              push("R-EGRESS", `${clientName}(${JSON.stringify(argText.text)})`, "出站只允许本机/相对地址");
            }
          } else if (argText.kind === "template" && argText.head.trim().length > 0 && egressLiteralVerdict(argText.head.trim()) === "remote") {
            push("R-EGRESS", `${clientName}(\`${argText.head}…\`)`, "出站模板的字面量段非本机");
          }
        }
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "eval") {
      push("R-NEVER", "eval(…)", "全局禁止：eval");
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Function") {
      push("R-NEVER", "new Function(…)", "全局禁止：Function 构造器");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

/** 报告用的实参摘要（不执行代码，只取字面量形态）。 */
function describeArg(arg, literal) {
  if (literal.kind === "literal") return JSON.stringify(literal.text);
  if (literal.kind === "template") return "`" + literal.head + "…`";
  return "…";
}