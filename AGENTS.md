# Hound Whiteboard

Tauri 2 桌面白板应用。前端 Vanilla JS（无框架），通过 IPC 与 Rust 后端通信。

## 常用命令

```bash
# 开发
yarn dev                        # Tauri 开发模式（热更新，默认桌面端）
yarn dev:win                    # Windows 开发
yarn dev:mac                    # macOS 开发
yarn dev:linux                  # Linux 开发
yarn dev:android                # Android 开发
yarn dev:ios                    # iOS 开发
yarn build                      # 生产构建
yarn build:quick                # 仅构建（跳过依赖安装和图标）

# 测试
yarn test                       # 运行全部测试
yarn test path/to/test.test.js  # 单文件：参数会追加到脚本命令末尾，直接透传给 jest
yarn test -t "pattern"          # 按名称过滤；可与路径组合：yarn test path/to/a.test.js -t "pattern"

# 只有绕过脚本直接调 jest 时才需自带 flag（npx 不继承 package.json 的脚本）
NODE_OPTIONS='--experimental-vm-modules --localstorage-file=/tmp/jest-localstorage' \
  npx jest path/to/test.test.js

# CI 检查
yarn ci-check                   # 文档链接 + @module 路径 + kernel 许可证头 + kernel 依赖边界检查

# 基准测试
yarn bench                      # 全部基准
yarn bench:history              # 历史 DAG 增量合并与检查点恢复基准
yarn bench:io:direct            # I/O 直连基准
yarn bench:io:granularity       # I/O 文件粒度基准

# 协作同步
yarn relay                      # 启动同步中继（默认 8377 端口，仅绑 127.0.0.1；跨设备加 --host 0.0.0.0）
yarn demo:web                   # 启动 demo 静态服务（默认 8000 端口；供人工浏览器冒烟，agent 不用它做 E2E）

# CLI
yarn cli <命令> [--daemon <名> | --path <板目录>]   # 读写板文件（见 src/cli/docs/cli-document.md）
yarn cli daemon start --name <名> --path <板目录>   # 启动板 daemon（持板 + RPC）
```

IDE 侧由 `.vscode/settings.json` 的 `jest.nodeEnv` 注入 flag。

## 项目结构

目录树见 [README.md 的项目结构](README.md#项目结构)。

核心模块下有 `docs/{name}-document.md` 和 `tests/` 目录。

## 架构关键概念

- **Tool** — 设备图末端消费型处理器，不转发信号。生命周期钩子：`beginAction → completeAction`（提交），取消路径 `discardAction`（丢弃），`endAction` 默认转 `completeAction`；详见 [tool-document](src/ui/devices-dag/tools/docs/tool-document.md#生命周期钩子系统)
- **信号类型** — `position`（绝对坐标，驱动手势状态机）、`displacement`（相对位移，无状态增量）、`end`、`success`；完整清单见 `src/ui/devices-dag/dag-core/signal-types.js` 的 `SIGNAL_TYPES`
- **输入路由** — 设备 → DAG → 工具处理器。顺序/互斥组合（handoff、tool-switcher）由 `tools/wrapper/` 下的 wrapper tool 承担（`HandoffWrapperTool` / `ToolSwitcherWrapper`），作为普通 Tool 单节点挂载
- **对象模型** — `BasicObject` 基类，`StrokeObject`（`src/kernel/objects/stroke/`）与 `GraphObject`（`src/kernel/objects/graph/`）子类
- **AOM 三态术语** — 对象相对 AOM 动态图有三种状态：**活动对象**（被选中、正在操作，位于层的 `activeObjects`）、**非活动（层）对象**（被 pickup 一并纳入 AOM 的层成员，位于层的 `inactiveGraph`）、**不在 AOM 中的对象**（纯静态图，`aom.has(id) === false`）。“非活动对象”仍在 AOM 中，与“不在 AOM 中的对象”不是一回事。成员归属判定：`aom.isActive(id)` 仅活动对象，`aom.has(id)` 覆盖活动与非活动层成员
- **命名选择（choice）** — 活动对象的命名分组：每个活动对象恰好属于一个本地 choice（未命名落匿名桶 `~`）。注册表（`queryChoices`）是权威状态，对象退出活动集时成员关系自动解除；跨端以 `"{source}/{choice}"` 区分同名 choice
- **hit、projection 与历史 DAG** — `src/kernel/hit/` 承载操作记录、OperationLog、HitCommitter、HistoryGraph、Follow Group 与 Join Cursor；`src/kernel/projection/` 承载版本板面投影、应然/物化投影与局部自愈，依赖方向为 projection → hit。Undo Tree 是前端展示视角，设计见 [undo-tree-ui-document](src/kernel/hit/docs/undo-tree-ui-document.md)
- **Follow Group 与 Join Cursor** — `groupId` 区分协作视图，每条记录必填非空，默认 `main`；离开当前组用 `createGroup` 建独立组（`originGroupId:null`），不存在未分组写入状态。successor 由 `branch-group.originGroupId` 建立：`branchFromVersion` / `fork` 产生，`createGroup` / `--detach` 不产生；它不同于版本 DAG 的 `parentIds` 父子边。内置初始版本 `@init`（保留源 `@init`，不进日志、空操作集）是所有首条记录的共同父版本，空板 frontier 从它开始，可直接作为 fork/preview 目标。Join Cursor 由真实 frontier 派生单逻辑游标，普通多父写入自然汇合，不占自动 merge 记录；显式 `merge-version` 只用于有意义的历史汇合。不同 group 不做跨组物化自愈
- **owner 驻留** — 对象实例按区块 FULL 持有；daemon owner 默认部分驻留（`--resident-chunks`，默认 32），开板不读对象文件，查询/写/undo 路由前经 `invokeBoardApiRoute` 准备驻留；AOM 成员所在区块固定不驱逐，对象类型索引按需扫描 `objects/`

## 工程不变量

只列会跨模块复发的硬规则；每条给一个可当场回答的判定。编号用于 review / PR 引用。

项目处于密集开发阶段：不要求向前兼容，板文件格式、对象数据契约与接口可以随实现直接演进，旧板与旧数据不保证可继续打开，不强制提供迁移。

- **ARCH-1（MUST）依赖方向单向**：kernel 不依赖 canvas / DOM / UI；依赖只能由外向内。
  判定：把这条依赖反向加回去，kernel 还能在 Node / Worker 里跑吗？
- **ARCH-2（SHOULD）新增模块只暴露一个入口面**：新代码不从模块内部深层路径导入；存量深层导入不强制迁移。
  判定：新调用方需要知道这个模块的内部目录结构吗？
- **OWNER-1（MUST）写权单一 owner**：板目录写入只经当前 owner；CLI 无 owner 时必须 `--autonomous` 并持 `.owner.lock`。
  判定：这次写盘有没有绕过 owner 或锁？
- **OWNER-2（MUST）一个概念一个所有者**：AOM 活动性、hit 提交、历史投影各自只有一个裁决点。
  判定：这条规则改了要动几个模块？超过一个，所有权没定。
- **DATA-1（MUST）边界数据先按未知接收再校验**：CLI / RPC / 文件输入先校验，再分配 id 或落盘。
  判定：非法输入会不会已经创建对象或写日志？
- **DATA-3（SHOULD）结构化比较用规范化序列化**：键排序、统一精度，不用原始对象哈希或字符串比较。
  判定：同一份数据换一个键顺序，比较结果还稳定吗？
- **ERR-1（MUST）失败分三类**：可重试、不可重试、结果未知；超时属于未知，不盲目重发非幂等写。
  判定：这次重试会不会产生第二条操作记录？
- **CONC-1（MUST）pending 表三问**：谁推进、谁清理、关闭时谁等。
  判定：daemon 关闭或交接时，这张表由谁排空？
- **DOC-1（MUST）单一事实来源**：命令 spec、对象契约、错误文案不在多处手抄。
  判定：这条规则改一次要动几个文件？超过一个，事实源没定。

## 代码规范

### 文件头（必须）

```javascript
/**
 * @file 简短描述，不加句号
 * @description 一句话职责说明，以句号结尾。
 * @module {kernel|canvas|host|ui|io|cli|demo|utils|test-support}/{path/to/module}
 * @author {git config user.name}
 */
```

### JSDoc

描述用中文，类型名/术语保留英文。所有函数、类、字段、常量都必须有 JSDoc。`@description` 必须打句号。

```javascript
// ✅ Good
/**
 * 将修改后的对象提交回静态图
 * @param {Object} modificationContext - 修改上下文
 * @param {Iterable<*>|*} [objects] - 显式传入的对象集合
 * @returns {boolean} 是否成功提交
 */
applyModifiedObjects(modificationContext, objects) { ... }

// ❌ Bad — 没有 JSDoc
applyModifiedObjects(modificationContext, objects) { ... }

// ❌ Bad — 简短描述中添加句号
/**
 * 将修改后的对象提交回静态图。
 */
applyModifiedObjects(modificationContext, objects) { ... }
```

- 私有成员以 `_` 或 `#` 开头，标记 `@private`
- 常量用 `UPPER_SNAKE_CASE`
- **字段声明写在类体顶层**：所有实例字段先在类体开头声明并写 JSDoc，构造函数里只做赋值，不在构造函数内补注释

```javascript
// ✅ Good — 字段与注释都在顶层
class ViewportRenderer {
  /**
   * 渲染调度器
   * @type {RenderScheduler}
   * @private
   */
  _scheduler;

  constructor(options) {
    this._scheduler = new RenderScheduler(options);
  }
}

// ❌ Bad — 注释写在构造函数里，字段没有顶层声明
class ViewportRenderer {
  constructor(options) {
    /**
     * 渲染调度器
     * @type {RenderScheduler}
     */
    this._scheduler = new RenderScheduler(options);
  }
}
```

- **不要在子类重声明父类已声明的字段**。类字段声明会在 `super()` 返回后把该字段重置为 `undefined`，会把父类构造函数设置的值冲掉
- 字段是否属于本类：赋值出现在本类构造函数里、且父类没有该声明，才在本类顶层声明
- **开发期路线编号（Kx/Px/Sx 等阶段代号）不进入代码库**：提交信息、代码注释、文档一律写机制语义本身，路线追踪留在私有计划文档
- 详细规范见 `.agent/skills/comment-writer/SKILL.md`，文档规范见 `.agent/skills/doc-writer/SKILL.md`

## 测试

### 结构

测试文件与源码同级放在 `tests/` 目录。**工具端到端测试放在工具目录下的 `tests/`（即 `src/ui/devices-dag/tools/<tool>/tests/`），不要放在 `src/tests/board-input-flow.test.js`。**

### 原则

- **TEST-1（MUST）回归测试必须复现原缺陷**：修之前能红，修之后能绿。
  判定：把修复删掉，这条测试会失败吗？
- **TEST-2（MUST）测试替身测交互，不测语义**：语义由真实依赖或契约测试证明。
  判定：这个断言换成内存替身也能通过吗？能，就不是语义证据。
- **TEST-3（SHOULD）一条测试一个失败原因**：测试名写清唯一失败条件，不写泛泛描述。
  判定：这条测试失败时，能立刻说出唯一原因吗？
- **TEST-4（SHOULD）测试优先测公共面**：私有实现变化不应导致测试大改。
  判定：重构内部实现时，这条测试要不要改？

### Agent 验证边界

- **不做浏览器 / 桌面页面 E2E**：不打开 demo / probe 页面手动操作，不启动 Playwright / Puppeteer / 浏览器自动化，也不为验收启动 `yarn demo:web`；这类验证由用户或 CI 负责，当次任务明确要求除外。
- **CLI 冒烟是允许的**：CLI / board / daemon / history 的改动，按 `hound-whiteboard-cli` 的「无浏览器冒烟验证」在临时板执行；不提交测试文件或临时板。
- **逻辑用单测 / 集成**：kernel、renderer、DevicesDAG 用对应 `tests/` 验证；CLI 冒烟不能替代 GUI 手势、viewport / overlay、Tauri 壳层和真实浏览器多端验证。
- **视觉确认用 render**：静态图用 `hwb render` 输出 PNG；它不覆盖 GUI 选中、overlay 和输入手势。

### 关键坑点

1. **`board.width` / `board.height` 是区块边长，不是板尺寸** — 默认 1024，创建时归一化，不会是 0；世界本身无限大。改它会改变持久化落盘的粒度，且创建后不可变
2. **DAG dispatch 必须传 `{ board, viewport }` 上下文** — 直接 dispatch 时手动传入；通过 `board.signalsEventBus.emit("input", ...)` 则自动携带
3. **modifier 双通道** — 见「信号类型」的 `position`/`displacement`；两者可同帧叠加，displacement 无准入检测、锚点自动同步
4. **断言要验证实际效果** — 验证位置/状态变化，不要只 `.not.toBeNull()`

详见 `.agent/skills/hound-whiteboard-test-patterns/SKILL.md`。

## 边界

- ✅ **始终**：测试放 `tests/` 目录、遵循 JSDoc 格式、运行 `yarn test` 验证
- ⚠️ **先问**：添加新依赖、改 Rust 后端代码、改 Tauri 配置
- 🚫 **绝不**：删除 `.agent/skills/` 下的技能文件、跨文件混放工具测试、绕过 `yarn test` 直接提交

## 任务边界与授权

- **授权按次生效**：提交 / 推送授权只对当次任务有效，不延续到后续修改。
- **只修当次范围**：发现无关缺陷先报告，不顺手改；扩大范围前先征得用户确认。
- **多 agent 共用工作区**：不覆盖、不回滚其他 agent 的未提交改动；提交前检查 `git status` / `git diff`。

## 项目技能

| 技能                                  | 何时使用                     |
| ------------------------------------- | ---------------------------- |
| `comment-writer`                      | 写 JSDoc / 行内注释 / 文件头 |
| `doc-writer`                          | 写 `docs/` 下的模块文档      |
| `hound-whiteboard-test-patterns`      | 添加/迁移/审查测试           |
| `hound-whiteboard-benchmark-patterns` | 添加/迁移/审查 benchmark     |
| `hound-whiteboard-git-convention`     | 准备提交时加载，确保格式一致 |
| `hound-whiteboard-git-merge`          | 编写或审查 PR 正文时加载     |
| `hound-whiteboard-cli`                | 操作 CLI：建板、读写对象、历史、渲染与冒烟验证 |

## Git 提交

- 在提交前让用户检查并征得同意，如果用户明确要求提交，默认同意提交
- 较大的更改需要拆分逻辑提交
