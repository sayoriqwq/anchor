# Anchor (v2)

人类注意力与责任控制面产品仓（重构分支 `feat/anchor-v2`）。

- **上游真源**：`North` 冻结基线 `main @ f8dd77e`（`~/.local/share/sayori/north/projects/anchor/index.md`、`runtime/protocol/index.md`、`domains/collaboration/`）。
- **本轮施工基线**：所属工作区 `task/anchor-v2/spec.md`（已吸收两轮独立审阅全部 P0/P1 收口）。
- **现役切仓红线**：`projects/sayori/anchor`（`main @ 60cd147`）与 `~/.local/bin/anchor` 仍在服役，验收并经 user 明确批准前严禁改动现役入口或归档旧仓。

## Effect TypeScript 4.1.7 约定

- 编写或重构 Effect 代码（含测试）前，完整阅读本仓 `node_modules/effect/AGENTS.md`；不确定的 API 以本仓 `node_modules/effect/dist/` 与 `@effect/*` 源码为准。
- 运行时生产依赖严格锁定为三个零原生编译包：`effect@4.1.7`、`@effect/platform-node@4.1.7`、`@effect/sql-sqlite-node@4.1.7`。不引入 ORM、`proper-lockfile`、`node-notifier`、`execa`、`commander`、`PersistedQueue` 替代 `wakes`、`PartitionedSemaphore` 替代每 Station 锁，亦不换 `effect/rpc`。
- **4 条必守实现护栏**：
  1. SSE 借用 `RcMap` 必须在流内部用 `Stream.unwrap(RcMap.get(...))`，严禁设有限 `RcMap.capacity` 或用 `RcMap.invalidate` 强切工作区。
  2. 单文件 `.anchor/anchor.sqlite`（WAL + `PRAGMA foreign_keys = ON` + `decisions` 复合外键）使用 `SqliteClient.make` 复用共享 `Reactivity`；写事务内必须在事务上下文中显式调用模块函数 `Reactivity.invalidate`（禁外层预捕获服务引用）。
  3. 纯 JSON REST `HttpApiGroup`（导出给 Swift `OpenApi.fromApi`）与 `/v1/events` SSE `HttpApiGroup` 物理拆分；TS 端 UDS 长连接用 `NodeHttpClient.layerNodeHttpOptions({ socketPath })`。
  4. Daemon/CLI 目录跨 macOS/Linux 统一采用 `UserDirectories.layerPlatform("linux")` + `ANCHOR_RUNTIME` 覆写（`tsconfig.effect.json` 保持 `unstableApiUsage: "off"`）。

## 5 层单向依赖与验证门禁

- `scripts/check-boundaries.mjs` 同时校验源码与产物单向依赖：`wire` -> `core` -> `{storage, wake}` -> `daemon`；`hosts/*` 仅允许依赖 `wire`，零导入存储与写内核（守卫 Seam 1）。
- Anchor 零读写 `tracks/{id}/` 文件、零调用 Git、零 UI、零 shell 进程托管；测试统一使用 `@effect/vitest`，严格隔离环境变量与临时 `HOME` / `XDG_*`，绝不触碰真实桌面或活跃 Herdr 窗口。
- 每次提交前完整跑通 `pnpm verify`（`check:boundaries` + `effect-tsgo` + `eslint --max-warnings 0` + `knip` + `build` + `check:boundaries --built` + `vitest`）。

## 6 步垂直施工顺序

1. **① 建 Track + Pi 首条指令 + 故障验收**：单文件 WAL、Wire UDS、`Sending` 认领与 Pi 去重；必验回执前断线重连不重注、换班后旧代次写入硬拒、新任接住未交接事实。
2. **② `Ask` 三入口结案与换班答复续接**：`/crew`、Firstmate、Mate 直答（窗口内直答不自唤醒）、`to=user` 锁 `judgedBy=user`、`unhandedAnswers`。
3. **③ `Decision` + 换班与 UTF-8 字节预算**：复合外键、默认静默 0 自唤醒、Handover 审计快照实际模型配置、UTF-8 字节预算 `buildContextPack`。
4. **④ 交卷 · 返工链 · 放弃豁免 · 四步撤除**：重交撤回恢复前序返工、`pending.cancel(waive_rework)` 单条放弃、仅 user 可 `Accepted`、`Kit ↔ Anchor(expectedRevision)` 四步版本化撤除。
5. **⑤ 接入 `AGY CLI`、`Codex App` 与 `Antigravity App`**：先用可弃线程实测 Codex 前台写锁，区分 `NeedsRelay` 与 `UnknownCheck`（留 `queueId` 禁重贴），同步升级 `Kit` Skill。
6. **⑥ 可选薄 `Herdr` 工作流插件与原生 Swift macOS 协同应用**：补齐 `herdr-plugin.toml`，按需开 `127.0.0.1` + `0600` 令牌与全局 `/v1/overview`。
