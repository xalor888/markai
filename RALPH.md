# MarkAI Ralph 目标：极致完美化

> 用户原话：把整个项目修到完美无瑕，主要是性能和 UI 以及这个 Agent；这个 Agent 落后太多了，超级难用。
> 本文件是 Ralph 每轮新 Agent 的唯一上下文入口。**先读本文件，再读代码和测试，不要凭记忆假设。**

## 1. 当前基线（2026-11-29）

- 版本：`0.2.180`（GitHub Release：markai-0.2.180-chrome.zip）
- 仓库：`/Users/xalor/Documents/markai`，分支 `main`，工作区只有未跟踪的 `promo/`，**不要提交 promo/**。
- 技术栈：WXT + React 19 + TypeScript + Tailwind v4 + Zustand + Chrome MV3。
- 上次验证（0.2.180）：`npm run compile` 通过；`npm test` 全过（10 个文件）；真实 Chrome e2e **214/214**；视觉审计 17/17；无障碍 5/5。
- **e2e 挂起根因已定位并修复**：Chrome 158 起书签改走加密存储，临时 profile 拿不到 macOS Keychain 授权时 `chrome.bookmarks.getTree()` 回调永不触发、Promise 永不 resolve、`lastError` 为空。6 个真机脚本统一加 `--use-mock-keychain`（每处都有中文注释说明原因）。这与版本无关，135/155/158/正式 Chrome 全部可复现。
- 宠物可访问名称断言已改为结构断言（`名字：状态`），不再钉死「书签精灵」四个字——宠物已支持自定义名字。
- 固定 Agent 开销已从 7,243 降到 4,877 token/轮；工具定义 3,502 token（36 个）。
- 多根修复已完成：`list_all_folders` 返回 `roots` + 递归书签数；`list_bookmarks` 列根层返回 `roots`；系统提示明确「书签栏 ≠ 全库」「其他书签根级书签不是游离」。
- 0.2.175 已合并四条并行工作线（glass-ui / ideas-agent / semantic-search / external-api），对应 worktree 在 `/Users/xalor/orca/workspaces/markai/`。
- 0.2.176 只做两件事：非视觉模型的图片降级（400 → 去图 → 保留文字重发一次 + 明确提示）、书签行 hover 指示条复用 `.mk-hover-rail`。`ideas-agent` 的 1600px / 1.5MB 图片策略**未采纳**（会挤爆 6 MiB 聊天预算）。
- 0.2.177 修 0.2.176 的遗留缺陷：降级原来只活在单次 `chatCompletion` 内，Agent 一次任务多轮请求会每轮重新带图、重新吃 400、重复弹提示。现在第一次确认后就把整轮 `apiMessages` 换成去图版本，`chat:vision_unsupported` 每轮只发一次。
- 用户仍可能觉得 Agent 落后。**不要因为测试全绿就宣布完成。**

## 2. 目标（DoD）

### A. Agent 任务能力（最高优先级）

用真实任务回归，而不是只看工具单测。至少覆盖：

1. **“整理我的书签”但不指定文件夹**
   - 必须先看所有根分布（stats / list_all_folders），不得默认只读书签栏；
   - 根层全是分类文件夹时，不得硬造同名分类；
   - 必须明确询问或给出“可执行的下一步”，不能只输出分析然后停下。
2. **“整理某个大类”**（例如 AI 工具，下面有 10 个子类、142 条书签）
   - 需要能处理“目标文件夹没有直接书签、书签都在子类里”的真实结构；
   - 不能因为 `organize_folder` 只收直接子书签就永远拒绝；
   - 允许的方案：先扫描递归结构 → 给出具体子类级计划 → 用户确认 → 执行；或让 `organize_folder` 支持明确指定的递归范围；
   - 任何写入仍必须走暂存/确认/撤销，不得放宽删除安全边界。
3. **跨根移动**
   - 只有用户明确说“把 865/899 移到 X”时才移动；
   - 不得把「其他书签」根层默认叫“游离”或主动建议搬迁；
   - 移动前确认目标文件夹存在、不是自身子树。
4. **多步任务失败恢复**
   - 工具失败后给出可执行下一步，不重复同一失败调用；
   - 部分成功必须如实报告，不能整批重试把已成功的再搬一次；
   - 长任务可取消、可继续、可撤销。
5. **少轮完成**
   - 用真实 1000+ 书签库记录每次任务的模型轮数与工具调用数；
   - 建立基线并降低轮数/ token；不要只压工具 schema。
6. **交互可用性**
   - 计划卡、确认卡、失败卡、取消、重试、撤销的文案必须让用户知道“现在发生了什么、下一步点哪里”；
   - 不允许“只分析不行动”“只问不做”“谎报成功”。

### B. 性能

- 1000+ 书签：列表首屏、滚动、搜索、树展开不能有 >200ms 长任务；3000 条列表应有可重复基准。
- Agent：固定开销继续下降或至少不回退；大结果不得截断成非法 JSON；历史工具结果可读。
- 后台自动整理/批量任务：有进度、可取消、不阻塞 UI。
- 每项优化必须有测量命令和前后数字，不能只写“更快了”。

### C. UI

- 真机截图 + 交互审计，关闭所有 P0/P1。
- 覆盖：侧栏 430/360/300/260、完整页、弹窗、设置、深色、键盘、空态、错误态、长列表、树浮层、Agent 抽屉、整理记录。
- 已知未关闭的 P2（可作为收尾）：
  - 多选复选框默认只在 hover/选中时出现，compact 下多选入口不够明显；
  - 健康检查缺“去配置”跳转并聚焦 API Key；
  - 弹窗三张状态卡仍占首屏，收藏按钮虽已上移但信息密度可再压；
  - 整理记录底部操作区在 880px 视口下仍可能被截，建议 sticky footer 或滚动提示。
- 所有可见控件必须可点、有可访问名称；不允许“看得见点不到”。

### D. 验证与发布

每次改动后至少：

```bash
npm run compile
npm test
npm run build
CHROME_BIN='/Users/xalor/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing' npm run test:e2e
CHROME_BIN='/Users/xalor/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing' node scripts/visual-audit.mjs
```

- 全量测试只许增加，不许为了通过而删断言。
- 最终发版：补丁版本（从 0.2.179 起）、release notes、README、提交、tag、push、GitHub Release；只在 DoD 全部满足后做。
- 不要提交 `promo/`；不要改用户真实书签；不要依赖本地未提交文件。

## 3. 当前已知缺口（按优先级）

1. `organize_folder` 的 `scope:"deep"` 已实现；仍需真实任务验证 Agent 在“整理整个大类”时是否稳定选择 deep，并记录轮数/耗时。
2. 深整理尚未在真实 1000+ 书签库跑完整任务；需要测放弃后结构是否逐条还原。
3. Agent 仍可能偏“问答式”：需要更主动地给出**可确认的计划**（计划卡/暂存），而不是纯文本建议。
4. 弹窗三张状态卡占首屏；整理记录底部操作区在窄高视口可能被截；健康检查已有「去填写」但仍需真机确认。
5. 需要真实基准：3000 条列表、1000+ 树展开、语义检索在 5000+ 书签下的首屏与命中率。
6. `semantic-search` 已完全合并；`glass-ui` 只剩一条 hover 指示条（0.2.176 已用 `.mk-hover-rail` 复刻）；`ideas-agent` 唯一有价值的是图片降级（已移植），其余方案不采纳。三个 worktree 均可清理，清理前确认工作区内只有未跟踪的 `docs/parallel/ROOT-MESSAGE.md`（永不提交）。

## 4. 工作方式

- 每轮先 `timeline_read` 看当前树 `tree-a020aef399614110`，选一个未完成叶子，不要重复已完成工作。
- 大改动前先读现有实现与测试；优先做“真实用户能感知”的修复，不做只改文案的假优化。
- 每完成一项，更新对应 timeline 任务（中文 note/details），写清验证命令与数字。
- 修改后必须运行相关测试；全量验证在 `verify` 任务完成。
- 如果某项需要产品决策（例如是否允许递归整理），先给出 2–3 个具体方案和推荐，不要卡住整个循环；可以做不破坏现有行为的最小实现。
- 完成 DoD 后更新 `release` 任务并发布；未完成则保留任务状态，不要虚报。

## 5. 不要做

- 不要引入新框架、重写整个 Agent 架构、或为了“先进”而增加固定 token。
- 不要删除现有安全闸门、撤销、暂存确认。
- 不要用“测试全绿”替代真实任务/真机证据。
- 不要把“完美”理解成无限重构；以用户能感知的任务成功率、响应速度、界面可用性为验收。
