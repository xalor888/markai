# v0.2.199 — 前端包瘦身 36%，撤销落盘去掉 O(n²) 写放大，结构防劣化

这一版不新增功能，专门修三件长期影响速度和可维护性的事：前端启动包混入全部后台工具执行器、
批量操作时撤销快照反复全量落盘、以及测试与反证脚本因过慢而难以常跑。所有对用户可见的行为与
安全语义保持不变，由全量测试与 175 条反证用例共同守护。

## 前端启动更轻（-14.5% ~ -36.0%）

- `src/lib/ai/tools.ts`（3075 行）按领域拆为 `tools/context · read · crud · organize · cleanup ·
  memory · meta`，原 `tools.ts` 只留 215 行的工具注册表与 `executeTool` 调度，公共导出保持原样；
- UI 只需要的中文标签 `TOOL_META` 与写操作名单 `MUTATING_TOOLS` 抽到零依赖纯模块
  `tools/meta.ts`；`zod` 与全部 36 个工具执行器不再打进任何前端页面；
- 对外接口的纯存储读写抽到 `src/lib/external/store.ts`（不依赖 `executeTool`），设置页改从它读取
  配置与审计日志；`external/register.ts` 只在 Service Worker 内动态加载 `runtime`，闹钟监听仍在
  顶层同步注册；
- 与上一版同脚本对比页面启动静态依赖闭包：**popup 450.95 → 288.40 kB（-36.0%）**、
  **options 642.21 → 499.63 kB（-22.2%）**、**sidepanel 942.81 → 805.78 kB（-14.5%）**、
  **page 943.13 → 806.09 kB（-14.5%）**；四个页面启动依赖里均不再包含工具执行器。

## 撤销快照批量落盘（写放大 -96%）

- `src/lib/undo/recorder.ts` 原先 `PENDING_MAX_LAG_OPS = 2`（每多 2 条操作就绕过 250ms 窗口全量
  `structuredClone` 并写入），批量移动 2,000 条实测产生 **1,001 次** pending 落盘、累计序列化
  约 **74 MB JSON**，收尾等待排空 **1,921 ms**；
- 调为每 **50 条或 250 ms** 落一次后，同基准写盘降至 **41 次（-96%）**、序列化量降至
  **2.89 MB（-96%）**、收尾排空约 **56 ms**；
- 进程中途被回收时的最坏恢复滞后仍严格有界（50 条），恢复提示与 README 中的边界说明同步如实更新。

## 去重、测试提速与防劣化护栏

- `findNode`（3 处）、`rootLabel`（2 处）收敛到 `src/lib/bookmarks/tree.ts`；语义索引分片复用
  `local-embed.ts` 的 `hash32`，删除重复 FNV-1a 实现；
- `tests/agent.test.ts` 的 mock 改为与真实 Chrome 一致（只有 `getTree/getSubTree` 返回 `children`），
  5,000 节点一轮整理的 mock 耗时从 4,164 ms 降到约 600 ms；重试退避测试压缩真实墙钟等待但保留
  全部断言与回调时序；`agent.test.ts` 从约 60 秒降到约 44–54 秒，CI 从 2m18s 降到 1m28s；
- `scripts/falsify.mjs` 修复 13 条失效锚点，全部 175 条回滚锚点恢复精确唯一命中；
- 新增 `tests/refactor-boundaries.test.ts`（18 项）：禁止前端组件引入后台执行器、工具层依赖白名单
  与循环依赖检测、禁止重复实现 `findNode`/FNV-1a、拆分模块规模上限、反证锚点完整性常驻 CI；
- 新增 `tests/undo-pending-coalescing.test.ts`（3 项）：锁住批量落盘次数上界、慢写不覆盖新快照、
  进程中途被杀仍可恢复。

## 验证

- `npm run compile` 通过；`npm test` 23/23 个测试文件全过（含新增 2 个）；`npm run build` 通过；
- GitHub Actions CI（push main）全绿，类型检查 / 运行测试 / 构建全部通过，耗时 1m28s；
- 说明：本机无 Chrome for Testing 二进制，未跑真机 e2e 与 visual-audit。
