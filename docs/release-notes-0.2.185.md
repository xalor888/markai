# v0.2.185 — Agent 真实任务闭环、深整理合并落位、设置页可到达性

这一版不改变书签数据结构与配置格式；默认仍是「整理先进暂存区，确认后落位」。

## Agent：一次结构预览直接给出可提交的 deep plan

- `get_folder_content` 改用 `chrome.bookmarks.getSubTree`。真实 Chrome 的
  `bookmarks.get()` 不保证返回 `children`，旧实现因此把「AI 工具」这类大类读成
  `{"total":0}`；模型据此认定“没有子项”，转而逐个 `list_bookmarks` 扫 10 个子类。
- 大类满足「直接子项全是文件夹、且规模可控」时，结构预览附带一份按现有子分类
  归组的 `organizePlan`（`scope:"deep"`）。模型不必自己拼 190 条书签的映射，
  可直接校正错放项后一次提交；写入仍走暂存/确认/撤销。
- 结构过大时不再硬截 JSON，而是退成逐文件夹摘要（保留 id、标题、递归书签数），
  返回始终是合法 JSON。
- 历史工具结果新增可读摘要（结构预览、统计、文件夹清单、deep 整理的扫描规模），
  追问时不必重查一轮。

### 真实任务回归（1100 条书签 · 真模型 · 真 Chrome）

`scripts/agent-real-tasks.mjs` 在临时 profile 里造 1100 条书签（10 个 AI 子类、
每类 3 条错放、根层 60 条散书签、其他书签根 40 条、1000 条「稍后读」），
走扩展真实的 chat Port 执行两个任务并记录轮数/工具数/token/耗时：

| 任务 | 轮数 | 工具 | prompt (tok) | completion (tok) | 耗时 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| 整理我的书签（不指定文件夹） | 5 | 7 | 109,479 | 5,030 | 28.9s | 先看根分布 → 774 条「稍后读」按前缀分 10 类 → 暂存批次 |
| 整理 AI 工具（深度大类） | 3 | 4 | 31,753 | 2,076 | 12.8s | 一次结构预览 → `scope:"deep"`（30 条错放）→ 暂存批次 |

两个任务都真实完成了第二步：任务 1 应用暂存批次（分类落位、批次清空），
任务 2 放弃深整理批次后，190 条书签逐条回到各自原子文件夹（结构还原校验通过）。

复跑：

```bash
node scripts/agent-real-tasks.mjs
MARKAI_REAL_MODEL=opendesign/deepseek-v4-flash node scripts/agent-real-tasks.mjs
```

（脚本默认连本机 `127.0.0.1:3425` 的 OpenAI 兼容网关；可用
`MARKAI_REAL_BASE_URL` / `MARKAI_REAL_API_KEY` / `MARKAI_REAL_MODEL` 覆盖。
报告落在 `.output/real-tasks/latest.json`，不会读写用户真实书签。）

## 整理：深整理应用时合并同名分类

深整理的组名沿用用户现有子分类（大模型、图像生成…）。旧实现应用时把批次分类整体
`move` 过去，用户会得到「大模型」×2。现在目标里已有同名文件夹时，把批次分类里的
书签并进去、再删空壳；普通整理（新分类名）行为不变。

## UI：关闭四条已知 P2

- **compact 多选入口**：未选中的复选框从 `opacity-30` 提到 `opacity-70`，
  侧栏 430/360/300/260 下无需 hover 也能看见多选入口；
- **健康检查「去配置」**：不再依赖 `#api-key` 是否存在（provider 不需要 Key 时它不渲染）。
  改为先跳到「AI 服务」分区，再聚焦第一个真正为空的字段（Base URL / API Key / 模型），
  设置页加载完成后聚焦，且字段在视口内；
- **弹窗操作区**：对话框改为「标题固定 + 内容区滚动 + footer 固定」。
  880px 高视口里长列表不再把「关闭 / 应用 / 放弃」推出屏幕；
- **弹窗首屏密度**：整理记录的待确认方案卡保持在最前，操作区固定后无需滚到底
  才能确认；状态卡高度未再增加。

## 性能

| 测量 | 命令 | 结果 |
| --- | --- | --- |
| 3000 条列表取数 + 排序 | `npm run test:e2e`（9.5-big2） | 取数 13ms · 排序重渲染 24ms · longtask `[]`（**不含首屏 DOM 挂载**） |
| 3000 条列表首屏（补测） | 同上 · PerformanceObserver | longtask `133/243ms`，超过 200ms 预算；0.2.186 已加 800 行渲染帽（首屏 87ms） |
| 3000 条全库搜索 | `node scripts/measure-biglib.mjs 3000 3` | `search({})` 5–6ms/次 |
| 3000 条树遍历 | 同上 | flatten / collectFolders 均 <1ms/次 |
| 800 行树展开 | `npm run test:e2e`（9.5-big） | 21ms · 有「还有 N 项未显示」出口 |
| Agent 固定开销 | `npx tsx scripts/measure-agent-cost.ts` | 4,850 tok/轮（0.2.184 为 4,877） |
| 工具定义 | 同上 | 36 个 · 3,302 tok（与 0.2.184 持平） |

## 验证

| 项目 | 结果 |
| --- | --- |
| `npm run compile` | 通过 |
| `npm test` | 1138 项全过（agent 1,138；其余测试文件全过） |
| `npm run build` | 通过（manifest 0.2.185 / MV3） |
| `npm run test:e2e`（真实 Chrome 1255） | 216/216 |
| `node scripts/visual-audit.mjs` | 17/17 张截图落盘 |
| `node scripts/a11y-audit.mjs` | 5/5 页面通过 |
| `node scripts/agent-real-tasks.mjs` | 2/2 真实任务闭环（1100 条） |

测试只增不减：单测 1133 → 1138，e2e 214 → 216。
