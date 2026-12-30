# M0-G-COMPAT｜G1 C0 离线识别记录（Swift，2026-12-30，task-13，R1 严格版）

> 仅离线自有合成数据；未执行插件模块、未联网、未装包。解析器为测试辅助（tests/compat-c0.test.ts 内 `parseManifest`/`parseFile`，可注入内存对象），**非产品加载器**；真实插件缺失记未测（分母为空）。

## 1. 固定夹具清单（写前锁定哈希，漂移即测试失败）

根：`tests/fixtures/compat/`（解析先限定根再读）。参考环境固定 `dsh 0.2.2-rc.5`。

| ID | 类别 | 文件 SHA-256 | 预期 |
|---|---|---|---|
| c0-tool-ok | 工具·正常 | 2c5ada7c592ac052…6546299 | 识别 |
| c0-service-ok | 服务·正常（入口=lazy.js） | 608361112dda96f4…2e2bbc8 | 识别 |
| c0-ui-zh-ok | 中文 UI 插槽·正常 | 8f2b03c9cb818fd9…3bfab | 识别 |
| c0-cross-ok | 跨端齐·正常 | 1a09a369bccf79cd…4ce69 | 识别 |
| c0-cross-missing | 跨端缺 mobile | b8c738fc2a676402…c456e67 | 报缺项 MISSING_ENDS |
| c0-bad-missing-entry | 缺入口 | 2be357f9d5821940…0db4fadf | MISSING_ENTRY |
| c0-bad-unknown-op | 未知操作 | 580e0074117d1148…51913926 | UNKNOWN_OP |
| c0-bad-js-tag | !!js | f79acda127cb3e2e…572570e1 | JS_TAG |
| c0-bad-abs-path | 绝对路径 | 73cc3f82bc8dfbdca…bdcfc5 | ABS_PATH |
| c0-bad-traversal | .. 越界 | 4cad44090254ecde…d30c3dba | OUT_OF_ROOT |
| c0-bad-dynamic | 动态目标 $dynamic | c69a34ab1a53126a…eef08155 | DYNAMIC |
| c0-bad-install-script | 安装脚本 | a41431a567b9b58e…4151cc | INSTALL_SCRIPT |
| c0-bad-version | 版本不满足（refEnv.dsh 9.9.9） | 60dfb9501e8d7436…d64911b | VERSION |
| c0-bad-missing-service | 服务缺必需配置 | e0a0e36f555c0c26…eeffbd | MISSING_SERVICE |
| entries/lazy.js | 惰性入口（求值即抛错留标记） | c1bc408978a71db7…2bf17341 | 不被执行 |

（表内 SHA-256 为前 16 位缩写；完整 64 位以 tests/compat-c0.test.ts HASHES 为准。）

## 2. 结果（变更前后）

- 测试命令：`node --experimental-strip-types --test tests/compat-c0.test.ts`
- 结果：**6 用例全过**（哈希固定/正常例识别/中文保真/跨端缺项/拒绝路径逐规则/惰性入口未执行）；fail 0。
- 拒绝路径为真实解析（逐夹具读文件跑规则断言结果码），非按样本 ID 答题。
- 中文保真：label「示例插件·中文保真」与 config「标题」逐字核对。
- 惰性入口：c0-service-ok 入口指向 lazy.js，解析后 LAZY-MARKER 不存在、lazy.js 哈希不变——解析不依赖入口执行。

## 3. 遥测四类（真实固定合成输入 + 解析分类断言；未观测不填否）

| 类 | 夹具（固定输入） | 解析分类断言 | 产物 | 加载 | 采集 | 外发 |
|---|---|---|---|---|---|---|
| 可选遥测·缺失 | c0-tel-optional-missing（optionalDeclared:true，字段缺） | ok:true + telemetry=optional-missing-restricted | 未测 | 未测 | 未测 | 未测 |
| 强制导入 | c0-tel-forced-import（imports:[node:fs]） | ok:false code=FORCED_IMPORT | 未测 | 未测 | 未测 | 未测 |
| 回调包装 | c0-tel-callback（callbackUnproven:true） | ok:false code=CALLBACK_UNPROVEN（不转换） | 未测 | 未测 | 未测 | 未测 |
| 依赖真实回执 | c0-tel-no-receipt（depsRequireReceipt:true，无回执） | ok:false code=RECEIPT_REQUIRED | 未测 | 未测 | 未测 | 未测 |

真实插件分母为空：**未测**。G2（C1 可证伪预期）未做（主审令先停 G1）。

## 4. 哈希基线（R3 当前表；历史见 PROGRESS P-042-R1/R2 与备份目录）

- **当前基线（R3，25 件，以测试 HASHES 为准）**：c0-tool-ok fc42e57e…、c0-service-ok 1125d44a…、c0-ui-zh-ok efb25412…、c0-cross-ok 314c99d0…、c0-cross-missing 3439a040…、c0-bad-missing-entry 92e2a06a…、c0-bad-unknown-op 32176104…、c0-bad-js-tag f79acda1…、c0-bad-abs-path 5f6166f1…、c0-bad-traversal 32097b20…、c0-bad-dynamic 88d576ce…、c0-bad-install-script 79ab9601…、c0-bad-version eb8ea1d0…、c0-bad-missing-service 0bc13457…、c0-tel-optional-missing 2cf05336…、c0-tel-forced-import 46929676…、c0-tel-callback 0071960c…、c0-tel-no-receipt cac473c8…、c0-bad-missing-config 06ce6a69…、c0-bad-cross-null 3ee3b133…、entries/lazy.js deaadda2…、entries/tool.js 778cbe37…、entries/ui-zh.js 778cbe37…（同内容）、entries/cross.js cbbaf2d4…、entries/service.js f853409a…。完整 64 位见 tests/compat-c0.test.ts HASHES。
- **历史（不作为当前证据）**：R1 基线（18 件）存于 PROGRESS P-042-R1/R2 条目；`.tmp/g1-backup-p2n4/` 仅 PROGRESS+清单、`.tmp/g1-r1-backup/` 仅 3 份 orig——R0 夹具未完整备份、不可恢复（如实记录，不伪补）。R2 基线备份 `.tmp/g1-r2-73618c64/`（26 件读回 OK）；R3 备份 `.tmp/g1-r3-66dcf73b/`（28 件读回 OK）。
- R3 变更：跨端夹具 type:'cross'（TYPES 含 cross，type cross 或声明 ends 即检查 ends）；service 正例与缺配置加 requiredService:'base'，缺服务用 'absent'+config.timeout=5，参考服务表独立（MISSING_SERVICE 先于缺配置）；新增 entries/cross.js、entries/service.js；shaFile/parseFile/中文读共用 safeRead（realpath+lstat 校验后读，IO/JSON 错误转结果）；拒绝 patch:{}、deps:[]、telemetry.imports 非数组、telemetry 未知键；树枚举 readdirSync recursive 与 HASHES 键集相等（25 件）。

## 5. 证据边界

合成夹具不代表真实插件生态；识别通过≠激活/兼容。备份：`.tmp/g1-backup-p2n4/`（PROGRESS 写前 66198510816ece7fd80c08df48ccc9aec9cffcd8b2d049fe0d36c0d8305a9811，64 位清单）。
## 5. G2｜C1 生命周期离线对照（tests/compat-c1.test.ts，task-14，R3，2026-12-30）

- 方法：createRequire 从 apps/host 解析 Cordis 4.3.0；合成上下文用主审实测 API；A/B 用 VshRuntime+127.0.0.1 mock；全部等待限时。pi-agent-core 1.12.0 在位。
- R3 修正（仅证据错误，沿 R2 设计）：①G2-2 门闩改 effect 体 entered++→await gate→events.push，先启动 c.fiber.dispose() 不 await，限时确认 entered=3 且 events 空，finally 放闸限时等 dispose 再查 events=[c0,c1,c2]；②残留改先 provide 专属服务 residue-probe+登记清理再抛错，输出 serviceStillThere/cleaned3 实测（不改产品）；③A 删 assert.ok(true)，根 effect 清理=0/子=1，输出兜底前 ev，断言缺口或完全撤销两种一致状态之一；④B 不手动 decide，有待决时直接 runtime.dispose()，从订阅断言 authorization_decided 恰一条=denied、requestId 对应、seq<run_finished、待决清/hooks=0/订阅表空；⑤null 仅证明空值——改正常配置可用例，配置校验异常对记未测（合成基线无校验 API，不以空值冒充）。
- 6/6 过（test-exit:0）。DisposableList.clear 仅记录不定性缺陷。缺隔离参考 DSH 仅影响外部对照。未测：配置校验异常对。
- 验证：pnpm exec tsc -p tsconfig.json → tsc-exit:0 本文件 0 错误。未执行真实插件、未联网、未装包、未改产品。
