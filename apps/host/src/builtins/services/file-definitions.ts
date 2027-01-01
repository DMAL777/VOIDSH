import type { AuthorizationRequest, ToolDescriptor } from "@voidsh/contracts";

export function definitions(mode: "legacy" | "pi" | "pi-discovery" = "legacy") {
  const path = { type: "string", description: "工作区相对路径或本机绝对路径" };
  const text = { type: "string" };
  const line = { type: "integer", minimum: 1 };
  const define = (name: string, capability: ToolDescriptor["capability"], description: string,
    required: Record<string, { type: string }>, optional: Record<string, { type: string }> = {}) => {
    const properties = { path, ...required, ...optional };
    const keys = ["path", ...Object.keys(required)];
    return {
      name, capability, description,
      parameters: { type: "object", properties, required: keys, additionalProperties: false },
      validate(args: Record<string, unknown>) {
        for (const key of keys) {
          if (!Object.hasOwn(args, key) || typeof args[key] !== "string") return key + " 必填且必须是字符串";
        }
        for (const [key, value] of Object.entries(args)) {
          if (!Object.hasOwn(properties, key)) return name + " 不接受参数 " + key;
          const spec = optional[key];
          if (spec?.type === "integer" && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)) return key + " 必须是正安全整数（从 1 开始）";
          if (spec?.type === "boolean" && typeof value !== "boolean") return key + " 必须是布尔值";
        }
        return undefined;
      },
    };
  };
  const definitions = [
    define("file.read", "file.read", "读取文本文件。可用 offset 指定起始行（从 1 开始），limit 指定行数。", {}, { offset: line, limit: line }),
    define("file.list", "file.read", "列出目录下一层的文件和子目录，工作区根目录用 .。", {}),
    define("file.search", "file.read", "在文件或目录中搜索单行文本 query，忽略大小写。单文件可用 locate 只定位行号。", { query: text }, { locate: { type: "boolean" } }),
    define("file.edit", "file.write.overwrite", "把唯一匹配的原文 oldText 替换成 newText，保留原文换行和缩进。空串表示删除。", { oldText: text, newText: text }),
    define("file.write.new", "file.write.new", "用 content 新建文本文件，不覆盖已有文件。", { content: text }),
  ];
  if (mode === "legacy") return definitions;
  const write = define("write", "file.write.overwrite", "将 content 完整写入文本文件。不存在时新建，已存在时备份并覆盖，空字符串会清空文件。", { content: text });
  const builtins = new Map(definitions.map(tool => [tool.name, tool]));
  const discovery = mode === "pi-discovery" ? [builtins.get("file.list")!, builtins.get("file.search")!] : [];
  return [builtins.get("file.read")!, write, builtins.get("file.edit")!, ...discovery];
}

const PREVIEW_FIELD_LIMIT = 400;

function clipPreviewField(text: string): string {
  if (text.length <= PREVIEW_FIELD_LIMIT) return text;
  // P109：过长改首尾各 200 单元；切点落在代理对中间时向内收一位，不拆半。
  let headEnd = PREVIEW_FIELD_LIMIT / 2;
  let tailStart = text.length - PREVIEW_FIELD_LIMIT / 2;
  if (/[\uD800-\uDBFF]/.test(text[headEnd - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[headEnd] ?? "")) headEnd -= 1;
  if (/[\uD800-\uDBFF]/.test(text[tailStart - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[tailStart] ?? "")) tailStart += 1;
  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const omitted = text.length - headEnd - tail.length;
  return `${head}\n已截断，全文共 ${text.length} 个 UTF-16 代码单元，中间省略 ${omitted} 个\n${tail}`;
}

/** P110：每字段只读一次；仅 own 属性且为字符串才算有值，缺失/非字符串/继承值一律 undefined，不当空串。 */
function previewField(args: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(args, key)) return undefined;
  const v = args[key];
  return typeof v === "string" ? v : undefined;
}

/** P110 退修：显式空串 → 内容区留空（语义标注挪到首行标题，避免正文伪装标题）；非空且 trim 为空 →「仅含空白，N 字节」（UTF8）+ 原有界预览。 */
function fieldPreview(value: string | undefined): string {
  if (value === undefined || value === "") return "";
  if (value.trim() === "") return `仅含空白，${Buffer.byteLength(value)} 字节\n${clipPreviewField(value)}`;
  return clipPreviewField(value);
}

/** 最小审批预览：edit 展示原文与替换文本，write.new 展示拟写内容；明确覆盖语义与截断。 */
export function buildAuthorizationPreview(request: AuthorizationRequest, args: Record<string, unknown>, versionLine?: string): string {
  const target = request.normalizedTarget;
  const withVersion = (base: string): string => (versionLine === undefined ? base : `${base}\n批准版本：${versionLine}`);
  switch (request.operation) {
    // P110 退修：空串语义标注放在首行标题（路径之前），内容区保持空。
    case "file.search": return `搜索文件或递归搜索目录 ${target}，关键词：` + fieldPreview(previewField(args, "query"));
    case "file.list": return `列出 ${target} 的下一层文件和目录`;
    case "file.read": return `读取文本文件 ${target}`;
    case "file.edit": {
      const oldText = previewField(args, "oldText");
      const newText = previewField(args, "newText");
      const mark = newText === "" ? "【将删除匹配原文】" : "";
      return withVersion(`编辑预览${mark} ${target}\n将做唯一字面替换（其余内容不变，覆盖前会保留可恢复副本）：\n--- 原文 ---\n${fieldPreview(oldText)}\n--- 替换后 ---\n${fieldPreview(newText)}`);
    }
    case "write": {
      const text = previewField(args, "content");
      return withVersion(`${versionLine ? "完整覆盖" : "新建或完整覆盖"}${text === "" ? "【内容为空】" : ""} ${target}
已有文件将保留副本，原内容将全部替换为：
${fieldPreview(text)}`);
    }
    case "file.write.new": {
      const content = previewField(args, "content");
      const mark = content === "" ? "【创建空文件】" : "";
      return `新建预览${mark} ${target}\n将写入以下内容（文件已存在则拒绝，不会覆盖）：\n${fieldPreview(content)}`;
    }
    default:
      return `授权申请 ${request.operation}（${request.capability}）\n目标：${target}\n（此类操作暂无内容预览）`;
  }
}
