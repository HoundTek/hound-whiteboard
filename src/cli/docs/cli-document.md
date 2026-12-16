# CLI 文档

本文档提供 Hound Whiteboard 命令行前端（`src/cli/`）的概述与使用说明：写操作经当前 owner 执行（daemon RPC 或 GUI owner 的本地 RPC），读操作可经 daemon 查询或直读板文件，全程 Node 环境，不依赖 Worker 与渲染管线。

> [!NOTE]
>
> **当前状态**：daemon 管理（start/restart/release/stop/status/logs/stats/prune，按 name 注册表寻址，引用计数模型）、`create` 离线建板、`.hwb` 打包（export/import）、离线渲染出图（`render`，PNG/JPEG/WebP）、板命令（含 list 过滤分页、show 多对象、inspect --all、find、stats、status）、历史导航（`history preview/back/fork/merge/restore/groups/join/status/diff`）、批量输入（`add --file`、`batch`、stdin）与 dry-run、结构化错误（`--json-errors` 与分层退出码）、shell 补全与 `help --json`、daemon 连接与直读双寻址、GUI owner claim 与本地 owner RPC 端点（GUI 自己落盘，relay 只管跨机）、daemon owner/proxy 两态与 GUI 退出后自动接管、daemon owner 按区块部分驻留（`--resident-chunks`）、`--json` 输出契约、并发安全（RPC 串行队列 + 持板侧原子 id 分配）与端到端测试均已落地。

## 定位

CLI 是白板的**第二前端**：写命令（add/batch/delete/undo/redo/choose/unchoose/modify）经当前 owner 的 WebSocket RPC 执行（daemon owner 走 daemon RPC；GUI owner 走本地 owner RPC，请求携带 CLI source）；无 owner 时写命令需显式 `--autonomous`，以短生命周期 owner 身份直写自己的分片。读命令（info/list/show/inspect/find/stats/ops/choices 与 history tree/graph）既可经 daemon 查询，也可 `--path` 直读板文件（零写盘）。`status` 是独立的本地状态总览，不打开板会话；`render` 离线读取板文件并输出图片。

## daemon 与注册表

每块板由一个 **owner** 独占持有并落盘：GUI 打开板时是 owner；无 GUI 时 daemon 可以成为 owner。daemon 有 **owner / proxy 两态**：无活 owner 时它 claim 板目录、持板落盘并开 WebSocket RPC；GUI 持盘时它不写盘，只把 CLI RPC 转发给 GUI owner；GUI 退出并释放 claim 后，proxy daemon 接管板目录并转为 owner。daemon 有全局唯一的 **name**（字符集 `[A-Za-z0-9._-]`，不含中文），启动时登记到注册表 `~/.hound-whiteboard/daemons/<name>.json`（条目含 name/rootPath/pid/port/source/boardId/mode/refCount/startedAt，以及 restart 所需的 relayUrl/residentChunks/requestedPort/logFile），停止时注销。

### 引用计数

daemon 进程内维护引用计数（创建者引用 1）：

| 动作                                         | 计数                                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------ |
| `daemon start`（新创建） | 初始 1（创建者引用，需 release 释放） |
| `daemon start`（同名同板已存活，幂等）       | +1（重复 start 是"增加持有"而非报错）                                          |
| `hwb daemon release --name <名>`             | -1；归零 → daemon 自动退出                                                     |
| `hwb daemon stop --name <名>`                | 强制归零、无条件关闭                                                           |

- **start 幂等**：重复 `start`（同名同板）是引用 +1 而非报错——误操作（不知情地两次 start）不会被打断，也不会被一次 release 误关；同名不同板报错；同板不同名在 GUI owner 持盘时允许（启动 proxy），在 daemon owner 持盘时拒绝
- 自洽性：CLI hold 持有引用时 release 不会把 daemon 降到 0，daemon 不会中途消失
- refCount 不持久化：daemon 重启/僵尸覆盖后重置为 1；注册表条目镜像当前值供 `status` 展示
- CLI 短命令不计数（用之前确保 daemon 在，用完不持有）

```bash
hwb daemon start --name board1 --path ~/boards/a [--source 身份] [--relay ws://...] [--board-id 房间] [--resident-chunks 32]
hwb daemon status [--name board1]        # 显示 refCount；省略 name 列出全部（含僵尸条目）
hwb daemon start --name board1 --path ~/boards/a   # 同名同板已存活：引用 +1（幂等，不重启）
hwb daemon release --name board1         # 引用 -1，归零自动退出
hwb daemon stop --name board1            # 强制归零关闭
```

- **后台启动**：`daemon start` 以 detached 子进程拉起 daemon 并等待就绪（注册表条目出现 + 端口可连通）后立即返回，终端可继续使用
- **唯一性**：board 目录的写权由 `.owner.json` owner claim 标记（ownerId/pid/source/transport/claimedAt）；name 与存活 daemon 重复拒绝；活 daemon owner 存在时拒绝第二个 daemon；活 GUI owner 存在时启动 proxy daemon（GUI 退出后自动接管为 owner）。僵尸条目（进程已死）可覆盖。启动窗口由板目录 owner 锁 `.owner.lock` 互斥（O_EXCL 抢锁、持有者 pid 判活、死 pid 的 stale 锁自动回收），并发 start 只有一个进程能进入，启动完成后锁即释放
- **板必须已存在**：先用 `create` 离线建板，再 `daemon start`
- **强制关闭**：`daemon stop` 无条件关闭；关闭过程 single-flight，进入关闭状态即拒绝新任务，随后排空已接收任务、落盘（owner 模式）并清理板目录 `.owner.json`（仅 owner 模式）与注册表条目。重复 shutdown 与信号触发等待同一清理承诺。
- **部分驻留**：owner 模式开板只读日志、trash 与区块元数据，对象实例按区块懒加载；`--resident-chunks` 设 FULL 持有预算（默认 32），LRU 按区块驱逐，AOM 成员（含 pickup 的非活动层成员）所在区块固定。`list` 首次扫描 `objects/` 生成类型索引，查询/写/undo/redo 路由前按需 FullLoad。GUI 持盘时的 proxy→owner 接管也走同一模式。
- **中继**：仅 owner 模式连中继（`--relay`）；proxy 模式不连 relay，GUI owner 自己直连 relay。`--board-id` 指定 relay 房间，决定与其他端会合；省略时取板目录路径

### GUI owner 与 daemon 代理

GUI 打开持久化板时经 Rust `start_owner_rpc` claim 板目录并开本地 owner RPC 端点（host/port/token）；GUI 自己落盘，不再探测/spawn/连接 daemon。CLI `--path` 经该端点读写，请求携带 CLI source；owner 端按 source 切换 `HitCommitter`，CLI 的 undo/redo 只作用于自己的操作。CLI `--daemon <name>` 可启动 proxy daemon，由它把 RPC 转发给 GUI owner；proxy 不写 `.owner.json`，daemon 停止后 GUI claim 不受影响。已有活 daemon owner 时 GUI 开板失败，提示先停止对应 daemon。GUI 正常关窗走销毁路径，停止 owner RPC 并释放 claim；宿主进程被强杀时 claim 端口探测会判 stale，下次开板可回收。本机端（CLI/TUI/MCP/GUI）之间不走 relay；relay 只承载跨机协作。

GUI 退出后 proxy daemon 接管板目录，时序如下：

1. GUI 销毁先设 closing 门闸（新 owner RPC 请求立即返回「owner 正在关闭」），排空在途板操作，再 flush 写完日志流与对象文件；
2. flush 完成后才停止 owner RPC 并删除 `.owner.json`；flush 期间 claim 仍可连，daemon 不会提前抢盘；
3. daemon 以 `.owner.json` 为准：claim 消失或持有者已死时重新认领、以部分驻留模式打开 BoardCore，注册表 `mode` 改为 `owner`；有 `--relay` 时此时才连中继；
4. 交接由 CLI 请求触发（代理调用失败时当场尝试一次）或默认每 1s 轮询兜底（`handoverPollMs`）；空窗期不排队，交接失败的请求立即报错，由下一次请求或轮询重试；
5. 交接后 daemon 用自己持久化的 source 分配 id 与落盘，CLI 继续经同一 daemon 端口读写，不需重连。

## 命令寻址

- **写命令**（add/batch/delete/undo/redo/choose/unchoose/modify）：`--daemon <name>` 经 daemon RPC；`--path` 先探测当前 owner，daemon owner 同走 RPC，GUI owner 走本地 owner RPC（带 token 与 CLI source）；无 owner 时必须显式传 `--autonomous` 才以单写端离线方式直写自己的分片
- **读命令**（info/list/show/inspect/find/stats/ops/choices 与 history tree/graph）：`--daemon <name>` 经 daemon 查询，或 `--path <板目录>` 直读板文件（不接 daemon），二选一且互斥
- **status**：只读 board.json、owner claim 与注册表，不打开板会话；`--daemon` 与 `--path` 二选一
- **create / export / import / render / completion / help --json**：离线或纯本地命令；render 用 `--path` 或 `--daemon` 定位板目录后只读板文件
- `--daemon` 与 `--path` 同时给出时报错

## 板路径与数据参数

- **板路径**：`--path` 支持 `~` 家目录展开（如 `--path ~/hound-whiteboard/test-board`）。读命令直读时板目录必须存在（板标志文件 `board.json`）；`daemon start` 时板必须已存在
- **--data**：`add` 的 `--data` 必传（StrokeObject 无默认数据）；传 JSON 字符串（shell 转义麻烦时）或以 `@` 开头传 JSON 文件路径，如 `--data @stroke.json`（PowerShell 中需加引号 `"@stroke.json"`；文件路径支持 `~` 展开），`--data -` 从 stdin 读取。宽松 JSON 解析兼容裸属性名、单引号与裸字符串值（PowerShell 吃掉内嵌双引号后的 `{color: #000}` 这类形态）；布尔/null/数字不受影响。
- **--file**：`add --file` 读取对象数组或 `{objects:[...]}` 批量创建；`batch --file` 读取操作数组或 `{operations:[...]}`；`--file -` 从 stdin 读取。
- **--property**：`add` 与 `modify` 的样式属性（颜色/线宽等，如 `--property '{color: #f00, width: 3}'`）；与 `--data`（几何数据，如 points）分开传入。
- **undo 目标**：`undo [<操作id>]` 可显式指定撤销目标（`history tree` 输出中当前视图仍 active 的操作 id，如 `dev-b57m/op-1`）；省略时各撤各的，只撤销本端最近操作。daemon 身份跨重启稳定（见下文"通用标志"的 `--source`），撤销非本端最近的操作仍需显式传操作 id。

```bash
# 终端 1：建板并启动 daemon
$ hwb create --path ~/hound-whiteboard/test-board --chunk-width 800 --chunk-height 600
$ hwb daemon start --name board1 --path ~/hound-whiteboard/test-board --relay ws://127.0.0.1:8377 --board-id demo-board

# 终端 2：写操作经 daemon，读操作可直读
$ hwb add --daemon board1 --type StrokeObject --data "@stroke.json"
$ hwb list --path ~/hound-whiteboard/test-board
$ hwb info --daemon board1
$ hwb undo --daemon board1
```

## 命令面

```text
hwb <命令> [--daemon <名> | --path <板目录>] [--标志 值]
```

| 命令                                                                                                  | 说明                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `daemon start --name <名> --path <板目录> [--source <身份>] [--relay <中继地址>] [--board-id <房间>] [--port <端口>] [--log-file <日志>] [--foreground] [--resident-chunks <区块数>]` | 后台启动持板 daemon；同名同板已存活时引用 +1（幂等）；`--foreground` 在当前终端运行 |
| `daemon restart --name <名>`                                                                          | 按注册表参数停止并重启（板目录、身份、中继、端口、驻留预算、日志路径）                                                                                                   |
| `daemon release --name <名>`                                                                          | 引用 -1；归零则 daemon 自动退出                                                                                                                                          |
| `daemon stop --name <名>`                                                                             | 强制归零关闭（无条件，清理 `.owner.json` 与注册表条目）                                                                                                                  |
| `daemon status [--name <名>]`                                                                         | 查单个 daemon（name/refCount/板目录/端口/身份/启动时间/日志/存活）；省略 name 列出全部                                                                                  |
| `daemon logs --name <名> [--lines N] [--follow]`                                                      | 打印日志尾部（默认 100 行，0 为全部）；`--follow` 持续跟随新增内容                                                                                                       |
| `daemon stats --name <名>`                                                                            | 经 RPC 查询模式、端口、引用计数、pid 与 owner 驻留缓存统计                                                                                                               |
| `daemon prune`                                                                                        | 清理端口不可连通的僵尸注册表条目，不影响存活 daemon                                                                                                                       |
| `create --path <板目录> [--chunk-width 800] [--chunk-height 600]`                                     | 离线创建空板；板目录已存在时报错                                                                                                                                         |
| `export --path <板目录> --out <文件.hwb>`                                                             | 导出板为 .hwb（zip 平铺，board.json 在根；不含 .owner.json 等运行时标记）                                                                                                |
| `import <文件.hwb> --path <板目录>`                                                                   | 导入 .hwb 建板（校验 zip 内 board.json 与 formatVersion；目标须为空/不存在）                                                                                             |
| `render (--path <板目录> \| --daemon <名>) --rect x,y,w,h --out <图片文件\|-> [--zoom Z]`             | 离线渲染板面为 PNG/JPEG/WebP；输出尺寸 = ceil(w×zoom) × ceil(h×zoom)                                                                                                    |
| `info`                                                                                                | 打印板配置、记录数、historyHash、groupId、当前 JoinCursor/writeParentIds 与对象/trash 计数                                                                              |
| `list [--type <类型>] [--limit N] [--offset N] [--trash]`                                             | 列出活动对象（id、类型）与 trash 条目；按类型过滤、分页或只看 trash                                                                                                      |
| `show <对象id...>`                                                                                    | 打印一个或多个对象的序列化数据；多对象时 `--json` 输出数组                                                                                                               |
| `inspect (<对象id...> \| --all)`                                                                      | 打印对象诊断详情：AOM 成员身份、引用计数、覆盖区块与几何数据快照                                                                                                         |
| `find (--point x,y \| --rect x,y,w,h)`                                                                | 按点或矩形范围查询命中对象（id 与类型）                                                                                                                                  |
| `stats`                                                                                               | 打印对象类型分布、trash、操作来源/类型与历史统计                                                                                                                         |
| `status (--daemon <名> \| --path <板目录>)`                                                           | 汇总 board.json、owner claim 与 daemon 注册表状态，不打开板会话                                                                                                          |
| `add (--type <类型> [--data '<json>' \| "@文件" \| "-"] \| --file <json文件\|->) [--property '<json>'] [--position x,y] [--transform a,b,c,d] [--dry-run]` | 创建并提交对象；`--file` 批量、`--data -` / `--file -` 读 stdin、`--dry-run` 只打印计划（写命令）                                                                                     |
| `batch --file <json文件\|-> [--dry-run]`                                                              | 在同一会话内顺序执行 add/delete/undo/redo/modify 操作列表（写命令）                                                                                                      |
| `delete <对象id...> [--dry-run]`                                                                      | 删除对象（移入 trash，可撤销；写命令）                                                                                                                                   |
| `undo [<操作id>]` / `redo`                                                                            | 撤销 / 重做一步（写命令）                                                                                                                                                |
| `ops [--source 来源] [--type 类型] [--limit N]`                                                       | 打印操作记录明细；人类可读输出为 id/type/source/time/parentIds，`--json` 返回完整记录                                                                                 |
| `history tree`                                                                                        | 以缩进形式打印共享历史 DAG（首行为内置初始版本 `@init`），标记当前 group 的真实 view/write frontier、异组归属、视图外节点与已撤销操作，并输出可重做栈                                    |
| `history graph`                                                                                       | 以类 lazygit 字符图打印共享历史 DAG（最新版本在顶部，首行内置初始版本 `@init`，车道两字符宽、圆角转角，分叉与汇合臂直接画在节点行，合并行较早分支在左直行、较晚分支在右分出；○ 普通版本，◎ 多父合并版本，被 Undo 的白板操作标已撤销；节点标注所属组，组 frontier 头标 `（头）` 并列出组成员；kitty/ghostty 终端自动切换平滑分支字形，`HWB_GRAPH_SYMBOLS=box|branch` 可强制覆盖），并输出可重做栈；`--tui` 进入交互式终端视图（定时实时刷新，键鼠滚动，q 退出） |
| `history preview <版本id>`                                                                            | 进入指定历史版本的只读预览（owner 会话状态；预览期间写命令被拒绝）                                                                                                       |
| `history back`                                                                                        | 退出历史预览，返回当前写入视图                                                                                                                                           |
| `history fork <版本id>`                                                                               | 写入 branch-group 记录，自动创建新协作组（`group:<分支记录id>`）并切换过去；原组 follower 沿 successor 链一起迁移（写命令）                                                               |
| `history fork [<版本id>] --detach`                                                                    | 同样自动创建新组并切换，但 `originGroupId` 为 null，不迁移原组 follower；缺省使用当前唯一写入版本（空板为内置初始版本），多父时先 merge（写命令）                                            |
| `history merge <版本id...>`                                                                           | 显式合并当前写入 frontier 与指定版本（写命令；预览期间需先 back）                                                                                                        |
| `history restore <版本id>`                                                                            | 在当前写入位置追加恢复基线，保留原始操作（写命令）                                                                                                                       |
| `history groups`                                                                                      | 列出全部协作组、真实 head 与当前组                                                                                                                                       |
| `history join <组id>` / `history join <组id> --exact`                                                 | 沿 successor 跟随该线最新组 / 精确落在指定组（owner 会话状态）                                                                                                           |
| `history status`                                                                                      | 查看当前组、head、写入位置与预览状态（只读）                                                                                                                             |
| `history diff <版本id> [<目标版本id>]`                                                                | 比较两个版本的对象差异（+ 新增 / - 删除 / ~ 修改）                                                                                                                       |
| `choose <对象id...> --choice <名>`                                                                    | 把对象选入命名 choice（AOM 命名选择注册表权威；同一对象同时只属一个 choice；写命令）                                                                                     |
| `choices`                                                                                             | 列出全部 choice 及成员状态（驻留标 active；未恢复种子标 active:false）                                                                                                   |
| `unchoose <名> (--apply\|--discard)`                                                                  | 结束一个 choice：--apply 提交修改 / --discard 放弃修改（写命令）                                                                                                         |
| `modify <对象id> <修改标志>`                                                                          | 修改单对象；未选中时自动 choose→modify→commit 超分子会话，闭合折叠为一个聚合节点（写命令）                                                                               |
| `modify --choice <名> <修改标志>`                                                                     | 修改 choice 成员；增量逐对象换算，全量仅单成员 choice 允许（写命令）                                                                                                     |
| `completion <bash\|zsh\|fish>`                                                                        | 输出 shell 补全脚本                                                                                                                                                       |
| `help [<主题>]`                                                                                       | 打印总览或指定主题的详细帮助（用法、参数、标志、环境变量、退出状态与相关命令）                                                                                            |
| `help objects`                                                                                        | 输出对象数据契约（四类对象的 position / data / property 字段与 add 示例）                                                                                                |
| `help --json [<主题>]`                                                                                | 输出结构化命令树、单命令帮助或对象数据契约（供脚本/agent 读取）                                                                                                           |

修改标志：

- `--displacement dx,dy`：位置增量（choice/单对象均可）
- `--transform-delta a,b,c,d`：变换增量，左乘当前变换（choice/单对象均可）
- `--position x,y` / `--transform a,b,c,d` / `--property '<json>'` / `--data '<json>'|"@文件"`：全量（choice 仅单成员允许）

通用标志：

- `--daemon <名>`：目标 daemon（写命令优先；读命令与 `--path` 二选一）
- `--path <板目录>`：读命令直读板文件（零写盘）；写命令链路见下文"会话生命周期"；`create` 与 `daemon start` 指定板位置
- `--source <来源>`：操作作者命名空间；自治写用持久化 CLI 身份，经 GUI owner 写时随请求携带；经 daemon 写时忽略，前缀由 `daemon start --source` 决定。`daemon start` 的身份按注册表 name→source 映射，首启生成并持久化
- `--autonomous`：无 owner 时允许单写端离线直写分片（仅 `--path` 写命令）；省略时写命令要求先启动 daemon 或用 GUI 持板
- `--json`：输出为纯 JSON（见下文输出契约）
- `--json-errors`：错误也输出为 JSON（`{ok:false,error:{code,message}}`），并启用分层退出码
- `--dry-run`：`add`/`batch`/`delete`/`modify` 只校验并打印计划，不写入
- `-h` / `--help`：打印帮助（`hwb help <命令>` 查看单命令详情，见下文"帮助与国际化"）；`--version`：打印版本号（优先于 `--help`）
- `--`：终止标志解析，之后全部 token 按位置参数处理
- `--chunk-width` / `--chunk-height`：仅 `create` 建板时生效

`--type` 取对象注册表中的类型名：`StrokeObject`、`CircleObject`、`EllipseObject`、`PolygonObject`。

## 历史导航

`history` 在共享历史 DAG 上导航版本，版本 id 取自 `history tree` 输出或 `history tree --json` 的 `versions`：

- **preview / back**：preview 用独立只读核心展示目标版本，不写日志、不改变当前组与写入 frontier；预览期间的写命令被拒绝。预览状态保存在 owner 进程内（`--daemon`，或 `--path` 指向持有板的 daemon/GUI owner），随后续读命令可查询预览视图；自治文件会话是短进程，预览状态退出即丢失，因此会直接报错。back 退出预览并恢复当前写入视图。
- **fork**：写入一条 `branch-group` 控制记录，自动创建新协作组（组 id 为 `group:<分支记录id>`）并把当前端切换过去，后续写入从目标版本继续，不会带上目标版本之后的无关操作；这是离开当前组的唯一方式，不存在未分组状态。目标版本可以是内置初始版本 `@init`（从初始状态分支）。默认 `originGroupId` 为当前组，新组成为当前组的直接 successor，原组 follower 会一起迁到新组；`--detach` 时 `originGroupId` 为 null，新组不进入 successor 链，建立不迁移 follower 的独立组。successor 由 `originGroupId` 建立，与 branch 记录的版本 `parentIds` 无关。fork 前会闭合本端在途 mol。
- **merge**：把当前 `writeParentIds` 与指定版本显式合并为一条真实 `merge-version`，不改变当前组；普通并发写入与 Join 不会自动产生 merge 记录。预览中执行 merge 会报错，需先 `history back`。
- **restore**：把目标版本状态作为基线追加到当前写入位置；原始操作保留可查，早于基线的迟到操作可能被遮盖，晚于基线的操作继续生效。
- **groups / join / status**：groups 列出协作组；join 默认沿确定性 successor 跟随到该线最新组，`--exact` 精确落在指定组、不重放既有 successor；status 只读查看当前组、head、写入位置与预览状态。`groups/status` 是只读查询，`join` 与 preview/back 一样需要活 owner 会话。离开当前组并继续写入使用 `history fork --detach`；只读浏览使用 `history preview`。
- **diff**：比较两个版本的对象差异；省略目标版本时使用当前写入 frontier，多父 frontier 需显式指定目标版本。
- **--verbose**：仅影响 `--json` 输出，额外包含 `viewCursor`、`branchId`、`branchRecordId` 等内部字段；默认 JSON 只输出语义字段。

```bash
# 找到版本 id
hwb history tree --daemon board1
hwb history tree --daemon board1 --json | jq '.versions[].id'

# 预览 → 查询 → 返回
hwb history preview cli/op-1 --daemon board1
hwb list --daemon board1
hwb history back --daemon board1

# 从版本 1 新建协作组并写入；再显式合并版本 2
hwb history fork cli/op-1 --daemon board1
hwb add --daemon board1 --type StrokeObject --data @stroke.json
hwb history merge cli/op-2 --daemon board1

# 恢复版本 1 的状态（原始操作仍可查）
hwb history restore cli/op-1 --daemon board1

# 分组、跟随、状态与版本差异
hwb history groups --daemon board1
hwb history status --daemon board1
hwb history diff cli/op-1 cli/op-2 --daemon board1
hwb history join main --exact --daemon board1

# 从当前唯一写入版本新建独立协作组，不迁移原组 follower（也是离开当前组的入口）
hwb history fork --detach --daemon board1
```

分组在 daemon 重启后仍可恢复：group 由日志中的 `branch-group` 记录派生，新会话从 `main` 沿确定性 successor 链重新加入最新组。preview 游标不是持久化数据，只活在 owner 进程内。

## 查询与统计

- `list --type <类型> --limit N --offset N`：类型过滤与分页只作用于活动对象；`--trash` 只显示 trash。
- `show <对象id...>`：多对象时 `--json` 输出序列化数据数组，单对象保持原形状。
- `inspect --all`：检查全部活动对象；与显式 id 二选一。
- `find --point x,y` / `find --rect x,y,w,h`：板面命中检测，返回命中 id 与类型。
- `stats`：对象类型分布、trash、操作来源/类型与历史摘要。
- `status --daemon <名>` / `status --path <板目录>`：只读 `board.json`、`.owner.json` 与注册表，不打开板会话。

```bash
hwb list --daemon board1 --type StrokeObject --limit 20 --offset 0
hwb show cli/1 cli/2 --daemon board1 --json
hwb find --rect 0,0,200,200 --daemon board1
hwb stats --daemon board1
hwb status --path ~/boards/a --json
```

## 批量与 dry-run

- `add --file <json文件|->` 读取对象数组或 `{objects:[...]}`，批量创建并输出 id 列表；`-` 从 stdin 读取。
- `add --data -` 从 stdin 读取单个对象数据；`add --file -` 与 `batch --file -` 同样支持 stdin。
- `batch --file <json文件|->` 读取操作数组或 `{operations:[...]}`，在同一会话内顺序执行 `add/delete/undo/redo/modify`，遇错立即停止并报告下标。
- `--dry-run` 对 `add`/`batch`/`delete`/`modify` 只校验并打印计划，不写入；`add`/`batch` 的非法对象数据在写入前拒绝。

```json
[
  { "op": "add", "type": "CircleObject", "data": { "radius": 20 }, "position": { "x": 0, "y": 0 } },
  { "op": "modify", "objectId": "cli/1", "displacement": { "x": 5, "y": 5 } },
  { "op": "delete", "ids": ["cli/2"] }
]
```

```bash
hwb add --daemon board1 --file objects.json --dry-run
hwb batch --daemon board1 --file ops.json
echo '[{"op":"add","type":"CircleObject","data":{"radius":10}}]' | hwb batch --daemon board1 --file -
```

modify 的目标若属于某个 choice，batch 会拒绝并提示先 `unchoose`；批量操作不是事务，执行到中途会保留已完成的写入。

## daemon 运维

- `daemon start --log-file <文件>`：detached 进程的 stdout/stderr 写入日志；省略时写 `~/.hound-whiteboard/logs/<名>.log`，可用 `HWB_DAEMON_LOG_DIR` 覆盖目录。
- `daemon logs --name <名> [--lines N] [--follow]`：打印日志尾部（默认 100 行，0 为全部），`--follow` 持续输出新增内容。
- `daemon stats --name <名>`：查询模式、端口、引用计数、pid 与 owner 驻留缓存统计。
- `daemon restart --name <名>`：读取注册表中的板目录、身份、中继、端口、驻留预算与日志路径，停止后按原参数重启。
- `daemon prune`：清理端口不可连通的僵尸注册表条目。
- `daemon start --foreground`：在当前终端前台运行，便于本地调试；同名 daemon 已存活时返回冲突。

## 结构化错误与退出码

`--json-errors` 让错误也输出到 stderr 的 JSON：

```json
{ "ok": false, "error": { "code": "not_found", "message": "对象不存在：cli/999" } }
```

退出码：1 未分类错误；2 用法错误；3 未找到（对象/choice/版本/daemon/板）；4 冲突（板已存在/被占用、daemon 已在运行等）；5 RPC/连接/超时。未分类的旧错误仍以 1 结束。

## 帮助与国际化

帮助分两层：**总览**（`hwb help` / `hwb --help` / `hwb -h`）按分组列出全部命令；**单命令帮助**（`hwb help <主题>` / `hwb <命令> --help` / `hwb <命令> -h` / `hwb --help <命令>`）给出该主题的用法行、说明、位置参数、命令标志、全局标志、环境变量、退出状态、示例与相关命令。daemon 与 history 子命令视为帮助主题：`hwb help daemon` / `hwb help history` 列出子命令，`hwb help daemon start`、`hwb help history preview` 或 `hwb history preview --help` 展示子命令细节；`hwb help help` / `hwb help --help` 展示 help 自身；`hwb help objects` 输出对象数据契约。

全局标志（`-h` / `--help`、`--version`、`--json-errors`、`--`）可出现在命令之前或之后：`hwb --help add` 与 `hwb help add` 等价，`hwb --json list --path ...` 会正常执行 `list`。`--version` 优先于 `--help`。帮助主题形状不合法（如 `hwb help add extra`、`hwb help daemon nope`）按用法错误退出 2，错误消息回显完整主题。

`hwb help --json [<主题>]` 输出同一份命令树的结构化 JSON。顶层含 `schemaVersion`、`synopsis`、`groups`、`referenceTopics`、`commonFlags`、`modifyFlags`、`globalFlags`、`environment`、`exitStatus`；单命令条目含 `schemaVersion` / `name` / `group` / `summary` / `usage` / `description` / `positionals` / `flags` / `globalFlags` / `environment` / `exitStatus` / `examples` / `seeAlso`；命令组条目另含 `subcommands`。`help --json objects` 返回 `schemaVersion` / `commonFields` / `types` / `seeAlso`。`hwb completion <bash|zsh|fish>` 从 spec 生成 shell 补全脚本，覆盖顶层命令、daemon/history 子命令与常用标志。

CLI 全部用户可见文本（帮助、错误消息、状态输出）走消息字典，语言跟随系统环境：`HWB_LANG` > `LC_ALL` > `LC_MESSAGES` > `LANG`，`zh` 前缀用中文，其余（含未设置）用英文；`HWB_LANG=zh_CN` / `HWB_LANG=en_US` 可显式覆盖。字典在 `src/cli/locales/`（`zh-CN.js` 为权威 key 集，缺 key 回退中文）；命令帮助的结构化 spec 在 `src/cli/help.js`（总览与单命令帮助均由其生成，单一事实来源）。

## 对象数据契约

`hwb help objects` / `hwb help --json objects` 输出四类对象（`StrokeObject` / `CircleObject` / `EllipseObject` / `PolygonObject`）的稳定数据契约。`add` 接受 `type` / `position` / `transform` / `data` / `property`；`transform-delta` 只能经 `modify --transform-delta` 修改。

- 通用字段：`position`（世界坐标位置）、`transform`（`a,b,c,d`，默认单位矩阵）、`property`（渲染属性）、`data`（类型专属持久化数据）
- `StrokeObject`：`position` 为世界锚点，`data.points` 为相对锚点的点列；属性默认 `color #000000`、`width 1`、`lineJoin round`、`lineCap round`
- `CircleObject`：`position` 为圆心，`data.radius` 为半径；属性默认 `fillColor null`、`strokeColor #000000`、`strokeWidth 3`
- `EllipseObject`：`position` 为椭圆中心，`data.radiusX` / `data.radiusY` 为双轴半径；属性默认同 `CircleObject`
- `PolygonObject`：`position` 为世界锚点，`data.points` 为按顺序闭合的顶点列；属性默认 `fillColor #000000`、`strokeColor null`、`strokeWidth 0`

契约 spec 在 `src/cli/object-schema.js`，`property` 默认值直接从 kernel 的 `DEFAULT_*_PROPERTY` 读取，并有测试防止两边漂移。`BoardApi.addObject` 在分配 id 前按同一套 kernel 规则校验（`src/kernel/objects/object-validation.js`），非法数据与未注册类型不会创建对象；CLI 的 `add` / `add --file` / `batch` 与 `--dry-run` 复用该校验器并输出本地化错误。`add` 接受初始 `transform`（单命令 `--transform` 与 `--file` 条目），但不接受 `transformDelta`，增量变换请用 `modify --transform-delta`。

## .hwb 板包格式

`.hwb` 是板的单文件交换格式（zip 容器，后缀为 .hwb）：

- **内容**：zip 平铺板目录布局——`board.json` 在 zip 根，`meta/`、`objects/`、`trash/`、`hit/`、`chunks/` 与 `.cli-choices.json`（choice 种子）等板内容原样打包；`.owner.json`、锁文件与旧 `.daemon.json` 是运行时标记，不导出
- **导出**：`hwb export --path <板目录> --out foo.hwb`，离线读操作（不接 daemon），对 daemon 正在持有的板同样安全（写操作响应前均已落盘）
- **导入**：`hwb import foo.hwb --path <板目录>`，校验 zip 内 `board.json` 存在且 `formatVersion` 与当前版本一致，目标目录须为空或不存在；导入后即是一块可被 `daemon start` 持有的新板
- **格式版本**：随 `board.json` 的 `formatVersion` 字段（当前 1），跨版本导入报错

## 渲染出图

`hwb render` 离线把已提交静态图渲染为图片，不接 daemon RPC：

- `--rect x,y,w,h` 必选，世界坐标；`--zoom Z` 默认 1；输出尺寸为 `ceil(w×Z) × ceil(h×Z)`，单边上限 8192。
- `--out` 必选；`-` 表示图片二进制写 stdout，且不能与 `--json` 同用。
- `--background` 默认 `#ffffff`，`transparent` 仅 PNG/WebP；`--format png|jpeg|webp` 省略时按 `--out` 扩展名推断；`--quality 1–100` 用于 JPEG/WebP。
- 只渲染板上已提交的静态图，不包含 GUI 当前 AOM 选中对象或未提交状态；需要 WYSIWYG 时后续走 GUI owner 渲染 RPC。
- 复用 `ViewportRenderer`，Node 侧用 `@napi-rs/canvas` 提供画布与 `OffscreenCanvas`/`Path2D` 替身；`@napi-rs/canvas` 已作为运行时依赖。

```bash
hwb render --path ~/boards/a --rect 0,0,1000,800 --out board.png
hwb render --daemon board1 --rect 0,0,1000,800 --zoom 2 --out board.png
hwb render --path ~/boards/a --rect 0,0,1000,800 --out board.jpg --format jpeg --quality 90
hwb render --path ~/boards/a --rect 0,0,1000,800 --out - > board.png
```

`--json` 输出 `{out, format, width, height, worldRect, zoom}`；`--out -` 时 stdout 只有图片字节，不输出元数据。

## 输出契约

所有命令支持 `--json` 标志，输出分两种模式：

- **默认（人类可读）**：`create` 输出 `板已创建：<路径>`；`export`/`import` 输出 `已导出/已导入：<路径>`；`render` 输出 `已渲染：<文件>（宽×高，格式）`，`--out -` 时只输出图片字节；`daemon start/restart/stop/status/logs/stats/prune` 输出状态、日志或统计文本；`info` 输出板配置/记录数与 historyHash/本地 cursor/对象计数行；`list` 输出对象与 trash 行列表；`show` 输出 `id 类型` 标题加数据；`inspect` 每个对象一行状态摘要加详情 JSON；`find` 每行 `id 类型`；`stats` 输出对象/操作统计；`status` 输出板/owner/daemon 行；`ops` 每条记录一行；`history tree` 输出缩进历史 DAG；`history graph` 输出类 lazygit 字符图（最新版本在顶部）；`history` 子命令输出对应的 `history xxx ok（...）` 或差异行；`batch` 每个操作一行结果；`undo`/`redo`/`delete`/`choose`/`unchoose`/`modify` 输出 `xxx ok（...）` 文本；`add` 输出单行对象 id（批量时每行一个）。
- **`--json`（纯 JSON）**：所有命令 stdout 只输出一个可整体 `JSON.parse` 的结构——`info`/`list`/`show`/`inspect`/`ops`/`choices` 输出查询面原始结构（`list` 过滤后仍为 `{objects, trash}`，`show` 多对象输出数组），`find` 输出 `{"ids": [...]}`，`stats` 输出统计对象，`status` 输出 `{board, owner, daemon}`，`history tree`/`history graph` 输出共享历史 DAG 原始结构，`history preview` 输出 `{"versionId", "stateHash", "layerHash", "previewing": true}`，`history back` 输出 `{"previewing": false}`，`history fork` 输出 `{groupId, targetVersionId}`、`--verbose` 时加 `branchId`，`history merge/restore` 输出对应结果，`history groups` 输出 `[{groupId, originGroupId, headIds, current}]`、`--verbose` 时加 `branchRecordId`，`history join` 输出 `{groupId}`、`--verbose` 时加 `viewCursor`，`history status` 输出 `{"groupId", "previewing", "previewVersionId", "headIds", "writeParentIds"}`、`--verbose` 时加 `viewCursor`，`history diff` 输出 `{from, to, added, removed, changed}`，`daemon status/logs/stats/prune` 输出对应结构，`export`/`import` 输出 `{"out"|"root", ...}`，`render` 输出 `{out, format, width, height, worldRect, zoom}`（`--out -` 除外），`add` 单对象输出 `{"id": ...}`、批量输出 `{"ids": [...]}`，`add/delete/modify/batch` 的 `--dry-run` 输出 `{dryRun: true, ...}`，`batch` 输出 `{"results": [...]}`，`undo`/`redo` 输出 `{"undone" 或 "redone" 布尔, "targetNodeId"}`，`delete` 输出 `{"deleted": [...]}`，`modify` 输出 `{"objectId" 或 "choice", "committed" 或 "pending"}`，`unchoose` 输出 `{"choice", "action", "dropped"}`，`help --json` 输出命令树。

错误一律经 stderr 打印并以退出码 1 结束，不混入 stdout。

> [!NOTE]
>
> 带 `--json` 的输出一定是 JSON；不带 `--json` 的输出一定是人类可读文本（`add` 的单行 id 视为文本）。脚本化使用请显式传 `--json`。

## choice 与查改语义

choice 是命名选择（类比 GUI 里多套互不相干的选择）。**AOM 的命名选择注册表是权威状态**：在册成员必然在板上且处于活动状态。同一对象同时只属一个 choice（choose 新 choice 时自动从旧 choice 摘出）。choice 名不可为空、不可含 `/`、不可以 `~` 开头（`~` 是匿名选择的保留名）；不同端的同名 choice 互不相同（内核以 `"{source}/{choice}"` 形态区分）。

choose/unchoose 的日志记录均携带 choice 名，活动事件仅 choose 携带（unchoose/commit 按来源与对象注销）：全量重建（INIT / 哈希校验兜底）后远程端仍能看到对端的 choice 名。命名迁移（已活动对象改挂别的 choice）只经活动事件传播，不产生新记录。

板目录的 `.cli-choices.json`（临时文件 rename 原子写）是**重启种子**而非运行时真相：daemon 重启后注册表随进程丢失，`choices` 以 `active:false` 标注未恢复的 choice，首次 `modify --choice` 触发自愈重选（携带 choice 名）重建注册表。

modify 的两条路径（写命令均经 daemon，语义统一为驻留）：

- **choice 路径**：增量标志逐成员换算（读各自当前值计算新值），修改驻留 AOM 活动对象（GUI 可实时看到选中与变化），`unchoose --apply` 一次性提交（修改与取消选择分子同属一个超分子，闭合折叠为一个聚合节点）。
- **单对象路径**：对象未选中时自动执行 choose→modify→commit 超分子会话（成员记录即时物化挂 supraId，endSupra 折叠为一个聚合节点）；对象已属某 choice 时按该 choice 语义修改（成员归属先查注册表，未驻留回退文件种子）。

choice 全量修改（--position/--transform/--property/--data）仅单成员 choice 允许；多成员 choice 请用增量标志。

## 会话生命周期

- **写命令**：`--daemon` 按 name 查注册表 → 连 owner daemon → 经 RPC 执行（owner 侧同步完成 + 响应前落盘）→ 断开；`--path` 先探测当前 owner：daemon owner 同走 RPC，GUI owner 经 token 连接本地 owner RPC（请求携带 CLI source）；无 owner 时必须显式 `--autonomous`，才进入短生命周期 owner 流程：拿 `.owner.lock` → 复查 daemon/claim → 自己加载（对象直读 + 各流归并）→ 执行 → 落自己分片（`hit/<cli-*>/` + `meta/<cli-*>.json` + 影响的对象文件）→ flush → 释放锁。自治身份取 `~/.hound-whiteboard/cli-identity.json`（首启生成 `cli-*` 持久化）
- **读命令直读**：CLI 进程内开 BoardApi 会话加载板（`writeMeta:false` 保持零写盘）→ 查询 → flush（指纹种子保证零写盘）→ 关闭。这个形态使每次直读都走一遍恢复路径——撤销、trash、id 续号在跨进程场景下的正确性被持续检验

## 关键设计点

- **并发安全**：持板侧 id 分配原子化（`addObject` 的计数上报在异步让出前完成），daemon 的 RPC 经串行队列逐个执行（invoke + 落盘不交错），关闭前排空 in-flight——多 CLI 并发不撞号、不丢操作
- **读命令零写盘**：直读会话挂接时以盘上对象、trash 条目、区块元数据与板元数据为调和种子（种子形状即 `loadAll` 的输出形状，trash 条目 id 在 `entry.data.id`），板元数据按排序指纹比对，值不变不落盘
- **直读语义**：`--path` 读命令直接读取盘上已落盘快照，不先与 owner 对 digest；写命令在 owner 响应前已 flush，顺序的写后直读立即可见。GUI owner 本地尚未 flush 的内存改动可能有短暂延迟，需要实时 owner 视图时用 `--daemon` 或通过 owner RPC 查询
- **板上配置优先**：`boardConfig.width/height` 是**区块边长**（决定盘上区块划分），重开时以 `board.json` 为准
- 白板没有尺寸概念：世界无限，`width/height` 只描述存储与载入的粒度，默认 1024，创建后不可更改
- **协作身份贯穿**：`--source` 在 daemon 启动时注入（省略时按注册表 name→source 映射分配独立 `daemon-*` 身份，不继承 GUI 身份——双写端不同 source，撞号结构性排除）；操作记录 source、Core 侧 id 子命名空间与对象 id 池同前缀；id 池计数经 `reportObjectIdCounter` 随板元数据持久化，跨进程续号

## 设计约束

- 无交互与渲染能力：CLI 面向文档操作，不表达视口、选择与 overlay 状态
- 写路径由 owner 独占（布局 v2）：owner 写日志流与对象文件（AOM 活动性仲裁）；GUI owner 写全部来源流，CLI daemon owner 写其负责的流。非 owner 不直接写目录，读命令直读已落盘状态，与 owner 无竞态
- daemon 是 CLI 的 owner/代理：写命令经 owner RPC（快路径）；无 owner 时需显式 `--autonomous`，CLI 以短生命周期 owner 身份持 `.owner.lock` 直写自己分片（慢路径，零依赖）；GUI owner 经本地 owner RPC 直连
- `--chunk-width` / `--chunk-height` 只在建板时生效；改区块边长会让盘上区块归属全部错位，因此创建后不可更改

## 相关文档

- [store-document.md](../../kernel/store/docs/store-document.md)
- [history-navigation-document.md](../../kernel/hit/docs/history-navigation-document.md)
- [viewport-renderer-document.md](../../renderers/canvas/docs/viewport-renderer-document.md)
- [file-structure.md](../../docs/file-structure.md)
- [board-api-rpc-document.md](../../host/bridges/docs/board-api-rpc-document.md)
- [src/io/README.md](../../io/README.md)
