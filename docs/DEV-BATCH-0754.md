# DEV-BATCH-0754 实施说明（task-7）

单槽一次实现，仅类型自检，未验收、未实跑集成测试。产品改动仅限 task-7 writeScopes。

## G01 大文件显式分页（apps/host/src/file-tools.ts）

- `file.read` 带 offset/limit 且文件 > maxReadBytes：不再拒绝，走单次有界流式读取分支。
- 整文件逐块 SHA256（块 ≤ maxReadBytes），与全文摘要同口径：P116 护栏复用（同 run 同路径已有摘要且不同 → 版本冲突拒绝；相同 → 跳过记录；无 → 按 READ_DIGEST_LIMIT 额度记录，满则拒绝）。
- 严格 UTF-8（TextDecoder fatal+stream，跨块多字节安全）、NUL 全段拒、换行逐字保留（\r\n / \r 跨块判定）、逐块取消检查、读完长度复核（提前 EOF → 版本冲突）。
- 累计输出预算：同 run 同路径全部分页输出字节 ≤ 4×maxReadBytes（PAGE_BUDGET_MULTIPLE），超限固定文案拒绝；随终态清理成对删除（discardApprovalVersions），迟到累加按代次守卫跳过（F10 口径）。
- 不扩大全文/写入上限：无分页且超 maxReadBytes 仍按原文案拒绝；页头格式与有界路径一致（`第 X-Y 行 / 共 N 行，…`），offset 越界报超出文件范围。

## 夹具（tests/dev-batch/fixtures.ts，离线纯数据，不实跑）

- 合成写入：BOM/CRLF/孤立 \r/空串/纯空白内容的期望字节与读回文本。
- 中断恢复：journal 终态 × 持久化 stopReason → 期望改判表（含 toolUse/未知值保持原始终态、running → failed+ENGINE_UNAVAILABLE）。
- 路径隔离：越界/根外绝对路径/空串的期望拒绝码。
- 系统级隔离与真实写入未授权：夹具不触盘、不启动 runtime；真实写入验收由主审在授权环境进行。

## task-3 准入限制（未实施，仅判据）

- 准入：VSH_MODEL_KEY 经环境变量注入（不入库、不用旧凭据）；e2e 用例无密钥时 skip；宕机注入点（授权后、写入前）与 Windows 隔离负例清单先行评审。
- 判据：真实模型多文件改写会话断点恢复后工具序列与终态一致；授权后宕机无部分写入（P121/P129 口径）；隔离负例全部拒绝且无落盘痕迹。
- 本批未运行任何未授权服务或探针。

## task-8（08:09 统一返工）实施说明

- **G01 分页加固**：单页正文 ≤ maxReadBytes（maxPageBytes=min(剩余额度, maxReadBytes)）；提交前原子累计预算（检查与累加之间无 await，超额拒绝不返内容）；跨块超长行 pending 超单页上限即固定拒绝；扫描总量封顶 8×maxReadBytes。
- **可运行回归** tests/dev-batch/dev-batch.test.ts：合成写入边界（纯数据）+ 落盘字节/摘要绑定、路径隔离（越界/穿越）、G01 全文拒绝/分页/超长行/并发累计预算（同 run 6 并发 ≤4 页成功、累计 ≤262144）、中断恢复映射（合成 sessions.json/runs.json 直构 VshRuntime，断言 length/error/aborted/toolUse/stop 改判）。全部离线临时目录，无真实故障注入、不触密钥。
- 验证：`npx tsc --noEmit -p .` exit 0。未运行测试（按派单仅类型自检）；主审既有测试与验收口径未改。

## task-9（08:17 整批返工）实施说明

- **G01 流式重做**：页外行流式丢弃（不累积 pending——第一行 70000 字节也能量读第二行）；页内行受单页正文上限（≤min(剩余额度, maxReadBytes)），超限固定拒绝；整文件仍逐块 SHA256/UTF-8 fatal/NUL 校验与扫描封顶（8×maxReadBytes）；EOF 无换行残行仅在页内补计一行。
- **夹具修正**：blank 字节 5≠6（"   \n\t"=5）；BOM 期望改为「去 BOM 原文」直比，字节断言保留。新增：页外超长行流式丢弃用例。
- 验证：`npx tsc --noEmit -p .` exit 0。未跑测试（按派单仅类型自检）；主审测试/门禁未改。

## task-10（08:23 统一返工）实施说明

- **页外无换行尾行计数**：incompleteTail 改为跨 phase 记录，EOF 一律补计一行——first+LF+70000 个 a（无末尾换行）offset=1 limit=1 现报「共 2 行，下一页 offset=2」。
- **BOM 读取语义**：全文读取保留 BOM，测试改直接 assert.equal(r.content, content)，落盘检查保留。
- 验证：`npx tsc --noEmit -p .` exit 0。未跑测试（按派单仅类型自检）；主审测试/门禁未改、未触密钥。

## task-11｜file.search 大文件按需定位模式（locate）

- **显式单文件定位**：`file.search` 新可选参数 `locate=true`（仅单文件生效；目录模式维持原样）——单文件、UTF-8 fatal、NUL 拒绝、逐块取消、扫描上限 `PAGE_SCAN_MULTIPLE×maxReadBytes`、单行超限拒绝、行/命中数 200 截断提示；只回匹配行号、前 5 处 `file.read offset=N limit=1` 分页参数、超长命中行「无法整行分页读取」提示，**不回显行内容**。
- **不放宽默认限额**：`locate` 缺省（false/缺参）时目录递归与单文件默认路径逐字不变；默认限额仍拦截的超长单行文件在默认模式下照旧拒绝（dev-batch 测试断言）。
- **换版保护**：扫描后身份复核（lstat+sameIdentity）→ 不一致报版本冲突；整文件摘要经 `recordReadDigestHash`（同代次/配额口径）绑定——后续分页读取按 P116 护栏发现外部换版（Dispatcher 全链测试：locate→分页→外部改写→`VSH_E_FS_VERSION_CONFLICT`）。
- 描述符同步 locate 参数说明；capability 仍 file.read，无新权限、无递归扩大扫描、不新增执行器。
- 测试：tests/dev-batch/dev-batch.test.ts 新增两组（68KB 级大文件 Dispatcher 全链冲突回归；中文空格文件名、双文件、长行后分页、超长行命中提示、默认限额不放宽）。
- 验证：`npx tsc --noEmit -p .` exit 0。未跑测试、未验收。

## task-12｜locate 跳过分类、摘要不可覆盖与预算计账（08:31 复验修复）

- **跳过分类不豁免**：locate 仅豁免「超大」一项——隐藏（.hide.ts）、备份扩展（.bak）、构建目录（dist/）、node_modules 与备份目录拦截沿用默认策略（scanSearch single 分支同口径 `pathSkipKind`/`withinDir` 逐段判定），命中即固定文案拒绝，不静默返回行号。
- **已有摘要不可覆盖**：locate 绑定摘要前按 P116 同口径核对——同 run 同路径已有基线且与本次扫描不一致 → `VSH_E_FS_VERSION_CONFLICT` 拒绝并保留原摘要；相同 → 跳过记录；无 → 按额度记录。修复「先读 v1 再外部改 v2 后 locate 覆盖旧基线」的复现。
- **累计预算计账**：locate 输出字节计入同 run+path 累计预算（进入扫描前先核 `used >= budget` 拒绝；成功返回后按代次守卫累加，与大页分页同口径）。
- **dev-batch :255 断言修正**：默认超限单文件搜索的原契约是 `ok:true` 且明示「目标文件未扫描（默认跳过：超大文件）」，改为断言 ok 与文案，不再误断言 false。
- 新增回归测试「定位模式跳过分类与摘要不可覆盖」：四类跳过分类 locate 全拒绝；读基线 v1 → 外部改 v2 → locate 报 CONFLICT。
- **普通标记复述指引**（packages/engine-pi/src/index.ts baseSystemPrompt）：标记复述任务补充「不调用任何工具，也不改写或补充原回答」，修正首轮真实模型的标记复述误调工具。
- 验证：`npx tsc --noEmit -p .` exit 0。未跑测试、未验收。

## task-13｜定位/分页预算原子提交与最后取消

- **提交阶段同步复核**（不只扫描前检查）：分页 ok-stream 与 locate 均在结果组装后、最后 await（身份复核 lstat）之后，同步复核取消、运行代次、当前已用+本次实际 UTF8 长度≤预算、已有摘要与额度，再无 await 一起提交摘要和预算——拒绝无副作用（预算/额度检查先于摘要提交），跨代不提交不污染，首读也计费。
- **顺序修正**：原 locate/分页先提交摘要后查预算，预算拒绝会留下摘要副作用；现改为预算先核、摘要与预算相邻同步提交。
- 分页与定位共用同一 pageBudgets/代次/额度口径；过滤与正常分页行为不变。
- 回归（tests/dev-batch 新用例，4096 限额）：串行 10 页恰好 4 页入预算后触顶拒绝；并发 10 路提交后累计仍恰 4 页；新 run 首读不误拒；调用前取消 → VSH_E_ENGINE_CANCELLED；run 终态清理后同 runId 迟到 locate 返回结果但不提交（不复活表），新 run 读取不受污染。
- 验证：`npx tsc --noEmit -p .` exit 0。未跑测试、未验收。

## task-14｜只读运行代次与真实交错回归

- **代次身份修复**（apps/host/src/file-tools.ts execute 入口，第一个 await 前）：快照运行即建立唯一代次对象（含只读首轮）——修复「未初始化 epoch 与清理后 epoch 同为 undefined 无法区分」导致终态清理后迟到提交复活摘要/预算表的独立反例。清理后同 ID 新操作重建干净新代表；对象身份即代次，不留永久墓碑。
- **夹具修正**（dev-batch 预算用例）：301 行×62B≈18662B（>4096 走流式、<8×4096=32768 扫描封顶不被先拒）；单页 limit=300 钳制 ≤4096B；串行重复读同一有效页断言恰 4 满页、其后钳小、不误拒不冲突；并发同 run 断言恰 4 成功 6 预算拒绝；新增 1024×4 口径（maxReadBytes=1024、6200B 夹具、992B 页并发恰 4 成功）；首读目标调整为标记行 offset=301。
- **真实注入交错回归**（不以无关联 RunRegistry 或预取消替代）：包装 node:fs/promises 默认对象 lstat + syncBuiltinESMExports，finally 恢复；全新 run 首次 locate 执行期间（含最后身份复核 lstat 返回处）触发同实例 discardApprovalVersions → 提交按代次跳过，摘要/预算表不复活（私有表断言）；同 ID 新操作 → 入口新代次 → 首读成功重建干净表，无旧代残留冲突。仅合成目录。
- 验证：`npx tsc --noEmit -p .` exit 0。未跑测试、未验收。

## task-15｜跨等待代次快照、预算诊断与两处夹具

- **入口代次快照**：execute 在第一个 await 前把创建后的代次保存到局部常量 `runEpoch`——read（epochAtRead）、check（epochAtCheck）、locate、写预占（reserveDigestSlot 新增 entryEpoch 形参）全部分支沿用同一份入口快照，不在各分支重新捕获；reserveDigestSlot 终态清理后不重建表、不触碰新代次（迟到预占按已清理处理，绑定/释放的代次守卫不变）。
- **分页三类超限区分**（整页拒绝不截断）：单行过长（单行 > maxReadBytes）→「单行过长（N 字节，超过单页上限 M 字节），整页拒绝不截断」；整页超限（页窗合计 > maxReadBytes）→「本页请求总输出超过单页上限（M 字节），整页拒绝不截断」；剩余预算不足 → 原预算文案（提交阶段复核）。单页上限不再按剩余预算钳制。
- **夹具修正**：4096 限额重复 offset=1 limit=60（3720B/页）串并行均恰 4 过 6 拒，不断言超额也成功；1024 用 limit=16（976B/页）恰 4 过 6 拒；注入改用 `(await import('node:fs/promises')).default` 可变对象 + syncBuiltinESMExports（命名空间不可变，补丁不生效），finally 恢复。
- **定位预算用例**：hit+LF×200、maxReadBytes=1024——串行 10 次累计输出 ≤4096 且至少 1 次预算拒绝；同 run 并发 10 次累计 ≤4096；独立 run 并发全部成功（预算互不影响）。
- 验证：`npx tsc --noEmit -p .` exit 0。未跑测试、未验收。
