/**
 * @file CLI 中文（简体）消息字典
 * @description CLI 全部用户可见文本的中文文案；key 集为权威，其它语言字典须与之对齐。
 * @module cli/locales/zh-CN
 * @author Zhou Chenyu
 */

export default {
  // 占位符词汇（用法行与标志表中的参数占位）
  label: {
    position: "位置",
  },
  ph: {
    name: "<名>",
    boardDir: "<板目录>",
    objectId: "<对象id>",
    objectIds: "<对象id...>",
    opId: "<操作id>",
    versionId: "<版本id>",
    versionIds: "<版本id...>",
    targetVersionId: "<目标版本id>",
    groupId: "<组id>",
    choiceName: "<名>",
    shell: "<bash|zsh|fish>",
    topic: "[<主题>]",
    type: "<类型>",
    json: "'<json>'",
    xy: "x,y",
    rect: "x,y,w,h",
    abcd: "a,b,c,d",
    choice: "<名>",
    n: "N",
    file: "<文件.hwb>",
    logFile: "<日志文件>",
    jsonFile: "<json文件>",
    imageFile: "<图片文件>",
    color: "<颜色>",
    format: "png|jpeg|webp",
    zoom: "Z",
    identity: "<身份>",
    source: "<来源>",
    relay: "<中继地址>",
    room: "<房间>",
    port: "<端口>",
    px: "<像素>",
  },

  // 顶层用法总览
  usage: {
    synopsis: "用法：hwb <命令> [--daemon <名> | --path <板目录>] [--标志 值]",
    group: {
      daemon: "daemon 管理：",
      offline: "建板、打包与渲染（离线，不接 daemon）：",
      read: "读命令（--daemon <名> 经 daemon 查询，或 --path <板目录> 直读板文件）：",
      history: "历史导航（preview/back/join 需活 owner；fork/merge/restore 为写操作）：",
      write: "写命令（--daemon <名> 经 daemon 执行；--path <板目录> 时优先走持有 owner，无 owner 需显式 --autonomous）：",
      misc: "辅助命令：",
    },
    objectsHint:
      "对象数据契约：hwb help objects（四类对象的 data / property 字段与示例）",
    modifyFlags: `修改标志：
  --displacement dx,dy        位置增量（choice/单对象均可）
  --transform-delta a,b,c,d   变换增量，左乘当前变换（choice/单对象均可）
  --position x,y              全量位置（choice 仅单成员允许）
  --transform a,b,c,d         全量变换（choice 仅单成员允许）
  --property '<json>'         全量样式属性（choice 仅单成员允许）
  --data '<json>'|"@文件"     全量数据（choice 仅单成员允许）`,
    commonFlags: `通用标志：
  --daemon <名>    目标 daemon（写命令优先；读命令与 --path 二选一）
  --path <板目录>  读命令直读板文件（零写盘）；写命令无 owner 时需显式 --autonomous；daemon start 指定板位置
  --source <来源>  操作作者命名空间；自治写/GUI owner 生效，经 daemon 写时忽略（前缀由 daemon start --source 决定）
  --autonomous     无 owner 时允许单写端离线直写分片（仅 --path 写命令）
  --json           输出为纯 JSON（默认输出为人类可读文本）
  --json-errors    错误也输出为 JSON（{ok:false,error:{code,message}}）
  -h, --help       打印帮助（hwb help <命令> 查看单命令详情）
  --version        打印版本号（优先于 --help）
  --               终止标志解析，之后全部按位置参数处理`,
    collab: `协作模式：
  daemon 若连了中继（--relay），CLI 操作与 GUI 实时互见。`,
  },

  // 各命令帮助
  help: {
    label: {
      usage: "用法：",
      positionals: "参数：",
      flags: "标志：",
      noFlags: "该命令没有专属标志。",
      globalFlags: "全局标志：",
      environment: "环境变量：",
      exitStatus: "退出状态：",
      examples: "示例：",
      seeAlso: "相关命令：",
      subcommands: "子命令：",
    },
    globalFlag: {
      help: "打印帮助；hwb help <主题> 查看单命令详情",
      version: "打印版本号（优先于 --help）",
      jsonErrors: "错误也输出为 JSON（{ok:false,error:{code,message}}），并启用分层退出码",
      terminator: "终止标志解析，之后全部按位置参数处理",
    },
    positional: {
      objectId: "对象 id（<来源>/<序号>）",
      objectIds: "一个或多个对象 id（<来源>/<序号>）",
      opId: "操作 id（见 info 的 chain）；省略时作用于本端最近操作",
      versionId: "版本 id（见 history tree 或 history tree --json）",
      versionIds: "一个或多个版本 id",
      targetVersionId: "目标版本 id；省略时使用当前写入 frontier",
      groupId: "协作组 id（见 history groups）",
      choiceName: "choice 名",
      file: "输入文件路径；- 表示 stdin",
      shell: "目标 shell",
      topic: "帮助主题：命令名，或 daemon/history 的子命令",
    },
    environment: {
      lang: "界面语言（zh / en；优先于 LC_ALL/LANG）",
      daemonDir: "daemon 注册表目录（默认 ~/.hound-whiteboard/daemons）",
      daemonLogDir: "daemon 日志目录（默认 ~/.hound-whiteboard/logs）",
      cliIdentityFile: "CLI 协作身份持久化文件",
      locale: "系统语言环境；HWB_LANG 未设置时据此判断中英文",
    },
    exitStatus: {
      success: "成功",
      general: "未分类错误",
      usage: "用法错误（未知命令、参数或帮助主题）",
      notFound: "目标未找到（对象、daemon、版本等）",
      conflict: "状态冲突（并发写入、预览中写等）",
      rpc: "daemon RPC、连接或超时错误",
    },
    objects: {
      summary: "对象数据契约：四类对象的 data / property 字段与 add 示例",
      title: "对象数据契约",
      intro:
        "四类对象共享 position / transform / property / data 四个字段。add 接受 type、position、transform、data 与 property；transform-delta 通过 modify --transform-delta 修改。",
      commonTitle: "通用字段：",
      dataTitle: "data：",
      propertyTitle: "property（默认值）：",
      exampleTitle: "示例：",
      requiredLabel: "必填",
      defaultLabel: "默认",
      requiredSuffix: "（{label}）",
      defaultSuffix: "（{label} {value}）",
      positionLabel: "position：",
      position: {
        anchor: "世界坐标锚点；data 中的坐标相对锚点",
        center: "圆心/椭圆中心的世界坐标",
        polygon: "世界坐标锚点；data.points 为相对锚点的局部坐标，按顺序闭合",
      },
      field: {
        position: "对象的世界坐标位置",
        transform:
          "变换矩阵 a,b,c,d；默认单位矩阵，add 可用 --transform 指定（--file 的 transform 同样生效）；增量变换用 modify --transform-delta",
        property: "渲染属性对象，字段见各类型的 property 列表",
        data: "类型专属持久化数据，字段见各类型的 data 列表",
        pointsStroke: "笔画点列；至少 1 个点，单点渲染为圆点",
        pointsPolygon: "多边形顶点；按顺序闭合，通常至少 3 个点",
        radius: "半径，必须大于 0",
        radiusX: "x 轴半径，必须大于 0",
        radiusY: "y 轴半径，必须大于 0",
        color: "笔画颜色（CSS 颜色）",
        width: "笔画宽度（世界单位）",
        lineJoin: "线段连接样式，仅支持 round / bevel",
        lineCap: "线段端点样式，仅支持 round / butt",
        fillColor: "填充色；null 表示不填充",
        strokeColor: "描边色；null 表示不描边",
        strokeWidth: "描边宽度；0 表示无描边",
      },
    },
    commonFlag: {
      daemon: "目标 daemon 名；写命令优先经 daemon 执行，读命令与 --path 二选一",
      path: "板目录（支持 ~ 展开）；读命令直读板文件（零写盘），写命令无 owner 时需显式 --autonomous",
      source: "操作作者命名空间；自治写用持久化 CLI 身份，经 GUI owner 写时随请求携带；经 daemon 写时忽略（前缀由 daemon start --source 决定）",
      autonomous: "无 owner 时允许单写端离线直写分片；省略时要求先启动 daemon 或用 GUI 持板",
      verbose: "在 --json 输出中包含内部游标、记录 id 等调试字段",
      json: "输出为纯 JSON（默认为人类可读文本）",
    },
    modifyFlag: {
      displacement: "位置增量（choice/单对象均可）",
      "transform-delta": "变换增量，左乘当前变换（choice/单对象均可）",
      position: "全量位置（choice 仅单成员允许）",
      transform: "全量变换（choice 仅单成员允许）",
      property: "全量样式属性（choice 仅单成员允许）",
      data: "全量数据（choice 仅单成员允许）；'<json>' 或 @文件",
    },
    daemon: {
      summary: "管理持板 daemon（start/restart/release/stop/status/logs/stats/prune）",
      usage: "daemon <子命令> [--name <名>] [--path <板目录>]",
      description:
        "每块板由一个持板 daemon 独占持有（落盘 + WebSocket RPC）。daemon 以引用计数管理生命周期：start 幂等 +1，release -1 归零自动退出，stop 强制关闭；restart 按注册表参数重启，logs/stats 查看运行日志与驻留统计，prune 清理僵尸条目。",
      subcommands: "start（启动）/ restart（重启）/ release（引用 -1）/ stop（强制关闭）/ status（查看状态）/ logs（日志）/ stats（驻留统计）/ prune（清理僵尸条目）；hwb help daemon <子命令> 查看细节",
    },
    daemonStart: {
      summary: "后台启动持板 daemon；同名同板已存活时引用 +1（幂等）",
      usage:
        "daemon start --name <名> --path <板目录> [--source <身份>] [--relay <中继地址>] [--board-id <房间>] [--port <端口>] [--log-file <日志文件>] [--foreground] [--resident-chunks <区块数>]",
      description:
        "以 detached 子进程拉起 daemon 并等待就绪后返回；--foreground 改为在当前终端前台运行。板必须已存在（先用 hwb create 建板）。owner 模式按区块懒加载对象，默认驻留 32 个区块。同名同板重复 start 是引用 +1 而非报错；同名不同板、同板已被其它 daemon 持有均拒绝。",
      flag: {
        name: "daemon 名（字符集 [A-Za-z0-9._-]，全局唯一）",
        path: "板目录（支持 ~ 展开），板必须已由 create 创建",
        source: "协作身份（省略时按注册表 name→source 映射分配 daemon-* 身份）",
        relay: "中继地址（如 ws://127.0.0.1:8377），连接后进入跨机协作",
        "board-id": "中继房间名（省略时取板目录路径）",
        port: "监听端口（省略时自动分配）",
        "log-file": "日志文件（省略时写 ~/.hound-whiteboard/logs/<名>.log）",
        foreground: "在当前终端前台运行（不 detach）",
        "resident-chunks": "owner 驻留缓存预算（FULL 持有的区块数，默认 32）",
      },
      examples: `hwb create --path ~/boards/a --chunk-width 1024 --chunk-height 1024
hwb daemon start --name board1 --path ~/boards/a
hwb daemon start --name board1 --path ~/boards/a --relay ws://127.0.0.1:8377 --board-id demo
hwb daemon start --name board1 --path ~/boards/a --foreground`,
    },
    daemonRestart: {
      summary: "按注册表参数停止并重新启动 daemon",
      usage: "daemon restart --name <名>",
      description:
        "读取注册表中的板目录、身份、中继、端口、驻留预算与日志路径，停止当前实例后按原参数重启；僵尸条目直接覆盖。",
      flag: { name: "daemon 名" },
      examples: "hwb daemon restart --name board1",
    },
    daemonRelease: {
      summary: "引用 -1；归零且无客户端连接则 daemon 自动退出",
      usage: "daemon release --name <名>",
      description:
        "释放一份持有引用。归零后 daemon 落盘并自动退出；GUI 长连接持有的引用不受 CLI release 影响。",
      flag: { name: "daemon 名" },
      examples: "hwb daemon release --name board1",
    },
    daemonStop: {
      summary: "强制归零关闭（无条件，清理描述与注册表）",
      usage: "daemon stop --name <名>",
      description:
        "无条件关闭 daemon：排空在途写、落盘、清理板目录 .owner.json（owner claim）与注册表条目。",
      flag: { name: "daemon 名" },
      examples: "hwb daemon stop --name board1",
    },
    daemonStatus: {
      summary: "查单个 daemon（含引用计数）；省略 name 时列出全部",
      usage: "daemon status [--name <名>] [--json]",
      description:
        "按注册表条目展示 daemon 状态（name/refCount/板目录/端口/身份/启动时间/存活）；进程已死的条目标注为僵尸。",
      flag: { name: "daemon 名（省略时列出全部）" },
      examples: "hwb daemon status\nhwb daemon status --name board1 --json",
    },
    daemonLogs: {
      summary: "打印或跟随 daemon 日志",
      usage: "daemon logs --name <名> [--lines N] [--follow] [--json]",
      description:
        "读取 daemon 的日志文件尾部（默认 100 行，0 表示全部）；--follow 持续输出新增内容，--follow 与 --json 不能同时使用。",
      flag: {
        name: "daemon 名",
        lines: "保留的行数（0 表示全部）",
        follow: "持续跟随日志新增内容",
      },
      examples: "hwb daemon logs --name board1 --lines 50\nhwb daemon logs --name board1 --follow",
    },
    daemonStats: {
      summary: "查看 daemon 运行态与驻留统计",
      usage: "daemon stats --name <名> [--json]",
      description:
        "经 daemon RPC 查询模式、端口、引用计数、pid 与 owner 驻留缓存统计；proxy 模式不持有板，驻留为空。",
      flag: { name: "daemon 名" },
      examples: "hwb daemon stats --name board1 --json",
    },
    daemonPrune: {
      summary: "清理进程已死的 daemon 注册表条目",
      usage: "daemon prune [--json]",
      description:
        "逐个探活注册表条目，删除端口不可连通的僵尸条目；不影响存活 daemon。",
      examples: "hwb daemon prune",
    },
    create: {
      summary: "离线创建空板；板目录已存在时报错",
      usage:
        "create --path <板目录> [--chunk-width <世界单位>] [--chunk-height <世界单位>] [--source <身份>] [--json]",
      description:
        "离线建板，不接 daemon。chunk-width / chunk-height 是区块边长（存储与载入粒度，默认 1024）；白板本身没有尺寸，世界无限。区块边长决定盘上区块划分，创建后不可更改。",
      flag: {
        path: "板目录（支持 ~ 展开）",
        "chunk-width": "区块宽（世界单位，默认 1024）",
        "chunk-height": "区块高（世界单位，默认 1024）",
      },
      examples: "hwb create --path ~/boards/a --chunk-width 1024 --chunk-height 1024",
    },
    export: {
      summary: "导出板为 .hwb（zip 平铺，不含 .owner.json 等运行时标记）",
      usage: "export --path <板目录> --out <文件.hwb> [--json]",
      description:
        "离线读操作，不接 daemon；对 daemon 正在持有的板同样安全。zip 内 board.json 在根，objects/trash/hit/chunks 原样打包。",
      flag: {
        path: "板目录（支持 ~ 展开）",
        out: "输出 .hwb 文件路径",
      },
      examples: "hwb export --path ~/boards/a --out backup.hwb",
    },
    import: {
      summary: "导入 .hwb 建板（校验格式版本，目标须为空/不存在）",
      usage: "import <文件.hwb> --path <板目录> [--json]",
      description:
        "离线建板操作，不接 daemon。校验 zip 内 board.json 存在且 formatVersion 与当前版本一致后平铺解压；导入后即可被 daemon start 持有。",
      flag: { path: "目标板目录（须为空或不存在）" },
      examples: "hwb import backup.hwb --path ~/boards/b",
    },
    render: {
      summary: "离线渲染板面为图片（PNG/JPEG/WebP）",
      usage:
        "render (--path <板目录> | --daemon <名>) --rect x,y,w,h --out <图片文件|-> [--zoom Z] [--background <颜色>] [--format png|jpeg|webp] [--quality N] [--json]",
      description:
        "离线读取已提交静态图，按世界矩形与缩放渲染。输出尺寸为 ceil(rect.width*zoom) × ceil(rect.height*zoom)，单边上限 8192；不包含 GUI 当前 AOM 选中或未提交状态。--out - 输出图片二进制到 stdout。",
      flag: {
        path: "板目录（支持 ~ 展开）",
        daemon: "按注册表 daemon 名定位板目录（只读，不要求存活）",
        rect: "世界坐标矩形 x,y,w,h（宽高必须为正）",
        zoom: "缩放因子（默认 1）",
        out: "输出图片文件；- 表示 stdout",
        background: "背景色（默认 #ffffff）或 transparent；JPEG 不支持透明",
        format: "png/jpeg/webp；省略时按 --out 扩展名推断",
        quality: "JPEG/WebP 质量 1–100（默认 90；PNG 忽略）",
      },
      examples: `hwb render --path ~/boards/a --rect 0,0,1000,800 --out board.png
hwb render --daemon board1 --rect 0,0,1000,800 --zoom 2 --out board.png
hwb render --path ~/boards/a --rect 0,0,1000,800 --out board.jpg --format jpeg --quality 90`,
    },
    info: {
      summary: "打印板元数据、历史摘要与本地 cursor",
      usage: "info [--daemon <名> | --path <板目录>] [--json]",
      description:
        "打印板配置、记录数、historyHash、groupId、当前 JoinCursor/writeParentIds 与对象/trash 计数。history tree 中当前视图的活动操作 id 可作为 undo 的显式目标。",
      examples: "hwb info --daemon board1\nhwb info --path ~/boards/a --json",
    },
    list: {
      summary: "列出活动与 trash 对象，可按类型过滤或分页",
      usage:
        "list [--type <类型>] [--limit N] [--offset N] [--trash] [--daemon <名> | --path <板目录>] [--json]",
      description:
        "列出活动对象（id、类型）与 trash 条目。--type 只显示该类型对象并隐藏 trash；--limit/--offset 作用于活动对象；--trash 只显示 trash。",
      flag: {
        type: "只看该类型的活动对象",
        limit: "最多显示多少个活动对象（正整数）",
        offset: "跳过前多少个活动对象（非负整数）",
        trash: "只显示 trash 条目",
      },
      examples: "hwb list --daemon board1\nhwb list --daemon board1 --type StrokeObject --limit 20",
    },
    show: {
      summary: "打印一个或多个对象的序列化数据",
      usage: "show <对象id...> [--daemon <名> | --path <板目录>] [--json]",
      description:
        "打印对象的完整序列化数据（默认模式带 id 与类型标题行）。单个对象保持原有 JSON 形状；多个对象时 --json 输出序列化数据数组。",
      examples: "hwb show cli/1 --daemon board1\nhwb show cli/1 cli/2 --daemon board1 --json",
    },
    inspect: {
      summary: "打印对象诊断详情",
      usage:
        "inspect (<对象id...> | --all) [--daemon <名> | --path <板目录>] [--json]",
      description:
        "打印一个或多个对象的运行态：AOM 成员身份、引用计数、覆盖区块与几何数据快照。--all 检查全部活动对象。与 show 的分工是「对象在板上处于什么状态」而非「对象的文档内容」。",
      flag: { all: "检查全部活动对象（与对象 id 二选一）" },
      examples: "hwb inspect cli/1 cli/2 --daemon board1\nhwb inspect --all --daemon board1",
    },
    find: {
      summary: "按点或矩形范围查询命中对象",
      usage:
        "find (--point x,y | --rect x,y,w,h) [--daemon <名> | --path <板目录>] [--json]",
      description:
        "使用板面命中检测返回与范围相交的对象 id 与类型；--point 与 --rect 二选一。",
      flag: {
        point: "点查询（世界坐标）",
        rect: "矩形查询（左上角与宽高，世界坐标）",
      },
      examples: "hwb find --point 10,10 --daemon board1\nhwb find --rect 0,0,100,100 --daemon board1",
    },
    stats: {
      summary: "打印对象、操作与历史统计",
      usage: "stats [--daemon <名> | --path <板目录>] [--json]",
      description:
        "汇总板配置、对象类型分布、trash 数量、操作总数、操作来源与操作类型分布。",
      examples: "hwb stats --daemon board1",
    },
    status: {
      summary: "汇总板、owner claim 与 daemon 注册表状态",
      usage: "status (--daemon <名> | --path <板目录>) [--json]",
      description:
        "不打开板会话，读取 board.json、.owner.json 与注册表，适合排障；可看到 owner/daemon 的存活、模式、端口与引用计数。",
      examples: "hwb status --daemon board1\nhwb status --path ~/boards/a --json",
    },
    ops: {
      summary: "打印操作记录明细",
      usage: "ops [--source <来源>] [--type <类型>] [--limit N] [--daemon <名> | --path <板目录>] [--json]",
      description:
        "按时间倒序打印操作记录（id/type/source/time/parentIds 等），可按来源、类型过滤并限制条数。",
      flag: {
        source: "只看该来源的记录（通用 --source 语义在此为过滤）",
        type: "只看该类型的记录（如 add-object）",
        limit: "最多打印条数（正整数）",
      },
      examples: "hwb ops --daemon board1 --limit 10\nhwb ops --path ~/boards/a --source cli",
    },
    historyTree: {
      summary: "以缩进树打印共享历史 DAG（分组、视图、写入起点与撤销状态）",
      usage: "history tree [--daemon <名> | --path <板目录>] [--json]",
      description:
        "当前 group 的真实 view/write frontier 分别标 [视图]/[写入]；异组节点标 [组: groupId]；不在当前视图的节点标 [不在当前视图]，只有当前视图内被 Undo 的白板操作标 [已撤销]。末尾打印可重做的 Undo。",
      examples: "hwb history tree --daemon board1",
    },
    historyGraph: {
      summary: "以类 lazygit 字符图打印共享历史 DAG（分支与合并结构）",
      usage: "history graph [--tui] [--daemon <名> | --path <板目录>] [--json]",
      description:
        "最新版本在顶部，左侧为分支结构，右侧为 id、类型、来源与状态标记。节点字形：○ 普通版本，◎ 多父合并版本；被 Undo 的白板操作标 [已撤销]；视图/写入 frontier 标 [视图]/[写入]。合并行的父版本按年龄升序排车道：较早分支在左直行，较晚分支在右分出水平臂。终端支持时（kitty/ghostty）自动切换平滑分支字形，HWB_GRAPH_SYMBOLS=box|branch 可强制覆盖。末尾打印可重做的 Undo。--tui 进入交互式终端视图：定时实时刷新，支持键盘与鼠标滚轮滚动，q 退出。",
      flag: {
        tui: "交互式终端视图：实时刷新，↑↓/jk 滚动、PgUp/PgDn 翻页、Home/End 首尾、鼠标滚轮滚动，q 退出",
      },
      examples: `hwb history graph --daemon board1
hwb history graph --tui --daemon board1`,
    },
    choices: {
      summary: "列出全部 choice buffer 及成员状态",
      usage: "choices [--daemon <名> | --path <板目录>] [--json]",
      description:
        "daemon 模式以 AOM 注册表为权威（驻留成员标 active）；buffer 中未恢复的 choice（daemon 重启后未再操作）标 active:false。",
      examples: "hwb choices --daemon board1",
    },
    history: {
      summary: "导航共享历史 DAG（缩进树 / 字符图 / 预览 / 新建组 / 合并 / 恢复 / 分组 / 差异）",
      usage: "history <子命令> <参数...> [--daemon <名> | --path <板目录>]",
      description:
        "在共享历史 DAG 上导航版本：tree 打印缩进历史，graph 打印类 lazygit 字符图，preview 进入只读预览，back 退出预览，fork 从指定版本新建协作组并加入（--detach 建不迁移 follower 的独立组，也是离开当前组的入口），merge 显式合并版本，restore 在当前写入位置追加恢复基线，groups 列出协作组，join 沿确定性 successor 链跟随（--exact 精确定位指定组），status 查看当前组、head 与预览状态，diff 比较两个版本的对象差异。版本 id 见 history tree 输出或 history tree --json 的 versions。preview/back/join 是 owner 进程内的视图状态，需 --daemon 或持有板的 --path；自治文件会话退出即丢失。",
      subcommands:
        "tree（缩进历史）/ graph（字符图）/ preview（只读预览）/ back（退出预览）/ fork（新建协作组，--detach 建独立组，也是离开当前组的入口）/ merge（显式合并）/ restore（恢复基线）/ groups（列出分组）/ join（跟随组，--exact 精确定位）/ status（查看视图状态）/ diff（版本差异）；hwb help history <子命令> 查看细节",
    },
    historyPreview: {
      summary: "进入指定历史版本的只读预览（owner 会话状态）",
      usage:
        "history preview <版本id> [--daemon <名> | --path <板目录>] [--json]",
      description:
        "用独立只读核心展示目标版本；不写日志，不改变当前组与写入 frontier，预览期间的写命令会被拒绝。预览状态保存在 owner 进程内，随后续读命令可查询；用 history back 退出。",
      examples: `hwb history preview cli/op-1 --daemon board1
hwb list --daemon board1
hwb history back --daemon board1`,
    },
    historyBack: {
      summary: "退出历史预览并返回当前写入视图",
      usage: "history back [--daemon <名> | --path <板目录>] [--json]",
      description:
        "关闭只读预览，把展示游标恢复到当前写入 frontier；不重新加入组，也不创建记录。",
      examples: "hwb history back --daemon board1",
    },
    historyFork: {
      summary: "从历史版本自动创建并切换到新协作组（--detach 建独立组）",
      usage:
        "history fork [版本id] [--detach] [--verbose] [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description:
        "写入一条 branch-group 控制记录，自动创建新协作组（组 id 为 group:<分支记录id>）并把当前端切换过去，后续写入从目标版本继续；这是离开当前组的唯一方式，不存在未分组状态。默认 originGroupId 为当前组，原组 follower 会沿 successor 链一起迁入新组；--detach 时 originGroupId 为 null，不迁移 follower。省略版本仅在 --detach 时允许，使用当前唯一写入版本（空板为内置初始版本 @init）；多父 frontier 需要先显式 merge。",
      flag: {
        detach: "同样自动创建新组并切换，但 originGroupId 为 null，不迁移原组 follower",
      },
      examples: `hwb history fork cli/op-1 --daemon board1
hwb history fork --detach --daemon board1`,
    },
    historyMerge: {
      summary: "把当前写入 frontier 与指定版本显式合并为一条历史版本",
      usage:
        "history merge <版本id...> [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description:
        "写入一条真实 merge-version，父版本为当前 writeParentIds 与指定版本的并集；不改变跟随组。普通并发写入与 Join 不会自动产生 merge-version。预览期间需先 history back。",
      examples: "hwb history merge cli/op-2 --daemon board1",
    },
    completion: {
      summary: "输出 bash/zsh/fish 补全脚本",
      usage: "completion <bash|zsh|fish>",
      description:
        "从命令 spec 生成补全脚本，覆盖顶层命令、daemon/history 子命令与常用标志。",
      examples: "hwb completion bash > ~/.hwb-completion.bash\nhwb completion fish > ~/.config/fish/completions/hwb.fish",
    },
    help: {
      summary: "打印总览或指定主题的详细帮助",
      usage: "help [<主题>] [--json]",
      description:
        "不带主题时打印命令总览；带主题时打印该命令的用法、参数、标志、全局标志、环境变量、退出状态、示例与相关命令。等价写法有 hwb help <主题>、hwb <命令> --help 与 hwb --help <命令>；带 --json 输出结构化帮助。",
      examples: `hwb help
hwb help add
hwb --help history merge
hwb help --json daemon start`,
    },
    historyRestore: {
      summary: "在当前写入位置追加恢复基线（保留原始操作）",
      usage:
        "history restore <版本id> [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description:
        "把目标版本的状态作为基线追加到当前写入位置；原始操作保留可查，早于基线的迟到操作可能被遮盖，晚于基线的操作继续生效。",
      examples: "hwb history restore cli/op-1 --daemon board1",
    },
    historyGroups: {
      summary: "列出全部 follow group 与真实版本 frontier",
      usage:
        "history groups [--verbose] [--daemon <名> | --path <板目录>] [--json]",
      description:
        "列出从日志派生的全部协作组；当前跟随组标 [当前]，并显示各组 head 与来源组。",
      examples: "hwb history groups --daemon board1",
    },
    historyJoin: {
      summary: "跟随指定协作组（--exact 精确定位，不重放 successor）",
      usage:
        "history join <组id> [--exact] [--verbose] [--daemon <名> | --path <板目录>] [--json]",
      description:
        "默认沿确定性 successor 链跟到该线最新组并物化视图；--exact 精确加入指定组，不重放既有 successor。需要活 owner 会话（--daemon 或持有板的 --path）。",
      flag: {
        exact: "精确加入指定组，不沿 successor 链迁移",
      },
      examples: `hwb history join group:cli/op-3 --daemon board1
hwb history join main --exact --daemon board1`,
    },
    historyStatus: {
      summary: "查看当前组、head、写入位置与预览状态",
      usage:
        "history status [--verbose] [--daemon <名> | --path <板目录>] [--json]",
      description:
        "只读查询当前组、当前组 head、本地写入 frontier 与是否处于预览状态（预览时给出预览版本 id）；不改变任何视图。",
      examples: "hwb history status --daemon board1",
    },
    historyDiff: {
      summary: "比较两个历史版本的对象差异",
      usage:
        "history diff <版本id> [<目标版本id>] [--daemon <名> | --path <板目录>] [--json]",
      description:
        "省略目标版本时使用当前写入 frontier；frontier 有多个父版本时要求显式指定。输出 + 新增 / - 删除 / ~ 修改。",
      examples: "hwb history diff cli/op-1 cli/op-2 --daemon board1",
    },
    add: {
      summary: "创建并提交对象（支持批量文件与 dry-run）",
      usage:
        "add (--type <类型> [--data '<json>'|\"@文件\"|\"-\"] | --file <json文件|->) [--property '<json>'] [--position x,y] [--transform a,b,c,d] [--dry-run] [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description:
        "创建并提交对象，打印新对象 id（单行，脚本捕获用）。--type 取对象注册表类型名（StrokeObject/CircleObject/EllipseObject/PolygonObject）。--data 支持宽松 JSON、@文件 或 - 从 stdin 读取；--file 读取对象数组（或 {objects:[...]}）批量创建，- 从 stdin 读取；--dry-run 只校验并打印计划。",
      flag: {
        type: "对象类型名（如 StrokeObject）",
        data: "几何数据 JSON、@文件 或 - 从 stdin 读取",
        file: "批量对象文件：数组或 {objects:[...]}；- 表示 stdin",
        property: "样式属性 JSON（颜色/线宽等，如 '{color: #f00, width: 3}'）",
        position: "初始位置（默认 0,0）",
        transform: "初始变换矩阵 a,b,c,d（默认单位矩阵）",
        "dry-run": "只校验并打印计划，不写入",
      },
      examples: `hwb add --daemon board1 --type StrokeObject --data '{"points":[{"x":1,"y":1},{"x":100,"y":100}]}'
hwb add --daemon board1 --type CircleObject --data '{"radius":20}' --transform 2,0,0,2
hwb add --daemon board1 --type StrokeObject --data @stroke.json --property '{color: #f00, width: 3}'
hwb add --daemon board1 --file objects.json
echo '[{"type":"CircleObject","data":{"radius":20}}]' | hwb add --daemon board1 --file -`,
    },
    batch: {
      summary: "按 JSON 操作列表在同一会话内顺序执行",
      usage:
        "batch --file <json文件|-> [--dry-run] [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description:
        "操作文件是数组或 {operations:[...]}，支持 add/delete/undo/redo/modify；遇错立即停止并报告操作下标。modify 目标若属于 choice 会拒绝，请先 unchoose。--file - 从 stdin 读取，--dry-run 只校验并打印计划。",
      flag: {
        file: "操作文件（- 表示 stdin）",
        "dry-run": "只校验并打印计划，不写入",
      },
      examples: `hwb batch --daemon board1 --file ops.json
echo '[{"op":"add","type":"CircleObject","data":{"radius":20}}]' | hwb batch --daemon board1 --file -`,
    },
    delete: {
      summary: "删除对象（可撤销）",
      usage:
        "delete <对象id...> [--dry-run] [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description:
        "把对象移入 trash，可经 undo 恢复；--dry-run 只打印计划。",
      flag: { "dry-run": "只打印计划，不写入" },
      examples: "hwb delete cli/1 cli/2 --daemon board1",
    },
    undo: {
      summary: "撤销；指定操作 id 时撤销该操作，省略时撤销本端最近操作",
      usage: "undo [<操作id>] [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description:
        "省略操作 id 时只撤销本端（--source 身份）最近一步操作；显式指定时撤销该操作（id 见 info 输出的 chain）。daemon 重启后身份会变，撤销历史操作需显式传操作 id。",
      examples: "hwb undo --daemon board1\nhwb undo cli/op-3 --daemon board1",
    },
    redo: {
      summary: "重做一步",
      usage: "redo [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description: "重做本端最近一次撤销。",
      examples: "hwb redo --daemon board1",
    },
    choose: {
      summary: "把对象选入命名 choice",
      usage: "choose <对象id...> --choice <名> [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description:
        "命名选择（同一对象同时只属一个 choice；choose 新 choice 自动从旧 choice 摘出）。choice 名不可为空、不可含 /、不可以 ~ 开头。",
      flag: { choice: "choice 名" },
      examples: "hwb choose cli/1 cli/2 --choice batch --daemon board1",
    },
    unchoose: {
      summary: "提交或放弃一个 choice",
      usage: "unchoose <名> (--apply|--discard) [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description:
        "结束一个 choice：--apply 经 commitObjects 提交驻留修改（修改与取消选择折叠为一个聚合节点）；--discard 放弃修改。两标志必传其一。",
      flag: {
        apply: "提交修改",
        discard: "放弃修改",
      },
      examples: "hwb unchoose batch --apply --daemon board1",
    },
    modify: {
      summary: "修改单对象或 choice 成员（支持 dry-run）",
      usage:
        "modify (<对象id> | --choice <名>) <修改标志> [--dry-run] [--daemon <名> | --path <板目录>] [--autonomous] [--source <身份>] [--json]",
      description:
        "单对象未选中时自动 choose→modify→commit 成链，一条记录原子完成；对象已属某 choice 时按该 choice 语义修改。choice 增量逐成员换算；daemon 模式下修改驻留 AOM，等 unchoose --apply 一次性提交。全量标志（--position/--transform/--property/--data）仅单成员 choice 允许；--dry-run 只计算并打印 patch。",
      flag: {
        choice: "修改该 choice 的全部成员（与对象 id 二选一）",
        "dry-run": "只计算并打印 patch，不写入",
      },
      examples: `hwb modify cli/1 --displacement 10,20 --daemon board1
hwb modify --choice batch --transform-delta 2,0,0,2 --daemon board1
hwb unchoose batch --apply --daemon board1`,
    },
  },

  // 错误消息
  err: {
    boardPathMissing: "缺少板目录路径。",
    boardNotFound: "板目录不存在或不是板：{path}",
    boardNotFoundWithHint:
      "板目录不存在或不是板：{path}（先用 hwb create --path {boardDir} 建板）。",
    boardExists: "板已存在：{path}",
    invalidDaemonName: "非法 daemon name：{name}（仅允许字母/数字/.-_）。",
    daemonHoldsOtherBoard:
      "daemon {name} 已持有板目录 {path}，同一 name 只能指向一块板。",
    daemonConnectFailed: "daemon {name} 连接失败（端口 {port}）。",
    daemonAlreadyRunning:
      "daemon {name} 已在运行（板目录 {path}，端口 {port}）。",
    boardOccupied: "板目录已有 daemon 在运行（端口 {port}）。",
    boardOccupiedByDaemon:
      "板目录已有 daemon 在运行（端口 {port}，身份 {source}）。",
    invalidResidentChunks: "驻留区块数必须是正整数。",
    daemonStartTimeout: "daemon {name} 启动超时（{ms}ms 内未就绪）。",
    daemonNotRunning: "daemon {name} 未在运行。",
    daemonNotRegistered: "daemon {name} 未在运行（注册表无此条目）。",
    daemonStoppedUnreachable: "daemon {name} 已停止（端口 {port} 不可连通）。",
    ownerLockContention: "板目录认领锁竞争失败（回收 stale 锁后仍被占用）。",
    ownerLockHeld: "另一进程（pid {pid}）正在认领该板目录，请稍后重试。",
    boardOwnedByOther: "板已被其他持有者认领，CLI 无法直接写入。",
    boardClaimedBy: "板目录已被 {source}（owner {ownerId}，pid {pid}）认领。",
    boardClaimedByOtherOwner:
      "板目录已被其他持有者认领（pid {pid}，身份 {source}）。",
    invalidOwnerClaim: "非法 owner claim。",
    ownerRpcConnectFailed: "无法连接 GUI owner RPC（端口不可达或 token 鉴权失败）。",
    ownerUnavailable: "板目录 owner 已不可用。",
    daemonStopNeedName: "daemon stop 需要 --name {name}。",
    daemonReleaseNeedName: "daemon release 需要 --name {name}。",
    daemonRestartNeedName: "daemon restart 需要 --name {name}。",
    daemonLogsNeedName: "daemon logs 需要 --name {name}。",
    daemonStatsNeedName: "daemon stats 需要 --name {name}。",
    daemonLogsFollowJson: "daemon logs 的 --follow 与 --json 不能同时使用。",
    daemonLogNotFound: "daemon {name} 的日志不存在：{file}",
    daemonForegroundExit: "daemon {name} 前台运行退出（退出码 {code}）。",
    daemonStopTimeout: "daemon {name} 停机确认超时（注册表条目仍在）。",
    daemonExitTimeout: "daemon {name} 退出确认超时（注册表条目仍在）。",
    daemonUnavailable: "daemon {name} 不可用：注册表无条目或端口不可连通。",
    daemonUnavailableWithHint:
      "daemon {name} 不可用：注册表无条目或端口不可连通，请先 hwb daemon start --name {name} --path {boardDir}。",
    daemonShuttingDown: "daemon 正在关闭。",
    unknownRoute: "未知 route：{route}",
    unknownDaemonSub: "未知 daemon 子命令：{sub}（支持 start/release/stop/status）。",
    unknownCommand: "未知命令：{command}",
    unknownHelpTopic: "未知帮助主题：{topic}（用 hwb help 查看全部命令）。",
    daemonPathConflict: "--daemon 与 --path 互斥，只能二选一。",
    missingTargetRead: "缺少目标：读命令可用 --daemon {name} 或 --path {boardDir}。",
    missingTargetWrite:
      "写命令 {command} 需要 --daemon {name} 或 --path {boardDir} 指定目标。",
    notAZip: "无法打开 .hwb 文件：{file}（不是合法 zip）",
    invalidBoardPackage: "不是合法板包：{file}（zip 内缺少 {metaFile}）",
    unsafeZipEntry: "板包包含不安全路径：{file}（条目 {entry}）",
    packageMetaCorrupt: "板包元数据损坏：{file}（{metaFile} 不是合法 JSON）",
    formatVersionMismatch:
      "板包格式版本不兼容：{file}（包内 {found}，当前支持 {supported}）",
    targetDirNotEmpty: "目标目录非空：{path}（导入要求空目录或不存在）",
    invalidJson:
      "{flag} 不是合法 JSON：{message}（复杂数据建议写标准 JSON 或用 {flag} @文件）",
    addNeedData: "add 需要 --data（可用 --data '<json>'、--data @文件 或 --data -）。",
    addNeedType: "add 需要 --type。",
    addFileConflict:
      "add 的 --file 不能与 --type/--data/--position/--property/--transform/--transform-delta 同时使用。",
    addFileShape: "add --file 需要对象数组或 {objects: [...]}。",
    addSpecInvalid: "add --file 第 {index} 项不是合法对象规格。",
    addPropsInvalid: "{subject} 的对象创建参数必须是 JSON 对象。",
    addDataMustBeObject: "{subject} 的 data 必须是 JSON 对象（{...}）。",
    addPropertyMustBeObject:
      "{subject} 的 property 必须是 JSON 对象（{...}）。",
    addPositionInvalid: "{subject} 的 position 必须是 {x:number,y:number}。",
    addTransformInvalid:
      "{subject} 的 transform 必须是 {a,b,c,d} 有限数值。",
    addPointsInvalid:
      "{subject} 的 {type}.data.points 必须是非空点列，每个点为 {x:number,y:number}。",
    addRadiusInvalid:
      "{subject} 的 CircleObject.data.radius 必须是大于 0 的数字。",
    addAxesInvalid:
      "{subject} 的 EllipseObject.data.radiusX / radiusY 必须是大于 0 的数字。",
    addTransformDeltaUnsupported:
      "{subject} 不接受 transform-delta；初始变换请用 --transform，增量变换用 modify --transform-delta。",
    unknownObjectType: "未知对象类型：{type}（支持：{types}）。",
    batchNeedFile: "batch 需要 --file（可用 --file - 从 stdin 读取）。",
    batchFileShape: "batch --file 需要操作数组或 {operations: [...]}。",
    batchOpInvalid: "batch 第 {index} 项不是合法操作。",
    batchDeleteNeedIds: "batch 第 {index} 项 delete 需要非空 ids 数组。",
    batchModifyNeedObject: "batch 第 {index} 项 modify 需要 objectId。",
    batchModifyNeedFields: "batch 第 {index} 项 modify 需要至少一个修改字段。",
    batchUnknownOp: "batch 第 {index} 项操作未知：{op}",
    batchModifyChoice:
      "batch 第 {index} 项 modify 的目标 {id} 属于 choice {choice}，请先用 unchoose 或改用 modify --choice。",
    batchFailed: "batch 第 {index} 项 {op} 失败：{message}",
    exportNeedOut: "export 需要 --out {file}。",
    importNeedFile: "import 需要 .hwb 文件路径。",
    renderNeedTarget: "render 需要 --path {boardDir} 或 --daemon {name}。",
    renderNeedOut: "render 需要 --out <图片文件|->。",
    renderNeedRect: "render 需要 --rect x,y,w,h。",
    renderInvalidRect: "无效 rect：{value}（应为 x,y,w,h 且宽高为正）。",
    renderInvalidZoom: "无效 zoom：{value}（应为正数）。",
    renderInvalidQuality: "无效 quality：{value}（应为 1–100 的整数）。",
    renderInvalidFormat: "无效格式：{value}（支持 png/jpeg/webp）。",
    renderInvalidBackground: "无效背景：{value}。",
    renderSizeTooLarge:
      "渲染尺寸过大：{width}×{height}（单边上限 {max}）。",
    renderTransparentJpeg: "JPEG 不支持 transparent 背景。",
    renderStdoutJsonConflict:
      "--out - 与 --json 不能同时使用（stdout 只能输出图片二进制）。",
    renderDependency: "无法加载 @napi-rs/canvas：{message}",
    showNeedId: "show 需要至少一个对象 id。",
    inspectNeedId: "inspect 需要至少一个对象 id。",
    inspectAllOrIds: "inspect 的 --all 与对象 id 只能二选一。",
    findNeedRange: "find 需要且只能传 --point 或 --rect 之一。",
    statusNeedTarget: "status 需要 --daemon {name} 或 --path {boardDir}。",
    objectNotFound: "对象不存在：{ids}",
    deleteNeedIds: "delete 需要至少一个对象 id。",
    chooseNeedIds: "choose 需要至少一个对象 id。",
    invalidLimit: "无效 limit：{limit}（应为正整数）",
    invalidInteger: "无效 {name}：{value}（应为不小于 {min} 的整数）",
    invalidPair: '无效 {name}：{text}（应为 "x,y"）',
    invalidMatrix: '无效 {name}：{text}（应为 "a,b,c,d"）',
    invalidRect: '无效 {name}：{text}（应为 "x,y,w,h" 且宽高非负）',
    modifyNeedFlag:
      "modify 需要至少一个修改标志（--displacement/--transform-delta/--position/--transform/--property/--data）。",
    choiceNotFound: "choice 不存在：{name}",
    chooseNeedChoice: "choose 需要 --choice {choice}。",
    invalidChoiceName:
      '非法 choice 名：{name}（不可为空、含 "/" 或以 "~" 开头）。',
    unchooseNeedName: "unchoose 需要 choice 名。",
    unchooseNeedFlag: "unchoose 需要且只能传 --apply 或 --discard 之一。",
    modifyNeedTarget: "modify 需要对象 id 或 --choice {choice}。",
    choiceFullPatchMulti:
      "choice {name} 含 {count} 个对象，全量修改（--position/--transform/--property/--data）仅单对象 choice 允许；请用增量标志（--displacement/--transform-delta）。",
    historyNeedSub:
      "history 需要子命令（preview/back/fork/merge/restore/groups/join/status/diff）。",
    unknownHistorySub:
      "未知 history 子命令：{sub}（支持 preview/back/fork/merge/restore/groups/join/status/diff）。",
    historyNeedVersion:
      "history {sub} 需要版本 id（可用 history tree --json 查看 versions）。",
    historyNeedGroup: "history {sub} 需要组 id（可用 history groups 查看）。",
    historyDiffNeedTarget:
      "当前写入 frontier 有多个父版本，history diff 需要显式指定目标版本。",
    historyMergeNeedVersions: "history merge 需要至少一个版本 id。",
    graphTuiNotTty: "history graph --tui 需要交互式终端（stdin 与 stdout 均为 TTY）。",
    graphTuiJson: "--tui 与 --json 不能同时使用。",
    historyVersionNotFound: "历史版本不存在：{ids}",
    historyViewNeedsOwner:
      "history preview/back/join 需要活 owner 会话（--daemon 或持有板的 --path）；自治文件会话退出后视图状态即丢失。请先 hwb daemon start --name <名> --path <板目录>，或用 GUI 持有该板。",
    autonomousRequired:
      "板当前没有活 owner。请先 hwb daemon start --name {name} --path {boardDir}，或显式传 --autonomous 以单写端离线方式直写分片。",
    autonomousWithDaemon:
      "--autonomous 只用于 --path 写命令，不能与 --daemon 同时使用。",
    historyMergeWhilePreviewing:
      "history merge 不能在预览中执行，请先 history back。",
    completionNeedShell: "completion 需要 shell（bash/zsh/fish）。",
    unknownShell: "未知 shell：{shell}（支持 bash/zsh/fish）。",
  },

  // 状态与确认输出
  out: {
    daemonRefUp: "daemon {name} 引用 +1（当前 {refCount}）。",
    daemonRefDown: "daemon {name} 引用 -1（当前 {refCount}）。",
    daemonStarted:
      "daemon {name} 已启动（后台）：{path}（端口 {port}，身份 {source}）",
    daemonRestarted:
      "daemon {name} 已重启（后台）：{path}（端口 {port}，身份 {source}）",
    daemonLogFile: "日志：{file}",
    daemonForeground: "daemon {name} 前台运行：{path}（日志 {log}）",
    daemonPruneNone: "（无僵尸 daemon 条目）",
    daemonPruned: "已清理僵尸 daemon：{names}",
    daemonStatsLine:
      "daemon {name}（{mode}，端口 {port}，引用 {refCount}，pid {pid}）",
    daemonStatsResidency:
      "驻留：FULL 区块 {full}/{budget}，常驻对象 {objects}，钉住区块 {pinned}",
    daemonStatsNoResidency: "驻留：proxy 模式不持有板",
    daemonStopped: "daemon {name} 已停止。",
    daemonExited: "daemon {name} 已退出。",
    noDaemons: "（无 daemon）",
    daemonStatusLine:
      "{name}  {status}  模式：{mode}  引用：{refCount}  板：{path}  端口：{port}  身份：{source}  启动：{startedAt}",
    statusAlive: "运行中",
    statusZombie: "已停止（僵尸条目）",
    exported: "已导出：{file}",
    imported: "已导入：{path}",
    rendered: "已渲染：{file}（{width}×{height}，{format}）",
    boardCreated: "板已创建：{path}",
    infoBoardConfig: "板配置：{config}",
    infoConfigUnset: "未设置",
    infoRecords: "记录：{records} 条（历史 {historyHash}）",
    infoCursor: "分组：{group}；JoinCursor：{view}；writeParentIds：{write}",
    infoCursorNone: "无",
    infoObjects: "对象：{objects}（trash：{trash}）",
    listObjects: "对象：",
    listTrash: "trash：",
    emptyBoard: "（空板）",
    findNone: "（无命中对象）",
    statsBoard: "板配置：{config}",
    statsObjects: "对象：{total}（trash：{trash}）",
    statsObjectTypes: "对象类型：",
    statsOperations: "操作：{total} 条（记录 {records}，历史 {historyHash}）",
    statsOperationSources: "操作来源：",
    statsOperationTypes: "操作类型：",
    statusBoard: "板：{path}（{state}）",
    statusConfig: "配置：{config}",
    statusExists: "存在",
    statusMissing: "不存在",
    statusOwner: "owner：{source}（{kind}，端口 {port}，pid {pid}，{state}）",
    statusNoOwner: "owner：无",
    statusDaemon: "daemon：{name}（{mode}，端口 {port}，引用 {refCount}，{state}）",
    statusNoDaemon: "daemon：无",
    deleted: "deleted: {ids}",
    addDryRun: "add dry-run：{type} @ {position}（未写入）",
    addFileDryRun: "add dry-run：{count} 个对象（未写入）",
    deleteDryRun: "delete dry-run：{ids}（未写入）",
    modifyDryRun: "modify dry-run：{id}（未写入）",
    modifyDryRunChoice: "modify dry-run：choice {name} 共 {count} 个成员（未写入）",
    batchDryRun: "batch dry-run：{count} 个操作（未写入）",
    batchLine: "[{index}] {op} {detail}",
    undoOk: "undo ok（撤销 {id}）",
    undoNone: "undo：无可撤销目标",
    undoNotActive: "（{id} 不是可撤销的活动操作）",
    undoNoLocal: "（无本端操作）",
    redoOk: "redo ok（重做 {id}）",
    redoNone: "redo：无最近撤销可重做",
    opsParent: "（父版本 {id}）",
    graphGroup: "组：{name}",
    graphGroupHead: "组：{name}（头）",
    graphMembers: "成员：{names}",
    graphTuiHint: "↑↓/jk 滚动 · PgUp/PgDn 翻页 · Home/End 首尾 · q 退出",
    treeCursor: "分组：{group}；JoinCursor：{view}；writeParentIds：{write}",
    treeView: "视图",
    treeWrite: "写入",
    treeUndone: "已撤销",
    treeNotInView: "不在当前视图",
    treeGroup: "组: {group}",
    redoStack: "重做栈：{ids}",
    historyNoGroups: "（无 follow group）",
    historyGroupCurrent: "[当前]",
    historyGroupHeads: "heads=[{ids}]",
    historyGroupOrigin: "origin={id}",
    historyJoinOk: "history {action} ok（组 {groupId}，视图 {view}）",
    historyStatusGroup: "组：{group}",
    historyStatusHeads: "head：{ids}",
    historyStatusWrite: "写入位置：{ids}",
    historyStatusPreviewing: "预览：{state}",
    historyStatusPreviewingVersion: "是（版本 {versionId}）",
    historyStatusNo: "否",
    historyDiffHeader: "history diff（{from} → {to}）",
    historyDiffNone: "（无对象差异）",
    historyPreviewOk:
      "history preview ok（版本 {versionId}，stateHash {stateHash}，layerHash {layerHash}）",
    historyBackOk: "history back ok（已退出预览）",
    historyForkOk:
      "history fork ok（分支 {branchId}，组 {groupId}，目标版本 {targetVersionId}）",
    historyForkDetachOk:
      "history fork --detach ok（分支 {branchId}，组 {groupId}，目标版本 {targetVersionId}）",
    historyMergeOk: "history merge ok（合并 {mergeId}，父版本 {parentIds}，组 {groupId}）",
    historyRestoreOk:
      "history restore ok（恢复 {restoreId}，目标版本 {targetVersionId}）",
    chooseOk: "choose ok（{name}：{ids}）",
    noChoice: "（无 choice）",
    choiceHeader: "{name}（{count} 成员）：",
    memberActive: "active",
    memberInactive: "active:false",
    memberMissing: "missing",
    unchooseOk: "unchoose ok（{name}，{action}）",
    unchooseDropped: "，{count} 个对象已不在板上",
    unchooseApplied: "已提交",
    unchooseDiscarded: "已放弃",
    modifyOkChain: "modify ok（{id}，超分子链）",
    modifyOkPending: "modify ok（{name}：{ids}，驻留待提交）",
    modifyOkCommitted: "modify ok（{name}：{ids}，已提交）",
    daemonRelayConnected: "[daemon] 已连接中继：{relay}（房间 {room}）",
    daemonRelayFallback: "[daemon] 中继连接失败，按单机模式运行并每 3s 重试",
    daemonRelayFailed:
      "[daemon] 中继连接失败（{error}），按单机模式运行并每 3s 重试",
    daemonHandover: "[daemon] GUI 已退出，已接管板目录 {path}",
    // start-daemon.js 进程内输出
    sdUsage:
      "用法：node start-daemon.js --name <名> --path <板目录> [--source 身份] [--relay 中继地址] [--board-id 房间] [--port 端口] [--log-file 日志] [--resident-chunks 区块数]",
    sdStarted: "daemon {name} 已启动：ws://127.0.0.1:{port}",
    sdBoardDir: "板目录：{path}",
    sdIdentity: "身份：{source}",
    sdRelay: "中继：{relay}（房间 {room}）",
    sdNoRelay: "中继：未连接（单机权威端）",
  },
};
