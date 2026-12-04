---
name: hound-whiteboard-cli
description: Hound Whiteboard CLI 操作手册。需要通过命令行建板、写入/查询对象、修改与撤销、历史导航、导出或渲染板面，或需要用 CLI 做无浏览器冒烟验证时加载。
---

# Hound Whiteboard CLI 操作

CLI 是白板的第二前端：读命令可直读板文件，写命令经当前 owner（GUI / daemon）执行；无 owner 时用 `--path --autonomous` 以短生命周期 owner 直写分片。

## 入口与输出

在仓库根目录执行：

```bash
yarn --silent cli <命令> [--daemon <名> | --path <板目录>] [--json]
```

- 仓库里没有 `hwb` 可执行文件。文档中的 `hwb ...` 一律替换成 `yarn --silent cli ...`，或直接 `node src/cli/index.js ...`。
- 不要用 `yarn cli` 解析 JSON：yarn 会把 `yarn run ...` / `$ node ...` / `Done` 写进 stdout。`--silent` 才有干净输出。
- 机器调用统一用 `--json` + `--json-errors`。成功时 stdout 是一个可整体 `JSON.parse` 的结构；错误走 stderr，不要解析人类可读文案。
- 退出码：`0` 成功；`1` 未分类错误；`2` 用法错误；`3` 未找到；`4` 状态冲突；`5` RPC/连接/超时。
- 先查帮助，不要凭记忆写标志：
  - `yarn --silent cli help --json`：命令树、全局标志、环境变量、退出状态。
  - `yarn --silent cli help --json <命令>`：该命令的 flags、positionals、examples。
  - `yarn --silent cli help --json objects`：四类对象的数据契约。
- `--data -` / `--file -` 从 stdin 读取。复杂 JSON 用 heredoc，避免 shell 引号问题。

## 板与寻址

一块板是一个含 `board.json` 的目录。当前 owner 有三种情况：

- **GUI 持有**：GUI 是 owner；`--path` 写命令走本地 owner RPC，请求携带 CLI source。
- **daemon 持有**：daemon 是 owner；`--daemon` 或 `--path` 写命令都走 daemon RPC。
- **无 owner**：`--path` 写命令必须显式 `--autonomous`；CLI 持 `.owner.lock` 直写自己的分片，命令结束后释放。

| 场景 | 读 | 写 |
| --- | --- | --- |
| 无人持有 | `--path` | `--path --autonomous`（一次性）；重复写先启动 daemon |
| daemon 持有 | `--daemon` 或 `--path` | `--daemon`（推荐）或 `--path`（路由到 daemon） |
| GUI 持有 | `--path` | `--path`（走 GUI owner RPC，可带 `--source`） |
| 需要 preview/follow 视图 | 用 daemon 或 GUI 持有板 | 同左；自治会话退出即丢视图状态 |

- `--daemon` 与 `--path` 互斥；`--autonomous` 只用于 `--path` 写命令，不能与 `--daemon` 同用。
- 无 owner 且未传 `--autonomous` 时，写命令以 exit 2 拒绝。按提示启动 daemon 或补 flag，不要盲重试。
- `status --path <板目录>` 可先看 board、owner、daemon 注册表状态；`daemon status` 看 daemon 运行态。
- 不要直接编辑板目录里的文件；所有读写走 CLI。

建板与启动 daemon：

```bash
yarn --silent cli create --path "$BOARD" --json
yarn --silent cli daemon start --name "$NAME" --path "$BOARD" --source ai --json
```

- `create` 是离线命令，父目录会自动创建；`daemon start` 要求板已存在。
- `--chunk-width` / `--chunk-height` 是落盘区块边长，不是画布尺寸；默认 1024，创建后不可改，世界本身无限大。
- 同名同板重复 `start` 是引用 +1；`release` 减 1，归零退出；`stop` 强制关闭。

## 标准工作流

新板 + 连续写入：

```bash
yarn --silent cli create --path "$BOARD" --json
yarn --silent cli daemon start --name "$NAME" --path "$BOARD" --source ai --json
yarn --silent cli add --daemon "$NAME" --type CircleObject --data '{radius: 20}' --json
# ... 其余写命令
yarn --silent cli daemon stop --name "$NAME"
```

- 写命令统一带 `--daemon "$NAME" --json`；读命令可带 `--daemon "$NAME"` 或 `--path "$BOARD"`。
- 任务结束停掉自己启动的 daemon；不要停用户或其他 agent 的 daemon，除非确认。
- 一次性写、无人持有：`--path "$BOARD" --autonomous`。锁被占用时 exit 4，稍后重试或改用 daemon。
- 已有板：先 `status --path` + `list --path --json` 看清状态，再决定读/写路径。

安全循环：

1. 查看：`list`、`show`、`find`、`status`。
2. 规划：`--dry-run`（`add` / `batch` / `delete` / `modify`）。
3. 写入。
4. 验证：`show <id>` 确认数据，`find --point` / `--rect` 确认世界位置，`render` 做视觉确认。
5. 出错：`undo`，或 `export` 备份后重做。
6. 收尾：`daemon stop`，确认没有遗留 daemon 或临时板。

## 无浏览器冒烟验证

用于改动 CLI / board / daemon / history 后，用真实 CLI 验证目标场景。它是临时验证，不是测试代码；不新增 CLI e2e 文件，也不打开浏览器页面。

CLI 冒烟覆盖 BoardCore / BoardApi / daemon / history / 持久化；不覆盖 GUI 手势、viewport / overlay、Tauri 壳层和真实浏览器多端。后者由单测 / 集成测试、`render` 或人工 / CI 负责。

### 隔离与清理

```bash
ROOT="$(mktemp -d)"
export HWB_DAEMON_DIR="$ROOT/daemons"
export HWB_DAEMON_LOG_DIR="$ROOT/logs"
export HWB_CLI_IDENTITY_FILE="$ROOT/cli-identity.json"
BOARD="$ROOT/board"
NAME="smoke-$$"
trap 'yarn --silent cli daemon stop --name "$NAME" >/dev/null 2>&1; rm -rf "$ROOT"' EXIT
```

- 永远用临时板，不碰用户的板。
- 唯一 daemon 名；结束 `daemon stop`，确认没有 `.owner.lock` 残留。
- JSON 一律 `yarn --silent cli ... --json`；错误用 `--json-errors`。
- daemon 场景用 `daemon start --source smoke`；自治场景先 `daemon stop`（或换一块无 owner 的板），再 `--path --autonomous --source smoke-cli`。有 daemon 时 `--path` 会路由到 daemon，`--source` 不生效。

### 场景与断言

`create → daemon start → 造数据 → 执行被测操作 → 断言 → 清理`

断言要验证实际效果，不只看 exit 0：

- `show` 的 data / position / transform；
- `find --point` / `--rect` 的命中 id；
- `ops` / `history tree` 的记录与版本；
- `render` 的尺寸与图像；
- `daemon restart` 后对象仍在；
- `--path --autonomous` 的 id 前缀与锁释放。

### 按改动选场景

| 改动 | 最小冒烟 |
| --- | --- |
| CLI 参数 / 帮助 | `help --json <命令>` + 成功 / 失败各一次 |
| add / 对象契约 | 四类对象各 add，`show` + `find`；必要时 `render` |
| modify / choice / undo | choose → modify → unchoose；undo / redo |
| history | history tree → history preview → current；fork / fork --detach / merge / restore |
| daemon / owner | status → start → write → stop；`--path --autonomous` |
| 持久化 / 导出 | add → daemon restart → list；export / import |
| render | PNG / JPEG / WebP，检查尺寸 |

报告写清场景、命令、观察结果、是否清理；失败给复现命令。不提交临时板、日志、截图或脚本。

## 对象数据契约

权威来源：

```bash
yarn --silent cli help --json objects
```

快速参考：

| 类型 | `position` | `data` | `property` 常用项 |
| --- | --- | --- | --- |
| `StrokeObject` | 世界锚点；points 相对锚点 | `points`：非空 `{x,y}` 点列 | `color #000000`、`width 1`、`lineJoin round/bevel`、`lineCap round/butt` |
| `CircleObject` | 圆心 | `radius` > 0 | `fillColor null`、`strokeColor #000000`、`strokeWidth 3` |
| `EllipseObject` | 椭圆中心 | `radiusX` / `radiusY` > 0 | 同 `CircleObject` |
| `PolygonObject` | 世界锚点；points 为局部坐标 | `points`：非空点列（通常 ≥3），按顺序闭合 | `fillColor #000000`、`strokeColor null`、`strokeWidth 0` |

- `add` 接受 `type` / `position` / `transform` / `data` / `property`。初始变换用 `--transform a,b,c,d`（`--file` 条目或 `batch` 的 add 操作里用 `transform: {a,b,c,d}`），默认单位矩阵。`transform-delta` 不接受，增量变换用 `modify --transform-delta`。
- `add` 会校验：`data` / `property` 必须是对象；`position` 必须是有限 `{x,y}`；`transform` 必须是有限 `{a,b,c,d}`；半径 / 轴半径必须大于 0；Stroke / Polygon 的 points 必须非空，且每个点是有限 `{x,y}`。
- `property` 是样式，`data` 是几何。颜色用 CSS 字符串；`fillColor: null` 表示不填充，`strokeColor: null` 表示不描边。
- 只有这四类对象，没有文本 / 图片对象。需要文字时说明能力边界，或用笔画近似。
- `--data` / `--property` 接受 JSON 字符串、`@文件` 或 `-`（stdin）；复杂 JSON 用 heredoc。

单个对象：

```bash
yarn --silent cli add --daemon "$NAME" --type CircleObject \
  --position 100,100 \
  --data '{radius: 20}' \
  --property '{fillColor: "#ff0000", strokeColor: "#000000"}' \
  --json

yarn --silent cli add --daemon "$NAME" --type StrokeObject \
  --position 400,100 \
  --data '{points: [{x:0,y:0},{x:20,y:10},{x:40,y:0}]}' \
  --property '{color: "#0000ff", width: 4}' \
  --json

# 初始变换：2×2 矩阵 a,b,c,d
yarn --silent cli add --daemon "$NAME" --type EllipseObject \
  --position 200,100 \
  --transform 1,0.5,0,1 \
  --data '{radiusX: 30, radiusY: 15}' \
  --json
```

批量写入：

```bash
yarn --silent cli batch --daemon "$NAME" --file - --json <<'JSON'
[
  {"op":"add","type":"CircleObject","data":{"radius":20},"position":{"x":100,"y":100}},
  {"op":"add","type":"StrokeObject","data":{"points":[{"x":0,"y":0},{"x":50,"y":50}]},"position":{"x":200,"y":100}}
]
JSON
```

- `add --file -` 支持对象数组或 `{objects:[...]}`；`batch --file -` 支持操作数组或 `{operations:[...]}`。
- `add --file` 批量创建，输出 `{ids:[...]}`；单对象 `add` 输出 `{id}`。
- `batch` 的语法与校验错误会在写入前拒绝；运行期错误仍可能留下已完成的操作，不是事务。
- 对象 id 形如 `<source>/<n>`，source 由 owner 决定。只从命令输出读 id，不要假设 `cli/1`。

## 查询、修改与历史

查询：

- `list [--type <类型>] [--limit N] [--offset N] [--trash]`
- `show <对象id...>`、`inspect --all`
- `find --point x,y` / `find --rect x,y,w,h`
- `stats`、`info`、`ops`、`history tree`、`history graph`、`choices`
- `--json` 形状：`list` 为 `{objects,trash}`；`find` 为 `{ids}`；`show` 单对象为对象、多对象为数组；`add` 为 `{id}` / `{ids}`；`batch` 为 `{results}`。

修改：

- 单对象：`modify <id> --displacement dx,dy` 或 `--transform-delta a,b,c,d`；全量用 `--position` / `--transform` / `--property` / `--data`。
- 多对象整体：`choose <ids...> --choice <name>` → `modify --choice <name> --displacement ...` → `unchoose <name> --apply`（或 `--discard`）。
- 多成员 choice 只允许增量标志；全量标志只允许单成员 choice。
- `undo [<op-id>]` / `redo`：默认只撤本端 source 最近的操作；撤其他 source 要显式传 `history tree --json` 里的操作 id。daemon 写的 source 是 daemon 身份；自治写是 `cli-*`。
- `delete <ids...>` 移入 trash，可撤销。

历史：

- `history tree --json` 的 `versions[]` 给出可用版本 id；`history graph` 以字符图展示分支与合并。
- `history preview <version>` 进入只读预览，写命令被拒；`history back` 退出。预览状态在 owner 进程内，自治文件会话退出即丢。
- `history fork <version>` 新建协作组并加入（原组 follower 一起迁移）；`history fork [version] --detach` 建独立组；`history merge <versions...>` 显式合并；`history restore <version>` 追加恢复基线。以上都是写操作，无 owner 时需 `--autonomous` 或 daemon。
- `history tree` / `history graph` / `history groups` / `history status` / `history diff <from> [to]` 只读；`history join [--exact]` 需要活 owner。离开当前组继续写入用 `history fork --detach`；只读浏览用 `history preview`。
- `--verbose` 仅影响 `--json`：额外输出 `viewCursor`、`branchId`、`branchRecordId` 等内部字段。
- 预览中不能 merge，先 `history back`；多父 merge 要显式指定目标版本。

## daemon、导出与渲染

daemon：

- `daemon start|status|logs|stats|restart|release|stop|prune`
- `start` 需要板已存在；`release` 只减引用，可能不会退出；`stop` 强制关闭。
- `--resident-chunks` 是驻留缓存预算，不是板尺寸；一般不用传。
- 日志默认在 `~/.hound-whiteboard/logs/<名>.log`；用 `daemon logs --name <名>` 查看。

导出 / 导入：

- `export --path "$BOARD" --out backup.hwb`
- `import backup.hwb --path "$NEW"`
- 导入目标必须为空或不存在；格式版本不匹配会拒绝。删除 / restore / import 前先 export 备份，或确认板可丢弃。

渲染：

- `render (--path "$BOARD" | --daemon "$NAME") --rect x,y,w,h --out board.png [--zoom 2]`
- 只渲染已提交静态图，不包含 GUI 当前选择或未提交状态；`--out -` 输出二进制，不能与 `--json` 同用。
- 用 `render` 做视觉验证，检查位置、颜色、线宽是否符合预期。

## 常见坑

| 症状 | 原因 | 正确做法 |
| --- | --- | --- |
| `hwb: command not found` | 仓库没有 bin | 用 `yarn --silent cli` 或 `node src/cli/index.js` |
| `JSON.parse` 失败 / 输出带 `yarn run` | `yarn cli` 的 banner | 加 `--silent` |
| 写命令 exit 2，提示没有活 owner | `--path` 写但无 owner、无 `--autonomous` | 加 `--autonomous` 或先启动 daemon |
| `--autonomous` 报错 | 与 `--daemon` 同用 | 只用其中一个 |
| `对象不存在：cli/1` | 硬编码 id 前缀 | 从 `add --json` / `list` / `find` 读 id |
| `--source` 没生效 | 经 daemon 写时忽略 | 在 `daemon start --source` 指定；自治写 / GUI 才用 per-command `--source` |
| 对象创建了但看不见 | data 缺字段或半径/点列非法 | 按 `help objects` 提供数据；`add` 会校验 |
| transform 没应用 / transform-delta 被拒 | `add` 只接受初始 `--transform`；增量标志不属于 add | 初始变换用 `--transform a,b,c,d`；增量用 `modify --transform-delta` |
| preview / follow 失败 | 没有活 owner | 用 daemon 或 GUI 持有板；自治会话不保留视图 |
| 多成员 choice 全量修改被拒 | 全量只允许单成员 | 用 `--displacement` / `--transform-delta` |
| daemon start 失败 | 板不存在或被占用 | 先 create；检查 `status` / `daemon status` |
| 以为 width/height 是画布尺寸 | 它是区块边长 | 世界无限；用 render rect 选视野 |
| batch 中途失败留下部分结果 | 不是事务 | 先 `--dry-run`，小批次，检查 `{results}` |
| 画不了文字 / 图片 | 只有四类对象 | 说明能力边界，或用笔画近似 |

## 安全边界

- 对用户已有的板做 `delete`、`history restore`、`import`、`unchoose --discard` 前先确认；不确定就 `export` 备份或换新板。
- 不要停不是自己启动的 daemon；先 `daemon status` / `logs` 看清。
- 不要把实验对象写进用户正在编辑的板；优先临时板或让用户确认。
- 不要在板目录里手改文件；CLI 的零写盘读与 owner 写是并发安全的前提。

## 查证路径

- 命令 / 标志：`yarn --silent cli help --json <topic>`
- 对象契约：`yarn --silent cli help --json objects`
- 语义与架构：`src/cli/docs/cli-document.md`
- 对象默认值：`src/kernel/objects/docs/graph-classes-document.md`、`src/kernel/objects/docs/stroke-classes-document.md`
- 真实调用示例：`src/cli/tests/`
- `help --json` 顶层有 `schemaVersion`；行为与 skill 冲突时，以 CLI 当前输出为准，并回写本 skill。
