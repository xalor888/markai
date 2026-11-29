# v0.2.184 — 依赖安全修复：zod 内存耗尽 DoS

这一版只做依赖安全修复，没有新功能，也不改书签数据、配置项或存储格式。

## 修掉扩展产物里唯一一条运行时依赖漏洞

`zod` 4.4.3 → **4.6.7**，修复 GHSA-mrhx-c7xc-m3w5 / CVE-2023-54404（CVSS 7.5 High）：

> Zod can exhaust memory while validating oversized constrained collections

- 影响 `zod < 4.6.6`，修复版本 4.6.6+，本版取最新 4.6.7；
- 机制：`$ZodArray` 的 `handleArrayResult` 解析数组时，为**每个失败元素**累积一条
  issue，没有上限也不提前终止。攻击者向使用**无长度约束**数组 schema 的应用提交
  超大数组，就能让进程分配海量 issue 对象、OOM 崩溃；
- 本项目的所有 `z.array(...)` schema 都带 `.max()` 上限（`urls` ≤ 20000、
  `bookmarkIds` ≤ 500、`plan` ≤ 40），当前没有可打通的利用路径；这次属于消除已知
  CVE 的纵深防御。

## 只升了 zod 一个包

`npm install zod@^4.6.7` 报 `changed 1 package`；`package-lock.json` 的改动只有
zod 条目。代码只用 zod 公开 API（`z.object/string/number/enum/array`、
`.min/.max/.trim/.url/.int/.optional`、`safeParse`、`z.ZodError`），不涉及内部
`_def` / 解析器，minor 升级无行为或类型变化。

## 其余 14 条审计项不在本版范围

`npm audit` 还剩 14 条，**全在构建工具链**（web-ext、addons-linter、fx-runner、
adm-zip、node-forge、undici、vite、js-yaml、nanoid、brace-expansion、image-size、
fast-uri、shell-quote、source-map-js），不进扩展产物：`npm ls <pkg> --omit=dev`
对每一个都返回空，`.output/chrome-mv3` 里也 grep 不到真实包。工具链升级是另一件事，
本版不碰，避免顺手引入不相关变更。

## 验证

| 项目 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 通过 |
| `npm test` | 1133 项全过（约 49s） |
| `npm run build` | 通过（manifest 0.2.184 / MV3） |
| 真实 Chrome e2e | 214/214 |
| `npm audit` | zod 条目消失，总数 15 → 14（剩余均为构建链） |
