/**
 * @file CLI 英文消息字典
 * @description CLI 全部用户可见文本的英文文案；key 集与 zh-CN 对齐，缺失时回退中文。
 * @module cli/locales/en-US
 * @author Zhou Chenyu
 */

export default {
  // 占位符词汇（用法行与标志表中的参数占位）
  label: {
    position: "position",
  },
  ph: {
    name: "<name>",
    boardDir: "<board-dir>",
    objectId: "<object-id>",
    objectIds: "<object-id...>",
    opId: "<op-id>",
    versionId: "<version-id>",
    versionIds: "<version-id...>",
    targetVersionId: "<target-version-id>",
    groupId: "<group-id>",
    choiceName: "<name>",
    shell: "<bash|zsh|fish>",
    topic: "[<topic>]",
    type: "<type>",
    json: "'<json>'",
    xy: "x,y",
    rect: "x,y,w,h",
    abcd: "a,b,c,d",
    choice: "<name>",
    n: "N",
    file: "<file.hwb>",
    logFile: "<log-file>",
    jsonFile: "<json-file>",
    imageFile: "<image-file>",
    color: "<color>",
    format: "png|jpeg|webp",
    zoom: "Z",
    identity: "<identity>",
    source: "<source>",
    relay: "<relay-url>",
    room: "<room>",
    port: "<port>",
    px: "<px>",
  },

  // 顶层用法总览
  usage: {
    synopsis: "Usage: hwb <command> [--daemon <name> | --path <board-dir>] [--flag value]",
    group: {
      daemon: "Daemon management:",
      offline: "Board creation, packaging & rendering (offline, no daemon):",
      read: "Read commands (--daemon <name> queries via daemon, or --path <board-dir> reads board files directly):",
      history: "History navigation (preview/back/join need a live owner; fork/merge/restore are writes):",
      write: "Write commands (--daemon <name> executes via daemon; with --path <board-dir>, prefer the holding owner, otherwise require explicit --autonomous):",
      misc: "Utility commands:",
    },
    objectsHint:
      "Object data contract: hwb help objects (data / property fields and examples for all four types)",
    modifyFlags: `Modify flags:
  --displacement dx,dy        Position delta (choice/single object)
  --transform-delta a,b,c,d   Transform delta, left-multiplied onto current (choice/single object)
  --position x,y              Absolute position (single-member choice only)
  --transform a,b,c,d         Absolute transform (single-member choice only)
  --property '<json>'         Absolute style properties (single-member choice only)
  --data '<json>'|"@file"     Absolute data (single-member choice only)`,
    commonFlags: `Common flags:
  --daemon <name>     Target daemon (preferred for write commands; either/or with --path for reads)
  --path <board-dir>  Read commands read board files directly (zero disk writes); write commands without an owner require explicit --autonomous; daemon start locates the board
  --source <source>   Operation author namespace; effective for autonomous writes and GUI owner, ignored for daemon writes (daemon start --source decides the prefix)
  --autonomous        Allow single-writer offline shard writes when no owner exists (--path writes only)
  --json              Output pure JSON (default is human-readable text)
  --json-errors       Output errors as JSON ({ok:false,error:{code,message}})
  -h, --help          Print help (use "hwb help <command>" for per-command details)
  --version           Print version (takes precedence over --help)
  --                  Stop parsing flags; every following token is positional`,
    collab: `Collaboration:
  When the daemon is connected to a relay (--relay), CLI operations and the GUI see each other in real time.`,
  },

  // 各命令帮助
  help: {
    label: {
      usage: "Usage: ",
      positionals: "Positionals:",
      flags: "Flags:",
      noFlags: "This command has no dedicated flags.",
      globalFlags: "Global flags:",
      environment: "Environment:",
      exitStatus: "Exit status:",
      examples: "Examples:",
      seeAlso: "See also:",
      subcommands: "Subcommands:",
    },
    globalFlag: {
      help: "Print help; use \"hwb help <topic>\" for per-command details",
      version: "Print version (takes precedence over --help)",
      jsonErrors: "Output errors as JSON ({ok:false,error:{code,message}}) and enable layered exit codes",
      terminator: "Stop parsing flags; every following token is positional",
    },
    positional: {
      objectId: "Object id (<source>/<n>)",
      objectIds: "One or more object ids (<source>/<n>)",
      opId: "Operation id (see chain in info output); omit to target this side's latest operation",
      versionId: "Version id (see history tree or history tree --json)",
      versionIds: "One or more version ids",
      targetVersionId: "Target version id; omit to use the current write frontier",
      groupId: "Follow group id (see history groups)",
      choiceName: "Choice name",
      file: "Input file path; - means stdin",
      shell: "Target shell",
      topic: "Help topic: a command name, or a daemon/history subcommand",
    },
    environment: {
      lang: "UI language (zh / en; takes precedence over LC_ALL/LANG)",
      daemonDir: "Daemon registry directory (default ~/.hound-whiteboard/daemons)",
      daemonLogDir: "Daemon log directory (default ~/.hound-whiteboard/logs)",
      cliIdentityFile: "Persisted CLI collaboration identity file",
      locale: "System locale; used to pick Chinese/English when HWB_LANG is unset",
    },
    exitStatus: {
      success: "Success",
      general: "Unclassified error",
      usage: "Usage error (unknown command, argument, or help topic)",
      notFound: "Target not found (object, daemon, version, etc.)",
      conflict: "State conflict (concurrent write, write during preview, etc.)",
      rpc: "Daemon RPC, connection, or timeout error",
    },
    objects: {
      summary:
        "Object data contract: data / property fields and add examples for the four object types",
      title: "Object data contract",
      intro:
        "All four object types share position / transform / property / data. add accepts type, position, transform, data, and property; change transform-delta with modify --transform-delta.",
      commonTitle: "Common fields:",
      dataTitle: "data:",
      propertyTitle: "property (defaults):",
      exampleTitle: "Example:",
      requiredLabel: "required",
      defaultLabel: "default",
      requiredSuffix: " ({label})",
      defaultSuffix: " ({label} {value})",
      positionLabel: "position: ",
      position: {
        anchor: "World-space anchor; coordinates in data are relative to the anchor",
        center: "World-space center of the circle/ellipse",
        polygon:
          "World-space anchor; data.points are local coordinates relative to the anchor, closed in order",
      },
      field: {
        position: "World-space position of the object",
        transform:
          "Transform matrix a,b,c,d; identity by default, set it at creation with --transform (transform in --file also applies); use modify --transform-delta for incremental changes",
        property: "Rendering properties; see each type's property list",
        data: "Type-specific persisted data; see each type's data list",
        pointsStroke:
          "Stroke points; at least 1 point, a single point renders as a dot",
        pointsPolygon:
          "Polygon vertices; closed in order, normally at least 3 points",
        radius: "Radius, must be greater than 0",
        radiusX: "X-axis radius, must be greater than 0",
        radiusY: "Y-axis radius, must be greater than 0",
        color: "Stroke color (CSS color)",
        width: "Stroke width in world units",
        lineJoin: "Line join style; only round / bevel",
        lineCap: "Line cap style; only round / butt",
        fillColor: "Fill color; null means no fill",
        strokeColor: "Stroke color; null means no stroke",
        strokeWidth: "Stroke width; 0 means no stroke",
      },
    },
    commonFlag: {
      daemon: "Target daemon name; write commands prefer the daemon, read commands choose either this or --path",
      path: "Board directory (~ expansion supported); reads read board files directly (zero disk writes), writes without an owner require explicit --autonomous",
      source: "Operation author namespace; autonomous writes use the persisted CLI identity, GUI-owner writes carry it with the request; ignored for daemon writes (daemon start --source decides the prefix)",
      autonomous: "Allow single-writer offline shard writes when no owner exists; omit to require a running daemon or a GUI-held board",
      verbose: "Include internal cursor and record ids in --json output for debugging",
      json: "Output pure JSON (default is human-readable text)",
    },
    modifyFlag: {
      displacement: "Position delta (choice/single object)",
      "transform-delta": "Transform delta, left-multiplied onto current (choice/single object)",
      position: "Absolute position (single-member choice only)",
      transform: "Absolute transform (single-member choice only)",
      property: "Absolute style properties (single-member choice only)",
      data: "Absolute data (single-member choice only); '<json>' or @file",
    },
    daemon: {
      summary: "Manage board-holding daemons (start/restart/release/stop/status/logs/stats/prune)",
      usage: "daemon <subcommand> [--name <name>] [--path <board-dir>]",
      description:
        "Each board is held exclusively by one daemon (persistence + WebSocket RPC). Daemons are reference-counted: start is idempotent (+1), release -1 exits at zero, stop forces shutdown; restart reuses registry options, logs/stats inspect runtime state, and prune removes zombie entries.",
      subcommands: "start (launch) / restart (restart) / release (reference -1) / stop (force shutdown) / status (inspect) / logs (log tail) / stats (residency stats) / prune (remove zombies); use hwb help daemon <subcommand> for details",
    },
    daemonStart: {
      summary: "Start a board-holding daemon in the background; +1 reference if the same name/board is alive (idempotent)",
      usage:
        "daemon start --name <name> --path <board-dir> [--source <identity>] [--relay <relay-url>] [--board-id <room>] [--port <port>] [--log-file <log-file>] [--foreground] [--resident-chunks <count>]",
      description:
        "Spawns a detached daemon and returns once ready; --foreground runs it in the current terminal instead. The board must already exist (create it with hwb create first). In owner mode objects load lazily by chunk, with 32 resident chunks by default. Repeating start with the same name and board adds a reference instead of failing; same name with a different board, or a board already held by another daemon, is rejected.",
      flag: {
        name: "Daemon name (charset [A-Za-z0-9._-], globally unique)",
        path: "Board directory (~ expansion supported); must already be created by create",
        source: "Collaboration identity (when omitted, a daemon-* identity is derived from the registry name→source mapping)",
        relay: "Relay address (e.g. ws://127.0.0.1:8377); connects the daemon to cross-machine collaboration",
        "board-id": "Relay room name (defaults to the board directory path)",
        port: "Listening port (auto-assigned when omitted)",
        "log-file": "Log file (defaults to ~/.hound-whiteboard/logs/<name>.log)",
        foreground: "Run in the current terminal instead of detaching",
        "resident-chunks": "Owner residency budget (FULL-held chunks, default 32)",
      },
      examples: `hwb create --path ~/boards/a --chunk-width 1024 --chunk-height 1024
hwb daemon start --name board1 --path ~/boards/a
hwb daemon start --name board1 --path ~/boards/a --relay ws://127.0.0.1:8377 --board-id demo
hwb daemon start --name board1 --path ~/boards/a --foreground`,
    },
    daemonRestart: {
      summary: "Stop and restart a daemon with its registry options",
      usage: "daemon restart --name <name>",
      description:
        "Reads board directory, identity, relay, port, residency budget and log file from the registry, stops the current instance, then starts it again; zombie entries are replaced directly.",
      flag: { name: "Daemon name" },
      examples: "hwb daemon restart --name board1",
    },
    daemonRelease: {
      summary: "Reference -1; the daemon exits automatically at zero with no client connections",
      usage: "daemon release --name <name>",
      description:
        "Releases one holding reference. At zero the daemon persists and exits; references held by GUI long-lived connections are unaffected by CLI release.",
      flag: { name: "Daemon name" },
      examples: "hwb daemon release --name board1",
    },
    daemonStop: {
      summary: "Force the reference count to zero and shut down (unconditional; cleans up descriptor and registry)",
      usage: "daemon stop --name <name>",
      description:
        "Unconditionally shuts down the daemon: drains in-flight writes, persists, and removes the board's .owner.json (owner claim) and the registry entry.",
      flag: { name: "Daemon name" },
      examples: "hwb daemon stop --name board1",
    },
    daemonStatus: {
      summary: "Show one daemon (including reference count); lists all when name is omitted",
      usage: "daemon status [--name <name>] [--json]",
      description:
        "Shows daemon state from the registry (name/refCount/board dir/port/identity/start time/alive); entries whose process is dead are marked as zombies.",
      flag: { name: "Daemon name (lists all when omitted)" },
      examples: "hwb daemon status\nhwb daemon status --name board1 --json",
    },
    daemonLogs: {
      summary: "Print or follow daemon logs",
      usage: "daemon logs --name <name> [--lines N] [--follow] [--json]",
      description:
        "Reads the daemon log tail (100 lines by default, 0 means all); --follow streams new content and cannot be combined with --json.",
      flag: {
        name: "Daemon name",
        lines: "Number of lines to keep (0 means all)",
        follow: "Keep streaming appended log content",
      },
      examples: "hwb daemon logs --name board1 --lines 50\nhwb daemon logs --name board1 --follow",
    },
    daemonStats: {
      summary: "Show daemon runtime and residency statistics",
      usage: "daemon stats --name <name> [--json]",
      description:
        "Queries mode, port, reference count, pid and owner residency cache stats over daemon RPC; proxy mode holds no board and reports no residency.",
      flag: { name: "Daemon name" },
      examples: "hwb daemon stats --name board1 --json",
    },
    daemonPrune: {
      summary: "Remove daemon registry entries whose process is dead",
      usage: "daemon prune [--json]",
      description:
        "Probes each registry entry and removes zombies whose port is unreachable; live daemons are unaffected.",
      examples: "hwb daemon prune",
    },
    create: {
      summary: "Create an empty board offline; fails if the board directory already exists",
      usage:
        "create --path <board-dir> [--chunk-width <world-units>] [--chunk-height <world-units>] [--source <identity>] [--json]",
      description:
        "Creates a board offline without a daemon. chunk-width / chunk-height are the chunk edges (storage and load granularity, default 1024); a board has no size of its own and the world is infinite. Chunk edges determine the on-disk chunk grid and cannot change after creation.",
      flag: {
        path: "Board directory (~ expansion supported)",
        "chunk-width": "Chunk width in world units (default 1024)",
        "chunk-height": "Chunk height in world units (default 1024)",
      },
      examples: "hwb create --path ~/boards/a --chunk-width 1024 --chunk-height 1024",
    },
    export: {
      summary: "Export a board as .hwb (flat zip, without runtime markers such as .owner.json)",
      usage: "export --path <board-dir> --out <file.hwb> [--json]",
      description:
        "Offline read, no daemon needed; safe even while a daemon holds the board. board.json sits at the zip root; objects/trash/hit/chunks are packed as-is.",
      flag: {
        path: "Board directory (~ expansion supported)",
        out: "Output .hwb file path",
      },
      examples: "hwb export --path ~/boards/a --out backup.hwb",
    },
    import: {
      summary: "Import a .hwb as a board (format version checked; target must be empty or absent)",
      usage: "import <file.hwb> --path <board-dir> [--json]",
      description:
        "Offline board creation, no daemon needed. Verifies board.json exists in the zip and its formatVersion matches the current version, then unpacks flat; the result can be held by daemon start.",
      flag: { path: "Target board directory (must be empty or absent)" },
      examples: "hwb import backup.hwb --path ~/boards/b",
    },
    render: {
      summary: "Render the board to an image offline (PNG/JPEG/WebP)",
      usage:
        "render (--path <board-dir> | --daemon <name>) --rect x,y,w,h --out <image-file|-> [--zoom Z] [--background <color>] [--format png|jpeg|webp] [--quality N] [--json]",
      description:
        "Reads committed static content offline and renders the given world rectangle at a zoom. Output size is ceil(rect.width*zoom) × ceil(rect.height*zoom), max 8192 per side; GUI AOM selections and uncommitted state are not included. --out - writes the image binary to stdout.",
      flag: {
        path: "Board directory (~ expansion supported)",
        daemon: "Locate the board via a registry daemon name (read-only; daemon need not be alive)",
        rect: "World rectangle x,y,w,h (width and height must be positive)",
        zoom: "Zoom factor (default 1)",
        out: "Output image file; - for stdout",
        background: "Background color (default #ffffff) or transparent; JPEG does not support transparency",
        format: "png/jpeg/webp; inferred from the --out extension when omitted",
        quality: "JPEG/WebP quality 1–100 (default 90; ignored for PNG)",
      },
      examples: `hwb render --path ~/boards/a --rect 0,0,1000,800 --out board.png
hwb render --daemon board1 --rect 0,0,1000,800 --zoom 2 --out board.png
hwb render --path ~/boards/a --rect 0,0,1000,800 --out board.jpg --format jpeg --quality 90`,
    },
    info: {
      summary: "Print board metadata, history digest, and local cursors",
      usage: "info [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Prints board config, record count, historyHash, groupId, the current JoinCursor/writeParentIds, and object/trash counts. Active operation ids in the current view printed by history tree can be explicit undo targets.",
      examples: "hwb info --daemon board1\nhwb info --path ~/boards/a --json",
    },
    list: {
      summary: "List active and trash objects, with type filtering and paging",
      usage:
        "list [--type <type>] [--limit N] [--offset N] [--trash] [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Lists active objects (id, type) and trash entries. --type shows only that type and hides trash; --limit/--offset apply to active objects; --trash shows trash only.",
      flag: {
        type: "Only active objects of this type",
        limit: "Maximum active objects to show (positive integer)",
        offset: "Active objects to skip (non-negative integer)",
        trash: "Show trash entries only",
      },
      examples: "hwb list --daemon board1\nhwb list --daemon board1 --type StrokeObject --limit 20",
    },
    show: {
      summary: "Print one or more objects' serialized data",
      usage: "show <object-id...> [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Prints the full serialized data of the given objects (default mode adds id/type headers). A single object keeps the original JSON shape; multiple objects produce an array under --json.",
      examples: "hwb show cli/1 --daemon board1\nhwb show cli/1 cli/2 --daemon board1 --json",
    },
    inspect: {
      summary: "Print object diagnostics",
      usage:
        "inspect (<object-id...> | --all) [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Prints the runtime state of one or more objects: AOM membership, load count, covered chunks and geometry snapshot. --all inspects every active object. show reports document content; inspect reports how the object sits on the board.",
      flag: { all: "Inspect every active object (either/or with object ids)" },
      examples: "hwb inspect cli/1 cli/2 --daemon board1\nhwb inspect --all --daemon board1",
    },
    find: {
      summary: "Find objects hit by a point or rectangle",
      usage:
        "find (--point x,y | --rect x,y,w,h) [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Runs board hit testing and returns intersecting object ids and types; --point and --rect are mutually exclusive.",
      flag: {
        point: "Point query in world coordinates",
        rect: "Rectangle query (top-left, width, height) in world coordinates",
      },
      examples: "hwb find --point 10,10 --daemon board1\nhwb find --rect 0,0,100,100 --daemon board1",
    },
    stats: {
      summary: "Print object, operation and history statistics",
      usage: "stats [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Summarizes board config, object type distribution, trash count, operation totals, and operation source/type distribution.",
      examples: "hwb stats --daemon board1",
    },
    status: {
      summary: "Summarize board, owner claim and daemon registry state",
      usage: "status (--daemon <name> | --path <board-dir>) [--json]",
      description:
        "Reads board.json, .owner.json and the registry without opening a board session; useful for diagnostics, showing owner/daemon liveness, mode, port and reference count.",
      examples: "hwb status --daemon board1\nhwb status --path ~/boards/a --json",
    },
    ops: {
      summary: "Print operation record details",
      usage: "ops [--source <source>] [--type <type>] [--limit N] [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Prints operation records (id/type/source/time/parentIds, ...) newest first, with optional source/type filters and a limit.",
      flag: {
        source: "Only records from this source (here --source acts as a filter)",
        type: "Only records of this type (e.g. add-object)",
        limit: "Maximum number of records to print (positive integer)",
      },
      examples: "hwb ops --daemon board1 --limit 10\nhwb ops --path ~/boards/a --source cli",
    },
    historyTree: {
      summary: "Print the shared history DAG (groups, view, write cursor and undo state)",
      usage: "history tree [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "The current group's real view/write frontier is marked [view]/[write]; nodes in other groups show [group: groupId]; nodes outside the current view show [not in current view]; only whiteboard operations undone inside the current view show [undone]. Redoable Undo records are printed at the end.",
      examples: "hwb history tree --daemon board1",
    },
    historyGraph: {
      summary: "Print the shared history DAG as a lazygit-like character graph (branches and merges)",
      usage: "history graph [--tui] [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Newest version on top; the left side shows the branch structure, the right side shows id, type, source and status marks. Node glyphs: ○ regular version, ◎ multi-parent merge version; whiteboard operations undone inside the current view are marked [undone]; view/write frontier is marked [view]/[write]. On merge rows parents are ordered by age: the older branch continues straight on the left, the newer one branches off to the right. Terminals that support them (kitty/ghostty) get smooth branch glyphs automatically; HWB_GRAPH_SYMBOLS=box|branch forces a symbol set. Redoable Undo records are printed at the end. With --tui it opens an interactive terminal view: live refresh on a timer, keyboard and mouse-wheel scrolling, q to quit.",
      flag: {
        tui: "Interactive terminal view: live refresh; scroll with arrows/jk, PgUp/PgDn, Home/End and the mouse wheel; q quits",
      },
      examples: `hwb history graph --daemon board1
hwb history graph --tui --daemon board1`,
    },
    choices: {
      summary: "List all choice buffers with member status",
      usage: "choices [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "In daemon mode the AOM registry is authoritative (resident members are marked active); choices in the buffer not yet restored (untouched since a daemon restart) are marked active:false.",
      examples: "hwb choices --daemon board1",
    },
    history: {
      summary: "Navigate the shared history DAG (indented tree / character graph / preview / new group / merge / restore / groups / diff)",
      usage: "history <subcommand> <args...> [--daemon <name> | --path <board-dir>]",
      description:
        "Navigates versions on the shared history DAG: tree prints the indented history, graph prints the lazygit-like character graph, preview enters a read-only preview, back leaves it, fork creates a new collaboration group from a version and joins it (--detach creates an independent group without migrating followers and is also the way to leave the current group), merge explicitly merges versions, restore appends a baseline at the current write position, groups lists collaboration groups, join follows a group along its deterministic successor chain (--exact pins the named group), status reports the current group, heads and preview state, and diff compares object state between versions. Version ids appear in history tree output or in history tree --json versions. preview/back/join are view state inside the owner process and need --daemon or a --path with a live owner; an autonomous file session loses the state on exit.",
      subcommands:
        "tree (indented history) / graph (character graph) / preview (read-only preview) / back (leave preview) / fork (new collaboration group; --detach for an independent group, also the way to leave the current group) / merge (explicit merge) / restore (restore baseline) / groups (list groups) / join (follow a group; --exact pins it) / status (view state) / diff (version diff); use hwb help history <subcommand> for details",
    },
    historyPreview: {
      summary: "Enter a read-only preview of a history version (owner session state)",
      usage:
        "history preview <version-id> [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Shows the target version through a separate read-only core; writes no log, does not change the current group or write frontier, and write commands are rejected while previewing. The preview lives in the owner process and is queryable by subsequent read commands; leave it with history back.",
      examples: `hwb history preview cli/op-1 --daemon board1
hwb list --daemon board1
hwb history back --daemon board1`,
    },
    historyBack: {
      summary: "Leave the history preview and return to the current write view",
      usage: "history back [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Closes the read-only preview and restores the view cursor to the current write frontier; it does not rejoin a group and creates no record.",
      examples: "hwb history back --daemon board1",
    },
    historyFork: {
      summary: "Automatically create and switch to a new collaboration group from a history version (--detach for an independent group)",
      usage:
        "history fork [version-id] [--detach] [--verbose] [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description:
        "Writes a branch-group control record, automatically creates a new collaboration group (id derived as group:<branch-record-id>) and switches this end to it; subsequent writes continue from the target version. This is the only way to leave the current group — there is no ungrouped state. By default originGroupId is the current group, so origin followers migrate to the new group along the successor chain; with --detach originGroupId is null and followers do not migrate. Omitting the version is only allowed with --detach and uses the unique current write version (the built-in initial version @init on an empty board); merge a multi-parent frontier first.",
      flag: {
        detach: "Also auto-creates and switches to a new group, but with originGroupId null; origin followers do not migrate",
      },
      examples: `hwb history fork cli/op-1 --daemon board1
hwb history fork --detach --daemon board1`,
    },
    historyMerge: {
      summary: "Explicitly merge the current write frontier with given versions into one history version",
      usage:
        "history merge <version-id...> [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description:
        "Writes a real merge-version whose parents are the union of the current writeParentIds and the given versions; it does not change the followed group. Ordinary concurrent writes and Joins do not create merge-version records. Leave preview first with history back.",
      examples: "hwb history merge cli/op-2 --daemon board1",
    },
    completion: {
      summary: "Print a bash/zsh/fish completion script",
      usage: "completion <bash|zsh|fish>",
      description:
        "Generates a completion script from the command spec, covering top-level commands, daemon/history subcommands, and common flags.",
      examples: "hwb completion bash > ~/.hwb-completion.bash\nhwb completion fish > ~/.config/fish/completions/hwb.fish",
    },
    help: {
      summary: "Print the overview or detailed help for a topic",
      usage: "help [<topic>] [--json]",
      description:
        "Without a topic, prints the command overview. With a topic, prints that command's usage, positionals, flags, global flags, environment variables, exit status, examples, and related commands. Equivalent forms: hwb help <topic>, hwb <command> --help, and hwb --help <command>; --json prints structured help.",
      examples: `hwb help
hwb help add
hwb --help history merge
hwb help --json daemon start`,
    },
    historyRestore: {
      summary: "Append a restore baseline at the current write position (original operations are kept)",
      usage:
        "history restore <version-id> [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description:
        "Appends the target version's state as a baseline at the current write position; original operations remain queryable, late operations older than the baseline may be masked, and operations newer than the baseline still apply.",
      examples: "hwb history restore cli/op-1 --daemon board1",
    },
    historyGroups: {
      summary: "List all follow groups and their real version frontiers",
      usage:
        "history groups [--verbose] [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Lists every collaboration group derived from the log; the current group is marked [current], with each group's heads and origin group.",
      examples: "hwb history groups --daemon board1",
    },
    historyJoin: {
      summary: "Follow a collaboration group (--exact pins it without replaying successors)",
      usage:
        "history join <group-id> [--exact] [--verbose] [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "By default, follows the deterministic successor chain to the latest group on that line and materializes the view; with --exact, joins the named group exactly without replaying existing successors. Requires a live owner session (--daemon or a --path with a holding owner).",
      flag: {
        exact: "Join the named group exactly without following successors",
      },
      examples: `hwb history join group:cli/op-3 --daemon board1
hwb history join main --exact --daemon board1`,
    },
    historyStatus: {
      summary: "Show the current group, heads, write position and preview state",
      usage:
        "history status [--verbose] [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Read-only query of the current group, its heads, the local write frontier, and whether the session is previewing (including the preview version id); changes no view state.",
      examples: "hwb history status --daemon board1",
    },
    historyDiff: {
      summary: "Compare object state between two history versions",
      usage:
        "history diff <version-id> [<target-version-id>] [--daemon <name> | --path <board-dir>] [--json]",
      description:
        "Uses the current write frontier when the target version is omitted; a multi-parent frontier requires an explicit target. Outputs + added / - removed / ~ changed.",
      examples: "hwb history diff cli/op-1 cli/op-2 --daemon board1",
    },
    add: {
      summary: "Create and commit objects (batch file and dry-run supported)",
      usage:
        "add (--type <type> [--data '<json>'|\"@file\"|\"-\"] | --file <json-file|->) [--property '<json>'] [--position x,y] [--transform a,b,c,d] [--dry-run] [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description:
        "Creates and commits objects, printing the new id(s) (one per line, for script capture). --type takes a registry type name (StrokeObject/CircleObject/EllipseObject/PolygonObject). --data accepts lenient JSON, @file, or - for stdin; --file reads an object array (or {objects:[...]}) for batch creation, with - for stdin; --dry-run validates and prints the plan without writing.",
      flag: {
        type: "Object type name (e.g. StrokeObject)",
        data: "Geometry data JSON, @file, or - for stdin",
        file: "Batch object file: an array or {objects:[...]}; - means stdin",
        property: "Style property JSON (color/width, e.g. '{color: #f00, width: 3}')",
        position: "Initial position (default 0,0)",
        transform: "Initial transform matrix a,b,c,d (identity by default)",
        "dry-run": "Validate and print the plan without writing",
      },
      examples: `hwb add --daemon board1 --type StrokeObject --data '{"points":[{"x":1,"y":1},{"x":100,"y":100}]}'
hwb add --daemon board1 --type CircleObject --data '{"radius":20}' --transform 2,0,0,2
hwb add --daemon board1 --type StrokeObject --data @stroke.json --property '{color: #f00, width: 3}'
hwb add --daemon board1 --file objects.json
echo '[{"type":"CircleObject","data":{"radius":20}}]' | hwb add --daemon board1 --file -`,
    },
    batch: {
      summary: "Run a JSON operation list in one session",
      usage:
        "batch --file <json-file|-> [--dry-run] [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description:
        "The file is an array or {operations:[...]} supporting add/delete/undo/redo/modify; execution stops at the first error and reports the operation index. modify targets in a choice are rejected; unchoose first. --file - reads stdin, and --dry-run validates and prints the plan without writing.",
      flag: {
        file: "Operation file (- for stdin)",
        "dry-run": "Validate and print the plan without writing",
      },
      examples: `hwb batch --daemon board1 --file ops.json
echo '[{"op":"add","type":"CircleObject","data":{"radius":20}}]' | hwb batch --daemon board1 --file -`,
    },
    delete: {
      summary: "Delete objects (undoable)",
      usage:
        "delete <object-id...> [--dry-run] [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description:
        "Moves objects to trash; recoverable via undo. --dry-run prints the plan only.",
      flag: { "dry-run": "Print the plan without writing" },
      examples: "hwb delete cli/1 cli/2 --daemon board1",
    },
    undo: {
      summary: "Undo; with an operation id, undo that operation, otherwise undo this end's most recent operation",
      usage: "undo [<op-id>] [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description:
        "Without an operation id, undoes only this end's (--source identity) most recent operation; with an id, undoes that operation (ids are listed in info's chain). Identity changes across daemon restarts, so undoing historical operations requires an explicit id.",
      examples: "hwb undo --daemon board1\nhwb undo cli/op-3 --daemon board1",
    },
    redo: {
      summary: "Redo one step",
      usage: "redo [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description: "Redoes this end's most recent undo.",
      examples: "hwb redo --daemon board1",
    },
    choose: {
      summary: "Choose objects into a named choice",
      usage: "choose <object-id...> --choice <name> [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description:
        "Named selection (an object belongs to at most one choice at a time; choosing into a new choice removes it from the old one). Choice names must be non-empty, contain no /, and not start with ~.",
      flag: { choice: "Choice name" },
      examples: "hwb choose cli/1 cli/2 --choice batch --daemon board1",
    },
    unchoose: {
      summary: "Commit or discard a choice",
      usage: "unchoose <name> (--apply|--discard) [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description:
        "Ends a choice: --apply commits resident modifications via commitObjects (modifications and de-selection fold into one aggregate node); --discard discards them. Exactly one of the two flags is required.",
      flag: {
        apply: "Commit modifications",
        discard: "Discard modifications",
      },
      examples: "hwb unchoose batch --apply --daemon board1",
    },
    modify: {
      summary: "Modify a single object or choice members (dry-run supported)",
      usage:
        "modify (<object-id> | --choice <name>) <modify flags> [--dry-run] [--daemon <name> | --path <board-dir>] [--autonomous] [--source <identity>] [--json]",
      description:
        "An unselected single object is modified via an automatic choose→modify→commit chain, one atomic record; an object already in a choice follows that choice's semantics. Choice deltas are converted per member; in daemon mode modifications stay resident in the AOM until unchoose --apply commits them at once. Absolute flags (--position/--transform/--property/--data) are allowed only for single-member choices; --dry-run computes and prints the patch only.",
      flag: {
        choice: "Modify all members of this choice (either/or with an object id)",
        "dry-run": "Compute and print the patch without writing",
      },
      examples: `hwb modify cli/1 --displacement 10,20 --daemon board1
hwb modify --choice batch --transform-delta 2,0,0,2 --daemon board1
hwb unchoose batch --apply --daemon board1`,
    },
  },

  // 错误消息
  err: {
    boardPathMissing: "Board directory path is required.",
    boardNotFound: "Board directory does not exist or is not a board: {path}",
    boardNotFoundWithHint:
      "Board directory does not exist or is not a board: {path} (create it first with hwb create --path {boardDir}).",
    boardExists: "Board already exists: {path}",
    invalidDaemonName: "Invalid daemon name: {name} (letters/digits/.-_ only).",
    daemonHoldsOtherBoard:
      "daemon {name} already holds board directory {path}; one name can only point to one board.",
    daemonConnectFailed: "Failed to connect to daemon {name} (port {port}).",
    daemonAlreadyRunning:
      "daemon {name} is already running (board {path}, port {port}).",
    boardOccupied: "A daemon is already running for this board directory (port {port}).",
    boardOccupiedByDaemon:
      "A daemon is already running for this board directory (port {port}, identity {source}).",
    invalidResidentChunks: "Resident chunk count must be a positive integer.",
    daemonStartTimeout: "daemon {name} start timed out (not ready within {ms}ms).",
    daemonNotRunning: "daemon {name} is not running.",
    daemonNotRegistered: "daemon {name} is not running (no registry entry).",
    daemonStoppedUnreachable: "daemon {name} has stopped (port {port} unreachable).",
    ownerLockContention: "Board claim lock contention failed (still held after stale lock reclamation).",
    ownerLockHeld: "Another process (pid {pid}) is claiming this board directory; try again later.",
    boardOwnedByOther: "The board is claimed by another owner; CLI cannot write directly.",
    boardClaimedBy:
      "The board directory is already claimed by {source} (owner {ownerId}, pid {pid}).",
    boardClaimedByOtherOwner:
      "The board directory is claimed by another owner (pid {pid}, identity {source}).",
    invalidOwnerClaim: "Invalid owner claim.",
    ownerRpcConnectFailed: "Cannot connect to the GUI owner RPC (port unreachable or token authentication failed).",
    ownerUnavailable: "The board directory owner is no longer available.",
    daemonStopNeedName: "daemon stop requires --name {name}.",
    daemonReleaseNeedName: "daemon release requires --name {name}.",
    daemonRestartNeedName: "daemon restart requires --name {name}.",
    daemonLogsNeedName: "daemon logs requires --name {name}.",
    daemonStatsNeedName: "daemon stats requires --name {name}.",
    daemonLogsFollowJson:
      "daemon logs cannot use --follow together with --json.",
    daemonLogNotFound: "Log for daemon {name} not found: {file}",
    daemonForegroundExit:
      "daemon {name} foreground process exited (code {code}).",
    daemonStopTimeout: "Timed out waiting for daemon {name} shutdown confirmation (registry entry still present).",
    daemonExitTimeout: "Timed out waiting for daemon {name} exit confirmation (registry entry still present).",
    daemonUnavailable: "daemon {name} unavailable: no registry entry or port unreachable.",
    daemonUnavailableWithHint:
      "daemon {name} unavailable: no registry entry or port unreachable; start it first with hwb daemon start --name {name} --path {boardDir}.",
    daemonShuttingDown: "daemon is shutting down.",
    unknownRoute: "Unknown route: {route}",
    unknownDaemonSub: "Unknown daemon subcommand: {sub} (supported: start/release/stop/status).",
    unknownCommand: "Unknown command: {command}",
    unknownHelpTopic: "Unknown help topic: {topic} (see all commands with hwb help).",
    daemonPathConflict: "--daemon and --path are mutually exclusive; pick one.",
    missingTargetRead: "Missing target: read commands take --daemon {name} or --path {boardDir}.",
    missingTargetWrite:
      "Write command {command} requires --daemon {name} or --path {boardDir} to address a target.",
    notAZip: "Cannot open .hwb file: {file} (not a valid zip)",
    invalidBoardPackage: "Not a valid board package: {file} (zip is missing {metaFile})",
    unsafeZipEntry: "Board package contains an unsafe path: {file} (entry {entry})",
    packageMetaCorrupt: "Board package metadata corrupt: {file} ({metaFile} is not valid JSON)",
    formatVersionMismatch:
      "Board package format version incompatible: {file} (package has {found}, current supports {supported})",
    targetDirNotEmpty: "Target directory is not empty: {path} (import requires an empty or non-existent directory)",
    invalidJson:
      "{flag} is not valid JSON: {message} (for complex data use standard JSON or {flag} @file)",
    addNeedData: "add requires --data (use --data '<json>', --data @file, or --data -).",
    addNeedType: "add requires --type.",
    addFileConflict:
      "add --file cannot be combined with --type/--data/--position/--property/--transform/--transform-delta.",
    addFileShape: "add --file requires an object array or {objects: [...]}.",
    addSpecInvalid: "add --file item {index} is not a valid object spec.",
    addPropsInvalid: "{subject} object props must be a JSON object.",
    addDataMustBeObject: "{subject} data must be a JSON object ({...}).",
    addPropertyMustBeObject:
      "{subject} property must be a JSON object ({...}).",
    addPositionInvalid:
      "{subject} position must be {x:number,y:number}.",
    addTransformInvalid:
      "{subject} transform must be {a,b,c,d} with finite values.",
    addPointsInvalid:
      "{subject} {type}.data.points must be a non-empty array of {x:number,y:number} finite points.",
    addRadiusInvalid:
      "{subject} CircleObject.data.radius must be a number greater than 0.",
    addAxesInvalid:
      "{subject} EllipseObject.data.radiusX / radiusY must be numbers greater than 0.",
    addTransformDeltaUnsupported:
      "{subject} does not accept transform-delta; use --transform for the initial transform, and modify --transform-delta for incremental changes.",
    unknownObjectType: "Unknown object type: {type} (supported: {types}).",
    batchNeedFile: "batch requires --file (use --file - to read stdin).",
    batchFileShape:
      "batch --file requires an operation array or {operations: [...]}.",
    batchOpInvalid: "batch item {index} is not a valid operation.",
    batchDeleteNeedIds:
      "batch item {index} delete requires a non-empty ids array.",
    batchModifyNeedObject: "batch item {index} modify requires objectId.",
    batchModifyNeedFields:
      "batch item {index} modify requires at least one modification field.",
    batchUnknownOp: "batch item {index} has unknown op: {op}",
    batchModifyChoice:
      "batch item {index} modify target {id} belongs to choice {choice}; unchoose it first or use modify --choice.",
    batchFailed: "batch item {index} {op} failed: {message}",
    exportNeedOut: "export requires --out {file}.",
    importNeedFile: "import requires a .hwb file path.",
    renderNeedTarget: "render requires --path {boardDir} or --daemon {name}.",
    renderNeedOut: "render requires --out <image-file|->.",
    renderNeedRect: "render requires --rect x,y,w,h.",
    renderInvalidRect: "Invalid rect: {value} (expected x,y,w,h with positive width/height).",
    renderInvalidZoom: "Invalid zoom: {value} (expected a positive number).",
    renderInvalidQuality: "Invalid quality: {value} (expected an integer from 1 to 100).",
    renderInvalidFormat: "Invalid format: {value} (supported: png/jpeg/webp).",
    renderInvalidBackground: "Invalid background: {value}.",
    renderSizeTooLarge:
      "Render size too large: {width}×{height} (max {max} per side).",
    renderTransparentJpeg: "JPEG does not support a transparent background.",
    renderStdoutJsonConflict:
      "--out - cannot be combined with --json (stdout must contain only image bytes).",
    renderDependency: "Cannot load @napi-rs/canvas: {message}",
    showNeedId: "show requires at least one object id.",
    inspectNeedId: "inspect requires at least one object id.",
    inspectAllOrIds: "inspect takes either --all or object ids, not both.",
    findNeedRange: "find requires exactly one of --point or --rect.",
    statusNeedTarget: "status requires --daemon {name} or --path {boardDir}.",
    objectNotFound: "Object not found: {ids}",
    deleteNeedIds: "delete requires at least one object id.",
    chooseNeedIds: "choose requires at least one object id.",
    invalidLimit: "Invalid limit: {limit} (expected a positive integer)",
    invalidInteger: "Invalid {name}: {value} (expected an integer >= {min})",
    invalidPair: 'Invalid {name}: {text} (expected "x,y")',
    invalidMatrix: 'Invalid {name}: {text} (expected "a,b,c,d")',
    invalidRect: 'Invalid {name}: {text} (expected "x,y,w,h" with non-negative width/height)',
    modifyNeedFlag:
      "modify requires at least one modify flag (--displacement/--transform-delta/--position/--transform/--property/--data).",
    choiceNotFound: "Choice not found: {name}",
    chooseNeedChoice: "choose requires --choice {choice}.",
    invalidChoiceName:
      'Invalid choice name: {name} (must be non-empty, contain no "/", and not start with "~").',
    unchooseNeedName: "unchoose requires a choice name.",
    unchooseNeedFlag: "unchoose requires exactly one of --apply or --discard.",
    modifyNeedTarget: "modify requires an object id or --choice {choice}.",
    choiceFullPatchMulti:
      "choice {name} has {count} objects; absolute modification (--position/--transform/--property/--data) is only allowed for single-object choices; use delta flags (--displacement/--transform-delta).",
    historyNeedSub:
      "history requires a subcommand (preview/back/fork/merge/restore/groups/join/status/diff).",
    unknownHistorySub:
      "Unknown history subcommand: {sub} (supported: preview/back/fork/merge/restore/groups/join/status/diff).",
    historyNeedVersion:
      "history {sub} requires a version id (see versions in history tree --json).",
    historyNeedGroup:
      "history {sub} requires a group id (see history groups).",
    historyDiffNeedTarget:
      "The current write frontier has multiple parents; specify the target version explicitly for history diff.",
    historyMergeNeedVersions: "history merge requires at least one version id.",
    graphTuiNotTty: "history graph --tui requires an interactive terminal (both stdin and stdout must be TTY).",
    graphTuiJson: "--tui and --json cannot be used together.",
    historyVersionNotFound: "History version not found: {ids}",
    historyViewNeedsOwner:
      "history preview/back/join requires a live owner session (--daemon or --path with a holding owner); an autonomous file session loses view state on exit. Start one with hwb daemon start --name <name> --path <board-dir>, or hold the board in the GUI.",
    autonomousRequired:
      "The board has no live owner. Start one with hwb daemon start --name {name} --path {boardDir}, or pass --autonomous for single-writer offline shard writes.",
    autonomousWithDaemon:
      "--autonomous only applies to --path write commands and cannot be combined with --daemon.",
    historyMergeWhilePreviewing:
      "history merge cannot run while previewing; run history back first.",
    completionNeedShell: "completion requires a shell (bash/zsh/fish).",
    unknownShell: "Unknown shell: {shell} (supported: bash/zsh/fish).",
  },

  // 状态与确认输出
  out: {
    daemonRefUp: "daemon {name} reference +1 (now {refCount}).",
    daemonRefDown: "daemon {name} reference -1 (now {refCount}).",
    daemonStarted:
      "daemon {name} started (background): {path} (port {port}, identity {source})",
    daemonRestarted:
      "daemon {name} restarted (background): {path} (port {port}, identity {source})",
    daemonLogFile: "Log: {file}",
    daemonForeground: "daemon {name} running in foreground: {path} (log {log})",
    daemonPruneNone: "(no zombie daemon entries)",
    daemonPruned: "Pruned zombie daemons: {names}",
    daemonStatsLine:
      "daemon {name} ({mode}, port {port}, refs {refCount}, pid {pid})",
    daemonStatsResidency:
      "Residency: FULL chunks {full}/{budget}, resident objects {objects}, pinned chunks {pinned}",
    daemonStatsNoResidency: "Residency: proxy mode holds no board",
    daemonStopped: "daemon {name} stopped.",
    daemonExited: "daemon {name} exited.",
    noDaemons: "(no daemons)",
    daemonStatusLine:
      "{name}  {status}  mode: {mode}  refs: {refCount}  board: {path}  port: {port}  identity: {source}  started: {startedAt}",
    statusAlive: "running",
    statusZombie: "stopped (zombie entry)",
    exported: "Exported: {file}",
    imported: "Imported: {path}",
    rendered: "Rendered: {file} ({width}×{height}, {format})",
    boardCreated: "Board created: {path}",
    infoBoardConfig: "Board config: {config}",
    infoConfigUnset: "unset",
    infoRecords: "Records: {records} (history {historyHash})",
    infoCursor: "Group: {group}; JoinCursor: {view}; writeParentIds: {write}",
    infoCursorNone: "none",
    infoObjects: "Objects: {objects} (trash: {trash})",
    listObjects: "Objects:",
    listTrash: "trash:",
    emptyBoard: "(empty board)",
    findNone: "(no matching objects)",
    statsBoard: "Board config: {config}",
    statsObjects: "Objects: {total} (trash: {trash})",
    statsObjectTypes: "Object types:",
    statsOperations: "Operations: {total} records ({records} entries, history {historyHash})",
    statsOperationSources: "Operation sources:",
    statsOperationTypes: "Operation types:",
    statusBoard: "Board: {path} ({state})",
    statusConfig: "Config: {config}",
    statusExists: "exists",
    statusMissing: "missing",
    statusOwner: "owner: {source} ({kind}, port {port}, pid {pid}, {state})",
    statusNoOwner: "owner: none",
    statusDaemon: "daemon: {name} ({mode}, port {port}, refs {refCount}, {state})",
    statusNoDaemon: "daemon: none",
    deleted: "deleted: {ids}",
    addDryRun: "add dry-run: {type} @ {position} (not written)",
    addFileDryRun: "add dry-run: {count} objects (not written)",
    deleteDryRun: "delete dry-run: {ids} (not written)",
    modifyDryRun: "modify dry-run: {id} (not written)",
    modifyDryRunChoice:
      "modify dry-run: choice {name} with {count} members (not written)",
    batchDryRun: "batch dry-run: {count} operations (not written)",
    batchLine: "[{index}] {op} {detail}",
    undoOk: "undo ok (undid {id})",
    undoNone: "undo: nothing to undo",
    undoNotActive: "({id} is not an active operation that can be undone)",
    undoNoLocal: "(no local operations)",
    redoOk: "redo ok (redid {id})",
    redoNone: "redo: no recent undo to redo",
    opsParent: "(parents {id})",
    graphGroup: "group: {name}",
    graphGroupHead: "group: {name} (head)",
    graphMembers: "members: {names}",
    graphTuiHint: "↑↓/jk scroll · PgUp/PgDn page · Home/End jump · q quit",
    treeCursor: "Group: {group}; JoinCursor: {view}; writeParentIds: {write}",
    treeView: "view",
    treeWrite: "write",
    treeUndone: "undone",
    treeNotInView: "not in current view",
    treeGroup: "group: {group}",
    redoStack: "Redo stack: {ids}",
    historyNoGroups: "(no follow groups)",
    historyGroupCurrent: "[current]",
    historyGroupHeads: "heads=[{ids}]",
    historyGroupOrigin: "origin={id}",
    historyJoinOk: "history {action} ok (group {groupId}, view {view})",
    historyStatusGroup: "Group: {group}",
    historyStatusHeads: "heads: {ids}",
    historyStatusWrite: "write position: {ids}",
    historyStatusPreviewing: "preview: {state}",
    historyStatusPreviewingVersion: "yes (version {versionId})",
    historyStatusNo: "no",
    historyDiffHeader: "history diff ({from} → {to})",
    historyDiffNone: "(no object differences)",
    historyPreviewOk:
      "history preview ok (version {versionId}, stateHash {stateHash}, layerHash {layerHash})",
    historyBackOk: "history back ok (left preview)",
    historyForkOk:
      "history fork ok (branch {branchId}, group {groupId}, target version {targetVersionId})",
    historyForkDetachOk:
      "history fork --detach ok (branch {branchId}, group {groupId}, target version {targetVersionId})",
    historyMergeOk:
      "history merge ok (merge {mergeId}, parents {parentIds}, group {groupId})",
    historyRestoreOk:
      "history restore ok (restore {restoreId}, target version {targetVersionId})",
    chooseOk: "choose ok ({name}: {ids})",
    noChoice: "(no choices)",
    choiceHeader: "{name} ({count} members):",
    memberActive: "active",
    memberInactive: "active:false",
    memberMissing: "missing",
    unchooseOk: "unchoose ok ({name}, {action})",
    unchooseDropped: ", {count} objects no longer on the board",
    unchooseApplied: "applied",
    unchooseDiscarded: "discarded",
    modifyOkChain: "modify ok ({id}, supra chain)",
    modifyOkPending: "modify ok ({name}: {ids}, resident pending commit)",
    modifyOkCommitted: "modify ok ({name}: {ids}, committed)",
    daemonRelayConnected: "[daemon] relay connected: {relay} (room {room})",
    daemonRelayFallback:
      "[daemon] relay connection failed; running standalone and retrying every 3s",
    daemonRelayFailed:
      "[daemon] relay connection failed ({error}); running standalone and retrying every 3s",
    daemonHandover: "[daemon] GUI exited; took over board directory {path}",
    // start-daemon.js 进程内输出
    sdUsage:
      "Usage: node start-daemon.js --name <name> --path <board-dir> [--source identity] [--relay relay-url] [--board-id room] [--port port] [--log-file log] [--resident-chunks count]",
    sdStarted: "daemon {name} started: ws://127.0.0.1:{port}",
    sdBoardDir: "Board directory: {path}",
    sdIdentity: "Identity: {source}",
    sdRelay: "Relay: {relay} (room {room})",
    sdNoRelay: "Relay: not connected (standalone authoritative end)",
  },
};
