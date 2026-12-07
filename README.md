# DMA 双缓冲的功耗波形注记与导出交付

便携示波表用 DMA 双缓冲读取教学实验负载的大幅度电流变化：显示屏只画抽取桶，
操作者在独立扫描帧上标注异常脉冲（触摸点可能落在多个候选桶，候选原始范围全部
保存），另一端导出全分辨样点。本仓库在既有**模拟板卡**（`bench/board.mjs`，
本机 TCP 换行 JSON）之上，用 Node.js 22 内置库实现了完整的本地缓冲与显示交付
模拟：新触发、屏注、延长实时显示、导出计划/同意/回执、缺段台账与同一笔标记的
三源领取答案，全部可重复办理。

```text
npm test                 # 13 个测试（含真实拉起板卡进程的集成测试）
npm run replay           # 回放 data/shift.json 班次脚本，打印 mark-41 答案并核验 15 项不变量
npm run replay:whole     # 整块移交策略：独占 → 新触发被拒/缺段 → 释放 → 重复办理
npm run serve -- 7561    # HTTP API + 显示屏面板（web/），自动拉起动态端口板卡
npm run board -- 7560    # 单独启动原始模拟板卡
```

零外部依赖，仅使用 Node 内置模块；`package.json` 声明 engines `node >=22.14.0`。

## 数据与角色

- `data/board.json` / `data/initial.bin`：板卡布局（128B RAM = 两个 64B DMA 半区，
  64B NOR Flash）、寄存器初值（`half=0 generation=2 remaining=32 frame=19 trigger=30`）
  与开机镜像。RAM 开头就是教学负载脉冲：`[2,4,7,11,29,54,77,33,…]`，峰值 77 在样点 6。
- `data/contract.json`：本实验的**办理约束**——双半区几何与描述符表
  `[[start,generation,remaining],[64,2,64]]`、帧 19 的四个抽取桶
  `[0,7][8,15][16,23][24,31]`、量程 `range=2`、导出窗口上限 70B、
  `export.acceptSubset` 与 `continuous.acceptGap` 两项站立同意。
- `data/shift.json`：**独立现场观测与申请**——7 条设备事件（DMA/屏扫描/触摸/导出，
  带独立现场时间 `at`）与 3 条申请：`mark`（t=18，绑定帧 19、触摸序列 41、像素 2、
  `includeRaw`）、`live`（t=20，`allowsGap`）、`take`（t=37，`mark=41 radius=10`）。
  该文件不会被板卡自动回放，由 `lib/scenario.mjs` 按 `at` 排序驱动引擎办理。

## 模块结构

| 文件 | 职责 |
| --- | --- |
| `bench/board.mjs` | 既有模拟板：TCP JSON-line、寄存器、RAM/Flash、页编程、擦除、停电/上电（未改动） |
| `lib/board-client.mjs` | 板卡 TCP 客户端 + `spawnBoard()` 拉起独立板卡进程 |
| `lib/descriptors.mjs` | 旧描述符 `[start,remaining]` 与新描述符（世代 + 实际完成区间）的解析/归一化 |
| `lib/samples.mjs` | 教学负载合成波形（确定性种子）、抽取桶统计、区间合并、sha256 |
| `lib/screen.mjs` | 冻结的屏上帧：桶保留原始索引区间、量程、相对触发位置；触摸边界多候选命中 |
| `lib/ledger.mjs` | 只增 JSONL 账本：注记与回执一经交付不可变，可重放恢复（重启不覆盖来源） |
| `lib/buffer-pool.mjs` | 双缓冲内存池与租约：`range` 子范围钉 / `half` 整块排他；无可用内存时 `NoFreeBuffer` |
| `lib/scope-engine.mjs` | 编排核心：真实读板、帧构建、触摸/注记、实时会话、导出计划→缺段说明→同意→执行→回执、`resolveMark` 三源 join、`triggerCycle` 重复触发 |
| `lib/scenario.mjs` | 加载契约/班次、时间线排序办理、`verifyScenario` 15 项不变量核验 |
| `bench/replay.mjs` | 命令行回放与报告（`--json` / `--strategy whole` / `--out`） |
| `bench/server.mjs` | HTTP JSON API + 托管 `web/` 面板；`POST /api/demo/shift` 可在服务内回放脚本 |
| `web/` | 零依赖 SVG 示波表面板：抽取波形/桶统计/触发标记、可点击触摸网格、RAM 原始条、注记与领取答案、导出计划与同意、缺口台账 |
| `test/` | 原板卡测试 + `scope.test.mjs`（纯单元 + 真实板卡集成）+ `api.test.mjs` + `replay-cli.test.mjs` |

## mark-41 的具体答案（脚本核验通过）

按时间线办理后，`resolveMark(41)` 依据三类**真实证据**回答：

1. **屏扫描版本**：触摸报告自带 `frame=19`、`pixel=2`。t=12 屏来件为
   `actual=19, requested=20`（翻页命令已接收但旧帧仍在扫描），帧 20 到 t=26 才
   `actual=20`。因此标记绑定帧 19，绝不改绑帧 20。帧 19 的窗口是半区 0 已完成的
   32 样点 `[0,32)`，四个桶即契约给出的区间；量程保留 `range=2`，触发寄存器
   `trigger=30` → 相对位置 `30/32 = 0.9375`。
2. **触摸候选**：像素网格宽 8、4 个桶列，像素 `2` 正好是桶 0/1 的列边界，闭区间
   命中同时返回候选 `[0,7]` 与 `[8,15]`——恰好覆盖 RAM 中峰值 77 的异常脉冲。
   候选并集 `[0,15]`（16 个原样点）被原样复制进只增账本（sha256），与
   `data/initial.bin` 前 16 字节逐字节一致；t=34 导出设备观测 `receivedBytes=16`
   与该原始副本回执 `receipt-1` 关联。
3. **真正读到的描述符**：标记办理时对板卡做 `reg-read`（原始回复含 id/boot/tick，
   全部入证据链）。t=8 DMA 来件把半区 0 写为 `generation=2 remaining=0`，
   归一化新描述符的实际完成区间为 `completed=[0,64)`。
4. **导出回执**：`take(mark=41, radius=10)` 以映射锚点 8 展开半径窗口
   `[0,19)`（19 字节）。默认 **subrange** 策略只钉该子范围：从真实板卡 RAM 读出
   并出具 `receipt-2`（sha256），与注记钉选副本逐字节重查通过；半区内未锁定的
   已填充区间 `[19,64)`（45 字节高分辨上下文）登记为导出侧缺失，凭
   `contract.export.acceptSubset` 在“缺段说明”后记录同意。子范围锁在复制出货后
   释放，轮换不被阻断——t=41 的新触发在板卡上取得半区 0 并回写
   `generation=3 remaining=64`；随后 3 个完整周期（gen 4–6）重复
   触发→标注→导出→重查全部通过，且 RAM 被新波形覆盖后 mark-41 仍可对照原标记
   重查（账本副本不变）。

**whole 策略**（`npm run replay:whole` 与测试覆盖）：计划给出整块 `RAM[0,64)`
64B 出货与实时侧下一帧缺口 `[0,64)` 的具体说明；没有 `acceptGap` 同意时执行返回
`412 consent-required`；凭站立同意执行后回执独占半区、租约持有，此时
`triggerCycle()` 抛出 `no-free-buffer` 并登记阻断缺口；`releaseExport()` 后新触发
立即在真实板卡上成功，再跑 2 个重复周期全部重查通过。这正是“两方均同意说明缺段后
再继续”与“接下来的触发实际取得可用内存、可重复办理”的闭合。

## HTTP API（`npm run serve`，默认 7561）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查 |
| `GET /api/state` | 板卡寄存器/RAM、双缓冲池、全部帧摘要、注记、回执、缺口、会话、遥测 |
| `POST /api/trigger` | 新触发：分配空闲半区→生成波形→**真实 write RAM**→回读比对→武装描述符→构建新帧 |
| `POST /api/live` | 观察者延长实时显示会话（可带 `allowsGap`），后续帧会投递到会话 |
| `POST /api/touch` | 上报触摸像素，返回绑定帧版本的候选桶 |
| `POST /api/mark` | 由 `{frame,pixel}` 或 `{touchSequence}` 建立不可变屏注（含候选范围与原始副本） |
| `GET /api/marks` · `GET /api/marks/:seq/claim` | 注记列表 / 同一笔标记的三源领取答案与重查 |
| `POST /api/export/plan` | 生成 subrange/whole 两套缺段说明（具体区间、代价、所需同意） |
| `POST /api/export/agree` | 记录一方同意（带同意的缺段范围与来源） |
| `POST /api/export/take` | 计划+同意+执行一体；`consents:{acceptSubset,acceptGap}`；缺同意返回 412 |
| `POST /api/export/release` | 释放整块导出租约，闭合开放缺口 |
| `GET /api/exports` | 回执摘要 |
| `POST /api/demo/shift` | 在运行中的服务上回放 `data/shift.json`（默认 subrange + 3 周期） |
| `GET /`、`/app.js`、`/styles.css` | 零依赖 SVG 面板 |

错误约定：`404 unknown-mark/frame/...`、`409 lease-conflict/no-free-buffer`、
`412 consent-required`（响应带完整 disclosure）、`502 board-error`。

## 程序化使用

```js
import { spawnBoard, ScopeEngine, loadFixture, runShiftScenario, verifyScenario } from './lib/index.mjs'
import { readFile } from 'node:fs/promises'

const board = await spawnBoard({ dataDir: 'data' }) // 也可连已有板：BoardClient.connect(port)
const { contract, shift } = await loadFixture('data')
const engine = new ScopeEngine({ board: board.client, contract })
await engine.init()
const result = await runShiftScenario(engine, shift)            // 按 at 办理 mark/live/take
const report = verifyScenario({ engine, result, initialBytes: await readFile('data/initial.bin') })
console.log(report.ok, await engine.resolveMark(41))           // 具体范围 + 证据 + 回执 + 重查
await board.stop()
```

服务端账本默认持久化到 `runtime/scope-ledger/ledger.jsonl`（`runtime/` 已在
`.gitignore`）；引擎重启后 `Ledger.open` + `engine.loadHistory` 恢复注记与回执，
而板卡本身按原契约从原始镜像重新启动——注记来源只认账本中的不可变副本与历史证据。

## 测试与核验

`npm test` 运行 13 个测试：原板卡协议/掉电测试 2 个；描述符方言、帧/触摸候选、
波形生成、JSONL 持久化 4 个纯单元；真实板卡上的 subrange 全脚本 15 项核验、
whole 同意闸门/阻断/释放、子范围不阻断复用 3 个集成；HTTP 全链路与 412 2 个；
replay CLI 两种策略子进程 2 个。`npm run replay` 的退出码即核验结论（全过为 0）。
