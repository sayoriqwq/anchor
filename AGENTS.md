# Anchor (v2)

人类注意力与责任控制面产品仓（主线 `main`，全局入口 `~/.local/share/sayori/anchor` 与 `~/.local/bin/anchor`）。

- **上游真源**：`North`（`~/.local/share/sayori/north/projects/anchor/{index,architecture,logbook,lifecycle,wake,surface}.md`、`runtime/protocol/index.md`、`domains/collaboration/`）。
- **核心定位**：`Captain (user) → Firstmate (工作区唯一常驻统筹) → Mate (工作区内 0..1 活跃 Track 受托协作者)`；单文件 WAL SQLite 账本 + UDS REST/SSE + 透明唤醒 + 可选 Herdr 空间壳。

## Effect TypeScript 4.1.7 约定

- 编写或重构 Effect 代码（含测试）前，阅读本仓 `node_modules/effect/AGENTS.md`；不确定的 API 以本仓 `node_modules/effect/dist/` 与 `@effect/*` 源码为准。
- 运行时生产依赖严格锁定为三个零原生编译包：`effect@4.1.7`、`@effect/platform-node@4.1.7`、`@effect/sql-sqlite-node@4.1.7`。不引入 ORM、`proper-lockfile`、`node-notifier`、`execa`、`commander`、`PersistedQueue` 替代 `wakes`、`PartitionedSemaphore` 替代每 Station 锁，亦不换 `effect/rpc`。
- **4 条必守实现护栏**：
  1. SSE 借用 `RcMap` 必须在流内部用 `Stream.unwrap(RcMap.get(...))`，严禁设有限 `RcMap.capacity` 或用 `RcMap.invalidate` 强切工作区。
  2. 单文件 `.anchor/anchor.sqlite`（WAL + `PRAGMA foreign_keys = ON` + `PRAGMA recursive_triggers = ON` + `decisions` 复合外键）使用 `SqliteClient.make` 复用共享 `Reactivity`；写事务内必须在事务上下文中显式调用模块函数 `Reactivity.invalidate`（禁外层预捕获服务引用），提交后资源归属与 `Sending` 登记经 `sql.afterCommit` 完成。
  3. 纯 JSON REST `HttpApiGroup`（供 Swift `OpenApi.fromApi` 生成）与 `/v1/events` SSE `HttpApiGroup` 物理拆分；工作区注册显式走 `POST /v1/workspaces/open`；TS 端 UDS 长连接用 `NodeHttpClient.layerNodeHttpOptions({ socketPath })`。
  4. Daemon/CLI 目录跨 macOS/Linux 统一采用 `UserDirectories.layerPlatform("linux")` + `ANCHOR_RUNTIME` 覆写（`tsconfig.effect.json` 保持 `unstableApiUsage: "off"`）。

## 5 层单向依赖、两条 Seam 与身份边界

- `scripts/check-boundaries.mjs` 同时校验源码与产物依赖图：`wire` -> `core` -> `{storage, wake}` -> `daemon`；`hosts/*` 仅允许依赖 `wire`，零导入存储与写内核（**Seam 1**，含 `dist/entry/{cli,pi/index,antigravity-bridge}.js`）。
- 宿主扩展面经 **Seam 2** 解耦：终端空间壳经窄端口 `TerminalSurface`（`src/hosts/surface/terminal.ts`），Herdr 关闭时零探测、零调用，官方 Herdr 插件清单在 `plugins/herdr/herdr-plugin.toml`（通过 `herdr plugin link` 接入，绝不擅改用户 `config.toml`）；App 伴生开会话经正交 `AppProvisionPort`，Antigravity App 经独立私有 `0600` UDS 反向 RPC 桥（`bridge.sock`，零污染 Seam 1 OpenAPI）连接官方零特权 Sidecar（`anchor config antigravity-bridge install`）。
- **Pi 独立边界与显式身份**：裸 `pi` 保持 100% 独立纯净（不自动抢 Firstmate 租约、不注入角色工具），仅按需响应 `/crew` 与 `/takeover`；只有 `anchor` / Daemon 显式带 `ANCHOR_*` 启动或主动 `/takeover` 才入站。CLI 缺身份默认只读（仅放行 `notice.emit`），严禁自动查库代填 `--gen`，非 TTY 管道拒绝 `Caller = Board` 写请求。
- Anchor 零读写工作区白盒文件与 Git；测试统一使用 `@effect/vitest`，严格隔离环境变量与临时目录，绝不触碰真实桌面或活跃 Herdr 窗口。
- 每次提交前完整跑通 `pnpm verify`（`check:boundaries` + `effect-tsgo` + `eslint --max-warnings 0` + `knip` + `build` + `check:boundaries --built` + `vitest`）。

## 当前落盘范围（Steps 1–6b 全落盘 + 跨 App 程序化开会话与唤醒）

- **已落地**：① 极简底座（Mate/Track 0..1 + WAL + UDS REST/SSE + `Sending` 认领）→ ② Firstmate 租约、`ask.*` / `followup.*`、`coord.*`、垂直 `wake.send`、派生 Inbox → ③ 静默 `decision.*` + 换班审计快照 + 预算注入 → ④ `deliver.*` 返工/豁免 + 四步 `track.retire` + `mate.end` → ⑤ 多宿主与出站（统一 `<anchor-wake>` 来源信封与持久化 `WakeAuthority`、Codex App 纯 UDS WebSocket JSON-RPC 开会话/设标题/投递、Antigravity App Seam 2 反向 RPC Sidecar 桥、`AgyCli`、纯内存 `Presence` & `NudgeBatch`、脱离 Pi 5 秒转后台长命令）→ ⑥a 人类包裹 CLI（`anchor` / `open` / `crew` / `home` / `config` / `init`）、统一中文 Crew TUI、Pi `/crew` + `/release` + `/takeover`、官方 Herdr 插件 → ⑥b 按需 `127.0.0.1` Bearer 回环、全局 `/v1/overview` + `/v1/events`、双向无感接管、原生 Swift 6.4 macOS 协同应用（`macos/`）。
- **明确移出协议**：`Focus` / `Branch`、`drift.*`、`mailbox_pull`、`Mate → Mate` 二层树。
