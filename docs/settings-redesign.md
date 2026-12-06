# 设置页重做：去装饰、去卡顿

问题原话：「现在的太花里胡哨导致很卡，换成简洁易用的」。
这篇记录**量化基线、根因、改法与改后数据**，方便复核和后续维护。

---

## 1. 先量化「卡」

环境：Chromium 1255（Playwright 自带），1440×1000，加载本地构建的 MV3 扩展，
打开 `options.html`。为了贴近中低端机，正式对比跑在 **4× CPU 降速**下
（`Emulation.setCPUThrottlingRate = 4`），每档 5 轮，取中位数。

脚本：`/tmp/mk-perf/bench2.mjs`（滚动/输入/开关）、`handler.mjs`（输入同步耗时）、
`renders.mjs`（重渲染次数）、`storage.mjs`（写入次数）。原理见文末「怎么复现」。

### 改前基线（4× CPU 降速，5 轮中位数）

| 指标 | 改前 |
| --- | --- |
| 首屏出现第一个分区 | **475 ms**（单次最高 842 ms） |
| 滚动 120 帧：平均帧 | 16.7 ms |
| 滚动 120 帧：最长帧 | **42.1 ms**（单轮最高 55.7 ms） |
| 滚动超 32ms 的帧数 | 1（单轮最高 8 帧） |
| 搜索框逐字输入：单键同步耗时 | 9.2 ms（最差 27.1 ms） |
| 开关点击 → 下一帧 | 28.2 ms |
| 页面里的 `backdrop-filter` 元素 | **32 个** |
| 运行中的无限动画 | **7 条**（背景循环位移 + 舞台漂移 + 宠物摇摆/眨眼/视线游移） |
| 带 animation/transition 的元素 | 218 |

正常速度（不降速）下最刺眼的是滚动：**单次最长帧 411 ms**、18 帧超过 32 ms。

### 归因实验（逐项关掉，其余不动）

| 关掉什么 | 滚动平均帧 | 超 32ms 帧数 | 最长帧 |
| --- | --- | --- | --- |
| 什么都不关 | 28.8 ms | 18 | **411 ms** |
| 只关动画（`animation: none`） | 16.7 ms | **0** | 24.3 ms |
| 再关 backdrop-filter | 16.5 ms | 0 | 22.5 ms |
| 只关 `.mk-stage` 背景漂移 | 16.7 ms | **0** | 21.2 ms |
| 只关 `.mk-bg-aurora` 背景漂移 | 16.6 ms | 0 | 20.8 ms |

结论：**卡顿的主因是一条铺满整屏、84 秒循环位移的背景渐变**，不是布局或列表。
它让整页每帧重绘，再让压在上面的每一层背景模糊重新采样——叠加起来就是 400ms 长帧。
次要因素是每张卡片一层 `backdrop-filter`（32 个）与顺次入场动画。

---

## 2. 改法

### 结构：从「玻璃工作台」回到「目录 + 表单」

- 删掉舞台（`.mk-stage` 的光斑/网格/玻璃环/光带）、三层玻璃面板（`.mk-pane`）、
  指针反光、conic 厚边、噪点、滚动边缘渐隐、卡片顺次入场（`.mk-section-enter`）；
- 左侧目录 + 右侧内容：分组标题 + 行 + 右侧控件，分组之间用 1px 分隔线；
- 目录仍是单一来源 `SETTINGS_SECTIONS`，顺序与页面渲染一致；
- 锚点、深链接（`options.html#ai`）、`⌘K` 搜索、健康检查「去配置」跳转全部保留。

### 动效：只留状态过渡

- 去掉所有装饰性动画（背景漂移、舞台漂移、入场、按压缩放）；
- 开关/单选的 120ms 颜色过渡由组件自带，保留；
- 设置页里的宠物预览：静止时 `animation-play-state: paused`，悬停才播。

### 输入：debounce + 延迟过滤

- Base URL / API Key / 模型 / 称呼 / 自定义请求头改为「输入即时回显、停止输入 300ms 后写一次」，
  失焦、回车、卸载前 `flush`（不丢最后一个字）；纯逻辑抽成 `createDebouncedCommit()` 可单测；
- 搜索框用 `useDeferredValue`：输入先更新，过滤晚一帧，打字不等待全量过滤。

### 大列表

- 长期记忆列表分页：默认 20 条，「再显示 40 条」，并显示「显示 N / 总数 条」。

---

## 3. 改后数据（同样 4× CPU 降速，5 轮中位数）

| 指标 | 改前 | 改后 | 变化 |
| --- | --- | --- | --- |
| 首屏出现第一个分区 | 475 ms | **288 ms** | −39% |
| 滚动平均帧 | 16.7 ms | 16.5 ms | 持平（改前被长帧拉高方差） |
| 滚动最长帧 | **42.1 ms** | **19.2 ms** | −54% |
| 滚动超 32ms 帧数 | 1（最高 8） | **0** | 消失 |
| 搜索输入单键同步耗时 | 9.2 ms | **6.9 ms** | −25% |
| 搜索输入最差单键 | 27.1 ms | **15.0 ms** | −45% |
| 文本输入单键同步耗时 | 5.75 ms | **5.65 ms** | 持平 |
| 文本输入最差单键 | 10.5 ms | **7.8 ms** | −26% |
| 开关点击 → 下一帧 | 28.2 ms | **10.2 ms** | −64% |
| `backdrop-filter` 元素 | 32 | **0** | 清零 |
| 运行中的无限动画 | 7 | **0** | 清零 |
| 带 animation/transition 的元素 | 218 | 98 | −55% |

### 写入与重渲染

| 场景 | 改前 | 改后 |
| --- | --- | --- |
| 输入 Base URL 10 个字符 → `chrome.storage.local.set` | **10 次 / 3835 B** | **0 次**（停止输入后 1 次） |
| 输入称呼 6 个字符 → 写入 | **6 次 / 2289 B** | **0 次**（失焦时 1 次） |
| ConfigForm 每次按键重渲染 | 每键 1 次 | 每键 0 次，去抖后 1 次 |
| 搜索框每键的渲染次数 | 1 次 | 2 次（输入 + 延迟过滤） |

> 重渲染次数用临时插桩测量（`window.__formRenders`），测完已从工作区移除，未提交。
> 搜索框从 1 次变 2 次是 `useDeferredValue` 的代价：输入那次只更新输入框，
> 过滤那次在空闲帧跑。实测单键同步耗时反而从 9.2ms 降到 6.9ms、最差从 27.1ms 降到 15ms，
> 因为最贵的那次（卸载未命中行）被挪出了按键的同步路径。

### 功能核对

- 分区 13 个、设置行 46 行，与改前一致（DOM 计数）；
- 控件 id、`data-testid`、`data-setting-row`、`data-settings-section` 全部保留；
- `npm test` 1138 项全过，新增 `tests/settings.test.ts` 17 项；
- 真实 Chrome E2E **226/226**，无障碍巡检 5/5。

---

## 4. 截图

`docs/assets/settings-redesign/` 下是成对截图（改前 / 改后）：

| 文件 | 内容 |
| --- | --- |
| `01-first-screen-before.jpg` / `01-first-screen-after.jpg` | 打开设置页首屏 |
| `02-ai-section-before.jpg` / `02-ai-section-after.jpg` | AI 服务分区 |
| `03-appearance-before.jpg` / `03-appearance-after.jpg` | 外观分区 |
| `04-search-before.jpg` / `04-search-after.jpg` | 搜索「记忆」过滤态 |
| `05-dark-before.jpg` / `05-dark-after.jpg` | 深色模式 |
| `06-narrow-before.jpg` / `06-narrow-after.jpg` | 430px 窄屏 |

---

## 5. 怎么复现

```bash
npm run build                       # 产物在 .output/chrome-mv3
# 基准脚本（不在仓库里，按下面思路写即可）：
#  1. playwright-core 以 launchPersistentContext 加载 .output/chrome-mv3；
#  2. CDP Emulation.setCPUThrottlingRate = 4；
#  3. 打开 options.html，等 [data-settings-section]；
#  4. 用 rAF 循环滚动 120 帧记录帧间隔；用 InputEvent 逐字输入记录同步耗时。
```

改前版本可以用 `git stash` 或 `git worktree add` 检出上一个提交后同样构建再测。
