/**
 * 反证脚本（evidence，不是装饰）：逐条「回滚实现 → 跑测试 → 确认变红 → 恢复」。
 *
 * 为什么需要它：测试通过本身不是证据——跟着实现一起写错的测试也会通过。
 * 只有「把实现改回 bug 版本，测试必须失败」才能证明这条测试真的守护了它声称的东西。
 * 判定标准：回滚后必须变红，且第一个失败的用例名在 expectFail 列表里；
 * 任何一条「回滚后仍然全绿」= 该测试是假绿，脚本以非零码退出。
 *
 * 用法（在仓库根目录）：`node scripts/falsify.mjs`
 *
 * ⚠️ 运行期间会**真实改写工作区源码**（改完在 finally 里恢复）。
 *    不要与 tsc / 测试 / 构建并行运行，也不要在未提交改动上运行——
 *    否则你看到的编译错误可能只是本脚本的中间态（本项目踩过这个坑）。
 *
 * 维护：新增目标时把「回滚锚点 + 预期变红的用例名」追加到 cases。
 * 锚点随重构失效会显示 SKIP 并以非零码退出——这是刻意的，避免静默失效。
 */
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根目录 = 本脚本所在目录的上一级（脚本放 scripts/） */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const cases = [
  {
    name: '右键 seed 写失败仍继续打开侧边栏（用户只看到空聊天）',
    file: 'src/lib/ai/context-menu.ts',
    from: '      await deps.setErrorHint(ERROR_TITLE);\n      return;',
    to: '      // reverted',
    expectFail: [
      'seed 写入失败时不得打开侧边栏',
      'seed 写入失败时不得广播',
      'seed 写入失败必须给出可见反馈',
    ],
  },
  {
    name: '右键 seed 写失败也照常广播（假装指令已送出）',
    file: 'src/lib/ai/context-menu.ts',
    from: '      await deps.setErrorHint(ERROR_TITLE);\n      return;',
    to: '      await deps.broadcastSeed().catch(() => {});\n      return;',
    expectFail: [
      'seed 写入失败时不得打开侧边栏',
      'seed 写入失败时不得广播',
      'seed 写入失败必须给出可见反馈',
    ],
  },
  {
    name: '完整页打开失败被静默忽略',
    file: 'src/lib/ai/context-menu.ts',
    from: '      await deps.setErrorHint(\'MarkAI：完整页打开失败，请重试\');',
    to: '      // reverted',
    expectFail: ['完整页打开失败不再静默'],
  },
  {
    name: '收尾不等在途 pending 写入（迟到写入把快照复活）',
    file: 'src/lib/undo/recorder.ts',
    from: '  // 已正经收尾：先等在途写入落定，再清快照——避免"清理之后才落地的写入"把它复活\n  await drainPendingWrites();\n  await clearPending();',
    to: '  await clearPending();',
    expectFail: ['收尾会等待在途的 pending 写入'],
  },
  {
    name: '清空不等在途写入（清完又被写回来）',
    file: 'src/lib/undo/recorder.ts',
    from: '  // 先等在途写入落定再删：否则一条在路上的 pending 写入会在清空之后把它复活\n  await drainPendingWrites();',
    to: '  // reverted',
    expectFail: ['清空也会等在途写入落定'],
  },
  {
    name: 'pending 写入不串行化（慢的旧写入覆盖新快照）',
    file: 'src/lib/undo/recorder.ts',
    from: '  const next = pendingIo.then(task, task);',
    to: '  const next = task();',
    expectFail: ['写入串行化：较慢的旧写入不得覆盖较新的快照'],
  },
  {
    name: '消费失败仍报成功（原点留在存储里，再点就重复回放）',
    file: 'src/lib/undo/apply.ts',
    from: '  if (!consumed.removed) {\n    appliedThisSession.add(target.id);',
    to: '  if (false) {\n    appliedThisSession.add(target.id);',
    expectFail: ['消费写入失败时不得报成功'],
  },
  {
    name: '移除同一会话的重复回放保护（删除类逆操作会重复重建子树）',
    file: 'src/lib/undo/apply.ts',
    from: '  if (appliedThisSession.has(target.id)) {',
    to: '  if (false) {',
    expectFail: ['同一会话重复应用同一条撤销'],
  },
  {
    name: 'takeUndoPoint 谎报已消费（removed 恒 true）',
    file: 'src/lib/undo/recorder.ts',
    from: '  return { point, removed: written.ok };',
    to: '  return { point, removed: true };',
    expectFail: ['消费写入失败时不得报成功'],
  },
  {
    name: '清空撤销记录不 pending（旧快照下次启动会复活成撤销点）',
    file: 'src/lib/undo/recorder.ts',
    from: '  // 如实说明边界：这里**不能**取消正在运行中的轮次——那一轮结束时仍会写下新的撤销点，\n  // 这是刻意的语义（用户清的是"已有记录"，不是"正在进行的操作"）。\n  await clearPending();',
    to: '  // reverted',
    expectFail: ['「清空本地数据」会同时清掉进行中的 pending 快照'],
  },
  {
    name: '收尾时正式写入失败仍清掉 pending（唯一快照被删，改动再也撤不了）',
    file: 'src/lib/undo/recorder.ts',
    from: '  if (!written.ok) {\n    // 正式点没落盘',
    to: '  if (false) {\n    // 正式点没落盘',
    expectFail: ['收尾时正式写入失败：pending 必须保留', '收尾时正式写入失败不得声称'],
  },
  {
    name: '恢复时先删 pending 再写正式点（写失败即永久丢失）',
    file: 'src/lib/undo/recorder.ts',
    from: '  // 写失败时**保留 pending**，下次启动重试——绝不能在正式点落盘前就把它删掉\n  if (!written.ok) return null;\n  await clearPending();\n  return point;',
    to: '  await clearPending();\n  if (!written.ok) return null;\n  return point;',
    expectFail: ['恢复时正式写入失败：pending 必须保留'],
  },
  {
    name: '重复恢复不去重（同一事务生成第二个可回放点）',
    file: 'src/lib/undo/recorder.ts',
    from: '  const already = state.points.find((p) => p.runId === pending!.runId);\n  if (already) {\n    await clearPending();\n    return null;\n  }',
    to: '  // reverted',
    expectFail: ['同一事务重复恢复不会生成第二个可回放点'],
  },
  {
    name: 'update 不再返回如实结果（调用方无从判断成败）',
    file: 'src/stores/configStore.ts',
    from: '      return { ok: false, error: reason };',
    to: '      return { ok: true };',
    expectFail: ['update 返回如实结果'],
  },
  {
    name: '重试按钮不消费返回值（成败显示同一句话）',
    file: 'src/components/options/config-form.tsx',
    from: '                .then((r) =>\n                  r.ok\n                    ? pushToast(\'设置已保存\', { variant: \'success\' })\n                    : pushToast(\'仍未保存成功\', { variant: \'destructive\', description: r.error }),\n                );',
    to: '                .then(() => pushToast(\'设置已保存\', { variant: \'success\' }));',
    expectFail: ['设置页渲染了保存失败警示'],
  },
  {
    name: '设置保存失败回到空 catch（UI 已显示新值却没说没保存）',
    file: 'src/stores/configStore.ts',
    from: '      set({ saveError: { message, at } });',
    to: '      // reverted',
    expectFail: ['设置保存失败不再被空 catch 吞掉'],
  },
  {
    name: '删除模式保存失败不点名安全风险',
    file: 'src/stores/configStore.ts',
    from: '      const risky = patch.deleteMode !== undefined;',
    to: '      const risky = false;',
    expectFail: ['删除模式保存失败会点名安全风险'],
  },
  {
    name: '保存成功后不清除失败状态（提示长期挂着）',
    file: 'src/stores/configStore.ts',
    from: '      if (get().saveError) set({ saveError: null });',
    to: '      // reverted',
    expectFail: ['保存成功后清除失败状态'],
  },
  {
    name: '设置页不再显示保存失败警示',
    file: 'src/components/options/config-form.tsx',
    from: '          <span className="min-w-0 flex-1">{saveError.message}</span>',
    to: '          <span className="min-w-0 flex-1" />',
    expectFail: ['设置页渲染了保存失败警示'],
  },
  {
    name: '错误处理清单谎称已全部清理',
    file: 'docs/error-handling.md',
    from: '## 3. 仍未处理的（四个高风险类别已逐项判定，但全量枚举仍未逐处审计）',
    to: '## 3. 已全部清理',
    expectFail: ['docs/error-handling.md 存在并如实标注未清理的部分'],
  },
  {
    name: '成功路径不再用真实占用核对（估算偏低就当没看见）',
    file: 'src/stores/aiStore.ts',
    from: '          if (actual > chatBudgetBytes) {',
    to: '          if (false) {',
    expectFail: ['成功写入但真实占用仍超预算时'],
  },
  {
    name: '对话写盘失败回到空 catch（没保存成功却装作正常）',
    file: 'src/stores/aiStore.ts',
    from: '        set({ persistError: { message, at } });',
    to: '        // reverted',
    expectFail: ['写盘失败不再被吞掉'],
  },
  {
    name: '失败时间戳每次都刷新（流式期间会反复弹提示）',
    file: 'src/stores/aiStore.ts',
    from: '        const at = prev && prev.message === message ? prev.at : Date.now();',
    to: '        const at = Date.now();',
    expectFail: ['失败状态的时间戳稳定', '失败时会真的提示用户，且同一次故障只提示一次'],
  },
  {
    name: '对话历史不做预算裁剪（超配额就整段写不进去）',
    file: 'src/stores/aiStore.ts',
    from: '              const trim = trimConversationsToBudget(capped, chatBudgetBytes);',
    to: '              const trim = { kept: capped, droppedMessages: 0, droppedConversations: 0 };',
    expectFail: ['超预算时先裁剪再落盘'],
  },
  {
    name: '裁剪了却不告诉用户（静默降级）',
    file: 'src/stores/aiStore.ts',
    from: '                set({ persistNotice: `对话记录已超出本地存储预算，为了保存最近的对话，已丢弃${what}。` });',
    to: '                void what;',
    expectFail: ['丢弃了更早的对话就如实告知'],
  },
  {
    name: '失败提示不带真实占用（含糊其辞）',
    file: 'src/stores/aiStore.ts',
    from: '          used = `（当前该键占用约 ${(bytes / 1024 / 1024).toFixed(1)} MiB）`;',
    to: "          used = '';",
    expectFail: ['失败提示带上了真实占用'],
  },
  {
    name: '增量落盘被移除（回到"只在轮次结束才写"）',
    file: 'src/lib/undo/recorder.ts',
    from: "  active.ops.push(op);\n  void persistPending();",
    to: "  active.ops.push(op);",
    expectFail: ['过了节流窗口后快照会追上', '事务进行中就有增量快照', '被中断的轮次会被提升为可撤销点'],
  },
  {
    name: '尾随补写被移除（停下来之后快照就停在旧值）',
    file: 'src/lib/undo/recorder.ts',
    from: '    // 本次跳过写入：安排尾随补写，保证"停下来"之后快照也能追上\n    scheduleTrailingFlush();\n    return;',
    to: '    return;',
    expectFail: ['过了节流窗口后快照会追上'],
  },
  {
    name: '正常收尾后不清 pending（下次启动会重复提升）',
    file: 'src/lib/undo/recorder.ts',
    from: '  // 已正经收尾：先等在途写入落定，再清快照——避免"清理之后才落地的写入"把它复活\n  await drainPendingWrites();\n  await clearPending();',
    to: '  // reverted',
    expectFail: ['正常收尾后清除 pending'],
  },
  {
    name: '启动时不恢复被中断的轮次',
    file: 'src/lib/undo/recorder.ts',
    from: '  if (!pending || !Array.isArray(pending.ops) || pending.ops.length === 0) {\n    await clearPending();\n    return null;\n  }',
    to: '  if (true) {\n    await clearPending();\n    return null;\n  }',
    expectFail: ['被中断的轮次会被提升为可撤销点'],
  },
  {
    name: 'SW 启动不再调用恢复（接线断了）',
    file: 'src/entrypoints/background.ts',
    from: '  void recoverInterruptedTransaction();',
    to: '  // reverted',
    expectFail: ['Service Worker 启动时确实调用了恢复'],
  },
  {
    name: 'cleanup_sweep 预览也执行删除（dryRun 失效）',
    file: "src/lib/ai/tools/cleanup.ts",
    from: '  if (dryRun) {\n    return {\n      result: JSON.stringify({\n        dryRun: true,\n        total: collected.length,',
    to: '  if (false) {\n    return {\n      result: JSON.stringify({\n        dryRun: true,\n        total: collected.length,',
    expectFail: ['cleanup_sweep 预览：dryRun 标记、不改动书签、不产生提议'],
  },
  {
    name: 'auto_categorize 预览也真的建文件夹并移动',
    file: "src/lib/ai/tools/organize.ts",
    from: '  if (dryRun) {\n    return {\n      result: JSON.stringify({\n        dryRun: true,\n        total: bookmarks.length,',
    to: '  if (false) {\n    return {\n      result: JSON.stringify({\n        dryRun: true,\n        total: bookmarks.length,',
    expectFail: ['auto_categorize 预览：dryRun 标记、不创建文件夹也不移动书签'],
  },
  {
    name: '去重忽略 limit（一次提交上千条提议）',
    file: "src/lib/ai/tools/cleanup.ts",
    from: '  const groups = buildDuplicateGroups(roots as unknown as DupeNode[]).slice(0, limit);',
    to: '  const groups = buildDuplicateGroups(roots as unknown as DupeNode[]);',
    expectFail: ['limit 生效'],
  },
  {
    name: '去重保留规则不再优先自定义标题',
    file: 'src/lib/ai/dedupe.ts',
    from: "  const readable = Number(isUrlLikeTitle(a)) - Number(isUrlLikeTitle(b));",
    to: "  const readable = 0;",
    expectFail: ['保留规则：自定义标题优先'],
  },
  {
    name: '去重保留规则丢掉 id 稳定排序（结果随输入顺序变）',
    file: 'src/lib/ai/dedupe.ts',
    from: "  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;",
    to: "  return 0;",
    expectFail: ['保留规则：其余条件相同则按 id 稳定排序'],
  },
  {
    name: 'dryRun 仍然写库（预览会真的删东西）',
    file: "src/lib/ai/tools/cleanup.ts",
    from: '  if (dryRun || toRemove.length === 0) {',
    to: '  if (toRemove.length === 0) {',
    expectFail: ['dryRun 只出计划'],
  },
  {
    name: 'confirm 模式把保留项也提交删除',
    file: "src/lib/ai/tools/cleanup.ts",
    from: "    for (const p of plans) {\n      for (const r of p.remove) {\n        throwIfAborted();\n        deletions.push({\n          id: uid(),\n          bookmarkId: r.id,\n          title: r.title || r.url || '(未命名)',\n          url: r.url,\n          reason: `重复书签（保留「${p.keep.title || p.keep.url}」：${p.reason}）`,",
    to: "    for (const p of plans) {\n      for (const r of [p.keep, ...p.remove]) {\n        throwIfAborted();\n        deletions.push({\n          id: uid(),\n          bookmarkId: r.id,\n          title: r.title || r.url || '(未命名)',\n          url: r.url,\n          reason: `重复书签（保留「${p.keep.title || p.keep.url}」：${p.reason}）`,",
    expectFail: ['默认（需确认）模式：提交的提议恰好是非保留项', 'limit 生效'],
  },
  {
    name: '较早撤销记录重新变为可执行（把历史列表误导成"状态跳转")',
    file: 'src/lib/undo/journal.ts',
    from: '    const latestOnly = index === 0;\n    const undoable = latestOnly && ready.undoable;',
    to: '    const latestOnly = true;\n    const undoable = ready.undoable;',
    expectFail: ['撤销历史：只有最新一步可执行'],
  },
  {
    name: '历史面板点击不回传行 id（退回"撤销最新那个"）',
    file: 'src/components/chat/chat-panel.tsx',
    from: '                      void undoLast(row.id);',
    to: '                      void undoLast();',
    expectFail: ['聊天面板确实从 store 的撤销点渲染历史'],
  },
  {
    name: 'store 忽略显式指定的撤销点 id',
    file: 'src/stores/aiStore.ts',
    from: '    const shown = id ?? get().undoPoints[0]?.id;',
    to: '    const shown = get().undoPoints[0]?.id;',
    expectFail: ['跳选撤销：显式传入的撤销点 id 被原样下发'],
  },
  {
    name: '手工删除不再记日志（回到裸 removeTree，即不可撤销）',
    file: 'src/lib/ai/deletion-executor.ts',
    from: '        await jRemove(id, { tree: true });\n      } catch {\n        // 瞬时失败（限流/竞态）重试一次',
    to: '        await chrome.bookmarks.removeTree(id);\n      } catch {\n        // 瞬时失败（限流/竞态）重试一次',
    expectFail: ['手工确认删除会自己产生一个撤销点'],
  },
  {
    name: '手工删除无条件自开事务（会把 Agent 轮次的日志切成两段）',
    file: 'src/lib/ai/deletion-executor.ts',
    from: '  const ownsTransaction = !isRecording();',
    to: '  const ownsTransaction = true;',
    expectFail: ['Agent 轮次进行中的手工删除并入该轮'],
  },
  {
    name: 'clearUndoPoints 不再真的清空（隐私承诺落空）',
    file: 'src/lib/undo/recorder.ts',
    from: '  lastWriteError = null;\n  // 先等在途写入落定再删：否则一条在路上的 pending 写入会在清空之后把它复活\n  await drainPendingWrites();\n  await chrome.storage.local.remove(UNDO_STORAGE_KEY);',
    to: '  lastWriteError = null;',
    expectFail: ['clearUndoPoints 真的清空撤销记录'],
  },
  {
    name: '设置页不再调用 clearUndoPoints（接线断了）',
    file: 'src/components/options/config-form.tsx',
    from: '      await clearUndoPoints();',
    to: '      // reverted',
    expectFail: ['设置页的清空动作确实调用了 clearUndoPoints'],
  },
  {
    name: '权限文档与 manifest 漂移（文档少列一项）',
    file: 'docs/permissions.md',
    from: 'manifest-permissions: bookmarks, storage, tabs, tabGroups, contextMenus, sidePanel',
    to: 'manifest-permissions: bookmarks, storage, tabGroups, contextMenus, sidePanel',
    expectFail: ['docs/permissions.md 的权限清单与 wxt.config.ts 完全一致'],
  },
  {
    name: 'manifest 偷偷多加一项权限（文档没写）',
    file: 'wxt.config.ts',
    from: "    permissions: ['bookmarks', 'storage', 'tabs', 'tabGroups', 'contextMenus', 'sidePanel', 'alarms'],",
    to: "    permissions: ['bookmarks', 'storage', 'tabs', 'tabGroups', 'contextMenus', 'sidePanel', 'alarms', 'history'],",
    expectFail: ['docs/permissions.md 的权限清单与 wxt.config.ts 完全一致'],
  },
  {
    name: '隐私说明不再披露死链检测会联系书签站点',
    file: 'docs/privacy.md',
    from: '会**直接向书签指向的 URL 发 HEAD 请求**',
    to: '会联系书签站点',
    expectFail: ['隐私说明覆盖了三件必须说的事'],
  },
  {
    name: '隐私说明隐瞒在途快照与终态列表',
    file: 'docs/privacy.md',
    from: '| `markai.undo.pending` | 崩溃/断电恢复用的在途事务快照：正常收尾、恢复完成或用户清空时自动删除 |',
    to: '',
    expectFail: ['隐私说明覆盖了三件必须说的事'],
  },
  {
    name: 'release workflow 又发未验证的 Firefox 产物',
    file: '.github/workflows/release.yml',
    from: '      - name: 打包 Chrome zip',
    to: '      - name: 打包 Firefox zip\n        run: npm run zip:firefox\n\n      - name: 打包 Chrome zip',
    expectFail: ['release workflow 不再发布未验证的 Firefox 产物'],
  },
  {
    name: 'store-listing 漏掉 bookmarks 权限审核理由',
    file: 'docs/store-listing.md',
    from: '| `bookmarks` |',
    to: '| `bookmarks_missing` |',
    expectFail: ['store-listing.md 严格遵守 Chrome Web Store 规范与权限对齐'],
  },
  {
    name: 'release-notes-0.2.23 遗漏 planMode 关键说明',
    file: 'docs/release-notes-0.2.23.md',
    from: '1. **关键修复**：修复 `resolveConfig` 遗漏 `planMode` 字段',
    to: '1. **关键修复**：修复 `resolveConfig` 遗漏字段',
    expectFail: ['docs/release-notes-0.2.23.md 完整记载 v0.2.23 核心交付点'],
  },
  {
    name: 'Chrome Web Store 推广横幅尺寸篡改',
    file: 'scripts/generate-promo-tiles.mjs',
    from: "{ name: 'promo-small-440x280.png', w: 440, h: 280 }",
    to: "{ name: 'promo-small-440x280.png', w: 400, h: 200 }",
    expectFail: ['Chrome Web Store 推广横幅规格严格符合官方尺寸'],
  },
  {
    name: 'resolveDropIndex 放弃负数与非整数防护（直接使用 raw rowIndex）',
    file: 'src/lib/bookmark-dnd.ts',
    from: '  const safe = Number.isFinite(rowIndex) ? Math.max(0, Math.floor(rowIndex)) : 0;',
    to: '  const safe = rowIndex;',
    expectFail: ['resolveDropIndex 边界防护：负数、非整数与非法数值安全钳位至 >= 0'],
  },
  {
    name: 'getHost 放弃剥离 www 前缀',
    file: 'src/lib/format.ts',
    from: "    return new URL(url).hostname.replace(/^www\\./, '');",
    to: '    return new URL(url).hostname;',
    expectFail: ['getHost：正确提取标准与多级域名，剥离 www，处理无效输入'],
  },
  {
    name: 'isSpecialUrl 放弃特殊协议识别（直接放行）',
    file: 'src/lib/format.ts',
    from: "  return /^(chrome|chrome-extension|about|edge|moz-extension|file|data|javascript|view-source):/i.test(url.trim());",
    to: '  return false;',
    expectFail: ['isSpecialUrl 准确识别特殊与本地协议'],
  },
  {
    name: 'truncate 放弃空安全防护',
    file: 'src/lib/format.ts',
    from: "export function truncate(text?: string, max = 80): string {\n  if (!text) return '';",
    to: 'export function truncate(text?: string, max = 80): string {\n  // no check',
    expectFail: ['truncate 与 safeJsonParse 空安全与下限防御'],
  },
  {
    name: 'formatIsoDate 放弃对异常时间戳的空安全防护',
    file: 'src/lib/format.ts',
    from: "  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return '';",
    to: "  // no timestamp check",
    expectFail: ['formatIsoDate 安全格式化并抵御异常'],
  },
  {
    name: 'isRoot 放弃对虚拟根节点 id 0 的保护',
    file: "src/lib/ai/tools/context.ts",
    from: "export function isRoot(id: string): boolean {\n  return id === '0' || ROOT_IDS.has(id);\n}",
    to: "export function isRoot(id: string): boolean {\n  return ROOT_IDS.has(id);\n}",
    expectFail: ['isRoot：明确判定虚拟根节点 id 0 与子根文件夹为根节点'],
  },
  {
    name: 'assertNoCycle 放弃循环嵌套拦截（直接放行）',
    file: "src/lib/ai/tools/context.ts",
    from: "    if (cur === bookmarkId) throw new Error('目标文件夹是自身或自身的子文件夹，会造成循环嵌套');",
    to: '    // cycle check bypassed',
    // 「assertNoCycle 拦截自身与子孙嵌套」是直接用例，但测试文件里先跑的是
    // move_bookmarks 那条端到端用例（它同样依赖这个守卫），首次失败落在它身上
    expectFail: ['move_bookmarks 拦截文件夹移入自身子树', 'assertNoCycle 拦截自身与子孙嵌套'],
  },
  {
    name: 'trimConversationsToBudget 放弃超预算裁剪',
    file: 'src/lib/ai/chat-budget.ts',
    from: '  if (approximateBytes(conversations) <= safeBudget) {',
    to: '  if (true) {',
    expectFail: ['裁剪边界：空列表、0 预算与负数预算安全处理不崩溃', '裁剪：超预算时从最旧会话丢最旧消息，且保留最新那条'],
  },
  {
    name: 'bookmarkStore collapseOthers 遗漏目标文件夹自身',
    file: 'src/stores/bookmarkStore.ts',
    from: '      if (cur && !cur.url) keep.add(cur.id);',
    to: '      // keep target self omitted',
    expectFail: ['collapseOthers 保留自身与祖先'],
  },
  {
    name: 'applyPlan 未确认也强行执行（破坏安全默认值）',
    file: 'src/lib/ai/turn-plan.ts',
    from: '  if (opts.confirmed !== true) {',
    to: '  if (false) {',
    // 回滚后**第一个**变红的用例是前者（测试文件里它排在前面，而运行器在首次失败处中止），
    // 后者是同一守卫的另一条断言——两个名字都算预期内
    expectFail: [
      'applyPlan 默认不执行：未确认时 executor 零调用、并标 cancelled',
      'applyPlan 未确认零执行确认后如实计数',
    ],
  },
  {
    name: 'deletion-executor 收尾指定错误 runId 导致事务无法关闭',
    file: 'src/lib/ai/deletion-executor.ts',
    from: "    if (ownsTransaction) await endUndoTransaction('deletions:manual');",
    to: "    if (ownsTransaction) await endUndoTransaction('wrong-run-id');",
    expectFail: ['手工确认删除会自己产生一个撤销点（不再是永久删除）', '手工删除事务身份为 deletions:manual'],
  },
  {
    name: 'isRetriableError 放弃 429 限流重试',
    file: 'src/lib/ai/client.ts',
    from: '  if (status === 429) return true; // 限流：退避后重试',
    to: '  if (status === 429) return false;',
    expectFail: ['isRetriableError 状态码矩阵判定'],
  },
  {
    name: 'SYSTEM_PROMPT 硬编码污染计划模式指令',
    file: 'src/lib/ai/prompts.ts',
    from: '你是 MarkAI，运行在用户浏览器里的智能书签管家 Agent。',
    to: '你是 MarkAI，运行在用户浏览器里的智能书签管家 Agent。请用 submit_plan 先声明计划。',
    // 回滚后第一个变红的是「planMode 关闭时不含声明计划的指令」——它正是这条污染的守卫
    expectFail: [
      'planMode 关闭时，系统提示不含声明计划的指令（不打扰默认路径）',
      'PLAN_MODE_INSTRUCTION 指令规范与动态附加隔离',
    ],
  },
  {
    name: 'trimPointsToBudget 放弃单点超预算快速丢弃',
    file: 'src/lib/undo/journal.ts',
    from: '    if (size > safeBudget) {',
    to: '    if (false) {',
    expectFail: ['trimPointsToBudget 边界防护：0 预算与负数预算安全处理'],
  },
  {
    name: 'restoreSubtree 放弃递归深度上限防护',
    file: 'src/lib/undo/apply.ts',
    from: "  if (depth > 64) {\n    throw new Error('快照嵌套层级超过 64 层，可能存在递归异常');\n  }",
    to: '  // no depth check',
    expectFail: ['restoreSubtree 递归深度防御：超过 64 层抛错防暴栈'],
  },
  {
    name: 'toSnapshot 放弃递归深度上限防护',
    file: 'src/lib/undo/mutations.ts',
    from: '  if (depth >= 64) {',
    to: '  if (false) {',
    expectFail: ['toSnapshot 快照转换与深度上限防爆'],
  },
  {
    name: 'rememberTerminalRun 放弃容量截断上限',
    file: 'src/lib/undo/recorder.ts',
    from: '  return [runId, ...kept].slice(0, MAX_TERMINAL_RUN_IDS);',
    to: '  return [runId, ...kept];',
    expectFail: ['rememberTerminalRun 终态 runId 去重、置顶与容量截断'],
  },
  {
    name: 'estimateTokens 放弃对空值的安全防御',
    file: 'src/lib/ai/agent.ts',
    from: "export function estimateTokens(text?: string): number {\n  if (!text) return 0;",
    to: 'export function estimateTokens(text?: string): number {\n  // no empty check',
    expectFail: ['estimateTokens 空值与异常安全回退为 0'],
  },
  {
    name: 'failureMessage 丢失空错误友好兜底说明',
    file: 'src/lib/open-url.ts',
    from: "  return `${describeTarget(url)}：${detail || '浏览器拒绝了这次打开'}`;",
    to: '  return `${describeTarget(url)}：${detail}`;',
    expectFail: ['failureMessage 打开失败友好提示格式化'],
  },
  {
    name: 'normalizeUrl 放弃对空值的安全防御',
    file: 'src/lib/ai/dedupe.ts',
    from: "export function normalizeUrl(u?: string): string {\n  if (!u) return '';",
    to: 'export function normalizeUrl(u?: string): string {\n  // no empty check',
    expectFail: ['normalizeUrl 与 buildDuplicateGroups 空值安全防御'],
  },
  {
    name: 'classifyOneUrl 放弃根路径与首页判断',
    file: "src/lib/ai/tools/organize.ts",
    from: '  if (depth === 0 || (depth === 1 && INDEX_FILE.test(last))) {',
    to: '  if (false) {',
    expectFail: ['classify_urls 分类正确', 'classifyOneUrl 启发式分类：覆盖各类深度与参数'],
  },
  {
    name: 'normalizeBaseUrl 放弃对空值的安全防御',
    file: 'src/lib/providers.ts',
    from: "export function normalizeBaseUrl(baseUrl?: string): string {\n  if (!baseUrl) return '';",
    to: 'export function normalizeBaseUrl(baseUrl?: string): string {\n  // no empty check',
    expectFail: ['normalizeBaseUrl 空值与异常安全回退为 ""'],
  },
  {
    name: 'getPreset 查找预设失效',
    file: 'src/lib/providers.ts',
    from: 'export function getPreset(id?: string): ProviderPreset | undefined {\n  if (!id) return undefined;\n  return PROVIDERS.find((p) => p.id === id);\n}',
    to: 'export function getPreset(id?: string): ProviderPreset | undefined {\n  return undefined;\n}',
    expectFail: ['getPreset 与 PROVIDERS 预设完整性校验'],
  },
  {
    name: 'update_bookmark_url 放弃文件夹修改拦截',
    file: "src/lib/ai/tools/crud.ts",
    from: "  if (!node.url) throw new Error('文件夹没有 URL，无法修改');",
    to: '  // no folder check',
    expectFail: ['update_bookmark_url 修改 URL 与文件夹防护'],
  },
  {
    name: 'assertFolder 放弃书签父级拦截',
    file: "src/lib/ai/tools/context.ts",
    from: "    if (node.url) throw new Error(`目标 ${parentId} 不是文件夹，无法作为父级`);",
    to: "    // no bookmark parent check",
    expectFail: ['assertFolder 校验与书签拦截'],
  },
  {
    name: 'getDeleteMode 放弃 confirm 安全回退',
    file: "src/lib/ai/tools/cleanup.ts",
    from: "    return cfg?.deleteMode ?? 'confirm';\n  } catch {\n    return 'confirm';",
    to: "    return 'auto';\n  } catch {\n    return 'auto';",
    expectFail: ['getDeleteMode：无配置或异常回退 confirm，明确 auto 返回 auto'],
  },
  {
    name: 'copyNodeDeep 放弃递归深度上限防护',
    file: "src/lib/ai/tools/crud.ts",
    from: "  if (depth > 64) {\n    throw new Error('复制节点嵌套层级超过 64 层，可能存在递归异常');\n  }",
    to: '  // no depth check',
    expectFail: ['copyNodeDeep 递归深度上限防护'],
  },
  {
    name: 'MUTATING_TOOLS 误把只读工具标记为写入',
    file: "src/lib/ai/tools/meta.ts",
    from: "export const MUTATING_TOOLS = new Set([\n  'create_folder',",
    to: "export const MUTATING_TOOLS = new Set([\n  'list_bookmarks',\n  'create_folder',",
    expectFail: ['MUTATING_TOOLS 动写工具集合与读类工具严格互斥'],
  },
  {
    name: 'executeTool 吞掉非法 JSON 参数（静默回落空对象）',
    file: 'src/lib/ai/tools.ts',
    from: "  } catch {\n    throw new Error('工具参数不是合法 JSON');\n  }",
    to: '  } catch {\n    args = {};\n  }',
    expectFail: ['executeTool 拒绝非法 JSON 参数'],
  },
  {
    name: 'executeTool 绕过未知工具报错（静默返回空结果）',
    file: 'src/lib/ai/tools.ts',
    from: "  const entry = TOOL_MAP[name];\n  if (!entry) throw new Error(`未知工具：${name}`);",
    to: '  const entry = TOOL_MAP[name];\n  if (!entry) return { result: "{}" };',
    expectFail: ['executeTool 拒绝未知工具'],
  },
  {
    name: 'executeTool 丢失 Zod 参数校验中文转译',
    file: 'src/lib/ai/tools.ts',
    from: "? `参数不合法：${e.issues.map((i) => i.message).join('；')}`",
    to: "? `ZodError: ${e.issues.map((i) => i.message).join('；')}`",
    expectFail: ['非法参数 → tool_error 且循环继续', 'executeTool 参数校验失败时转换为清晰的中文「参数不合法」提示'],
  },
  {
    name: 'sortFolder 放弃文件夹强制置顶',
    file: "src/lib/ai/tools/crud.ts",
    from: "    const folderDiff = (a.url ? 1 : 0) - (b.url ? 1 : 0);\n    if (folderDiff !== 0) return folderDiff;",
    to: '    // no folder pinning',
    expectFail: ['sort_folder 排序规则：文件夹强制置顶与子项不足提前返回'],
  },
  {
    name: 'DEFAULT_CONFIG deleteMode 安全默认值篡改',
    file: 'src/stores/configStore.ts',
    from: "  deleteMode: 'confirm',",
    to: "  deleteMode: 'auto',",
    expectFail: ['DEFAULT_CONFIG 关键安全默认值校验'],
  },
  {
    name: 'THEME_KEY 持久化键名篡改',
    file: 'src/stores/themeStore.ts',
    from: "export const THEME_KEY = 'markai.theme';",
    to: "export const THEME_KEY = 'theme';",
    expectFail: ['THEME_KEY 存储键名锁定为 markai.theme'],
  },
  {
    name: 'subtreeContains 放弃子孙深度递归查找',
    file: 'src/lib/bookmark-dnd.ts',
    from: '    if (child.id === id || subtreeContains(child, id, depth + 1)) return true;',
    to: '    if (child.id === id) return true;',
    expectFail: ['subtreeContains 递归深度与空 id 防御', 'isSelfOrDescendant 拦截深层后代'],
  },
  {
    name: 'TOOL_DEFINITIONS 破坏 additionalProperties: false 规范',
    file: 'src/lib/ai/prompts.ts',
    from: "          folderPath: { type: 'string', description: '文件夹路径（如\"书签栏 > 技术\"）' },\n          limit: { type: 'integer', description: '条数上限，默认 2000' },\n          offset: { type: 'integer', description: '跳过前 N 条（取上一批 nextOffset）' },\n        },\n        additionalProperties: false,",
    to: "          folderPath: { type: 'string', description: '文件夹路径（如\"书签栏 > 技术\"）' },\n          limit: { type: 'integer', description: '条数上限，默认 2000' },\n          offset: { type: 'integer', description: '跳过前 N 条（取上一批 nextOffset）' },\n        },\n        additionalProperties: true,",
    expectFail: ['所有工具定义参数严格遵守 additionalProperties: false 规范'],
  },
  {
    name: 'buildInstruction 丢失失效节点友好提示',
    file: 'src/lib/ai/context-menu.ts',
    from: "  if (!node) return { text: '', notice: '右键的书签已被删除或不可用，请重新选择。' };",
    to: "  if (!node) return { text: '' };",
    // 第一个变红的是 T40 的 notice 路径用例（它先于 T68 执行）；此前的 expectFail 写成 T68 那条
    // 但从未实跑过（只有锚点静态校验），2026-09-20 定向复核时才暴露，已按实际首败更正。
    expectFail: ['右键的书签已不存在时仍走 notice 路径'],
  },
  {
    name: 'Toast 队列不再限制硬上限（移除 slice 裁剪）',
    file: 'src/lib/toast.ts',
    from: 'toasts: [...s.toasts.slice(-3), { ...t, id, createdAt: Date.now() }]',
    to: 'toasts: [...s.toasts, { ...t, id, createdAt: Date.now() }]',
    expectFail: ['Toast 队列硬上限：连续推送大量通知仅保留最新 4 条，防 DOM 爆炸'],
  },
  {
    name: 'resolveConfig 遗漏 planMode 映射（后台轮次无法激活计划模式）',
    file: 'src/lib/providers.ts',
    from: '    planMode: saved?.planMode ?? false,',
    to: '    // planMode omitted',
    expectFail: ['resolveConfig：正确透传 planMode: true，缺省回落为 false'],
  },
  {
    name: '预算裁剪失效（超预算不再丢最旧）',
    file: 'src/lib/undo/journal.ts',
    from: '    if (total + size <= safeBudget) {',
    to: '    if (true) {',
    expectFail: ['预算内按新→旧保留，超出预算丢最旧的', '超预算时丢最旧的'],
  },
  {
    name: '单点过大时不再单独跳过（会牵连其他点）',
    file: 'src/lib/undo/journal.ts',
    from: '      droppedTooLarge.push(p);\n      continue;',
    to: '      droppedNoRoom.push(p);\n      continue;',
    expectFail: ['单点超预算时只跳过它'],
  },
  {
    name: '丢弃说明不再生成（静默丢弃）',
    file: 'src/lib/undo/journal.ts',
    from: "  return parts.length > 0 ? parts.join('；') : undefined;",
    to: '  return undefined;',
    expectFail: ['describeUndoTrim 把人话说明写全'],
  },
  {
    name: '写失败又被静默吞掉',
    file: 'src/lib/undo/recorder.ts',
    from: '    lastWriteError = { message: `撤销记录写入失败（${msg}），本次操作将无法撤销`, at: Date.now() };',
    to: '    lastWriteError = null;',
    expectFail: ['写入失败不再被吞掉'],
  },
  {
    name: 'notice 不再呈现给用户',
    file: 'src/stores/aiStore.ts',
    from: '        undoNotice: res.notice ?? null,',
    to: '        undoNotice: null,',
    expectFail: ['撤销提示不弹通知，只交给面板'],
  },
  {
    name: '撤销提示又开始弹通知（用户说的"每次打开都弹"）',
    file: 'src/stores/aiStore.ts',
    from: '        undoNoticeKind: res.noticeKind ?? \'info\',\n        undoUnknown: false,\n      });',
    to: '        undoNoticeKind: res.noticeKind ?? \'info\',\n        undoUnknown: false,\n      });\n      if (res.notice) pushToast(res.noticeTitle ?? \'这一步无法撤销\', { description: res.notice, variant: \'destructive\' });',
    expectFail: ['撤销提示不弹通知，只交给面板'],
  },
  {
    name: '旧的故障警告一直挂着（写盘早就恢复了还在说"无法撤销"）',
    file: 'src/lib/undo/recorder.ts',
    from: "  const notice = freshNotice || (state.noticeKind === 'info' ? state.notice : undefined);",
    to: '  const notice = freshNotice || state.notice;',
    expectFail: ['写盘恢复后不再挂着上一次失败的警告'],
  },
  {
    name: '删除不再记子树快照（回到"删除不可逆"）',
    file: 'src/lib/undo/mutations.ts',
    from: '    ...(captured?.snapshot ? { snapshot: captured.snapshot } : {}),',
    to: '',
    expectFail: [
      '删除记录了子树快照与位置锚点',
      '并发删除后撤销',
      '撤销删除文件夹',
      '自动清理一轮后撤销',
      '清空书签库后撤销',
    ],
  },
  {
    name: '删除还原后不做 old→new id 映射（顺序检查点对不上）',
    file: 'src/lib/undo/apply.ts',
    from: '        cp.order.map((id) => idMap.get(id) ?? id),',
    to: '        cp.order,',
    expectFail: ['并发删除后撤销', '撤销删除文件夹', '自动清理一轮后撤销', '清空书签库后撤销'],
  },
  {
    name: 'applyUndo 不执行父目录顺序检查点',
    file: 'src/lib/undo/apply.ts',
    from: '  for (const cp of target.orderCheckpoints ?? []) {',
    to: '  for (const cp of [] as { parentId: string; order: string[] }[]) {',
    expectFail: ['并发删除后撤销', '自动清理一轮后撤销'],
  },
  {
    name: 'cleanup_sweep 删除前不拍顺序检查点（并发删除顺序错乱）',
    file: "src/lib/ai/tools/cleanup.ts",
    from: "    // 删除前先给每个会失去子项的父目录拍一次\"动手前完整子序\"：\n    // 下面是 10 路并发删除，逐条下标/锚点都无法可靠还原顺序，撤销要靠这些检查点。\n    for (const p of new Set(targets.map((t) => t.parentId).filter((x): x is string => !!x))) {\n      await ensureOrderCheckpoint(p);\n    }",
    to: '    // reverted',
    expectFail: ['自动清理一轮后撤销'],
  },
  {
    name: '无快照的历史删除点不再被拒绝（会做"半撤销"）',
    file: 'src/lib/undo/journal.ts',
    from: '  return ops.filter((op) => op.kind === \'delete\' && !op.snapshot);',
    to: '  return [];',
    expectFail: ['undoReadiness：带快照的删除可撤', 'store 里的含删除撤销点被判定为不可撤销'],
  },
  {
    name: 'auto_categorize 退回逐条埋点（并发下标不构成一致历史）',
    file: "src/lib/ai/tools/organize.ts",
    from: '          await chrome.bookmarks.move(id, { parentId: folderId });',
    to: '          await jMove(id, { parentId: folderId });',
    expectFail: ['大库下的撤销点覆盖了全部写入，且并发批次只记一条', '5000+ 节点下撤销后整棵树（含顺序）与操作前逐节点一致'],
  },
  {
    name: 'moveBatch 撤销时不做顺序还原（只把节点搬回去）',
    file: 'src/lib/undo/apply.ts',
    from: '      await restoreParentOrder(op.fromParentId, op.order);',
    to: '      // reverted',
    expectFail: ['5000+ 节点下撤销后整棵树（含顺序）与操作前逐节点一致'],
  },
  {
    name: '批次按操作条数计权重（800 条显示成 1 项）',
    file: 'src/lib/undo/journal.ts',
    from: '  for (const op of ops) counts.set(op.kind, (counts.get(op.kind) ?? 0) + opWeight(op));',
    to: '  for (const op of ops) counts.set(op.kind, (counts.get(op.kind) ?? 0) + 1);',
    expectFail: ['批次按条数计权重'],
  },
  {
    name: 'applyUndo 把"指定 id 找不到"退化成撤销最新点',
    file: 'src/lib/undo/apply.ts',
    from: '  if (id && !target) {',
    to: '  if (false) {',
    expectFail: ['applyUndo 对不存在的 id 如实拒绝'],
  },
  {
    name: '撤销只发「最新那个」而不带展示点的 id',
    file: 'src/stores/aiStore.ts',
    from: "        type: 'undo:apply',\n        id: shown,",
    to: "        type: 'undo:apply',",
    expectFail: ['撤销显式针对 store 当前展示的撤销点'],
  },
  {
    name: '跨窗口不监听 markai.undo（按钮会留陈旧入口）',
    file: 'src/stores/aiStore.ts',
    from: '    if (changes[UNDO_STORAGE_KEY]) {',
    to: '    if (false) {',
    expectFail: ['别的窗口改动撤销点会触发本窗口 refreshUndo'],
  },
  {
    // ⚠️ 回滚值必须是**与版本无关**的假值：早期写死 '0.2.2'，一旦 package.json 升到 0.2.3
    //    它就变成"与清单不一致"，于是先红的是另一条断言（同样是有效证据，但预期名会失配）。
    name: 'appVersion 变成写死的常量',
    file: 'src/lib/version.ts',
    from: '    return chrome.runtime.getManifest().version;',
    to: "    return '0.0.0-hardcoded';",
    expectFail: [
      'appVersion 取的就是清单版本（与 package.json 一致）',
      'appVersion 跟随清单变化（不是写死的常量）',
    ],
  },
  {
    name: 'UI 又硬编码版本号（0.2.0→0.2.1 真实发生过的漂移）',
    file: 'src/components/options/config-form.tsx',
    from: "        <p>MarkAI v{appVersion()}</p>",
    to: "        <p>MarkAI v0.2.2</p>",
    expectFail: ['src 下没有硬编码的三段式版本号（防再次漂移）'],
  },
  {
    name: 'undoLast 把"零还原的拒绝"也报成成功（不再走如实提示分支）',
    file: 'src/stores/aiStore.ts',
    from: '        } else if (r.restored === 0) {',
    to: '        } else if (false) {',
    expectFail: ['撤销被拒时如实提示原因，不得谎报成功'],
  },
  {
    name: 'refreshUndo 忽略 background 返回的撤销点',
    file: 'src/stores/aiStore.ts',
    from: '        undoPoints: res.points,',
    to: '        undoPoints: [],',
    expectFail: ['store 里的含删除撤销点被判定为不可撤销'],
  },
  {
    name: '撤销同父移动时少了 index 换算（实测抓到的真实 bug）',
    file: 'src/lib/undo/apply.ts',
    from: '      if (node.parentId === op.fromParentId) {',
    to: '      if (false) {',
    expectFail: ['撤销后整棵树（含顺序）与操作前逐节点一致'],
  },
  {
    name: 'jMove 在移动之后才取旧下标',
    file: 'src/lib/undo/mutations.ts',
    from: '  const moved = await chrome.bookmarks.move(id, dest);',
    to: '  const moved = await chrome.bookmarks.move(id, dest);\n  if (node?.parentId) {\n    fromParentId = node.parentId;\n    const after = await chrome.bookmarks.getChildren(node.parentId);\n    fromIndex = after.findIndex((s) => s.id === id);\n  }',
    expectFail: ['jMove 记录的是移动前的父目录与下标', '撤销点记录了全部可逆操作', '撤销后整棵树（含顺序）与操作前逐节点一致'],
  },
  {
    name: 'jRemove 不标记含删除',
    file: 'src/lib/undo/mutations.ts',
    from: '  markDelete();',
    to: '',
    expectFail: ['删除记录了子树快照与位置锚点', '自动清理一轮后撤销'],
  },
  {
    name: 'jCreate 不记录新建',
    file: 'src/lib/undo/mutations.ts',
    from: "  recordOp({ kind: 'create', id: node.id, title: node.title || '(未命名)', isFolder: !node.url });",
    to: '  void node;',
    expectFail: ['撤销后整棵树（含顺序）与操作前逐节点一致', '撤销点记录了全部可逆操作'],
  },
  {
    name: 'agent 不结束事务（撤销点永不落盘）',
    file: 'src/lib/ai/agent.ts',
    from: "    await endUndoTransaction(params.messageId, { interrupted: params.signal.aborted });",
    to: "    // reverted: skip endUndoTransaction",
    expectFail: ['Agent 轮次自动产生撤销点'],
  },
  {
    name: '落点补偿 off-by-one（历史 bug：向后拖拽静默失效）',
    file: 'src/lib/bookmark-dnd.ts',
    from: "  return position === 'above' ? safe : safe + 1;",
    to: "  return position === 'below' ? Math.max(0, safe - 1) : safe;",
    expectFail: ['resolveDropIndex：上方=行下标', '向后拖一格真的生效'],
  },
  {
    name: '替身忽略 index（本次升级前的假替身）',
    file: 'tests/agent.test.ts',
    from: '    insertSiblingAt(node, target ?? childrenOf(dest.parentId).length);',
    to: '    insertSiblingAt(node, childrenOf(dest.parentId).length);',
    expectFail: ['move_bookmarks 保持输入顺序', '向后拖一格真的生效', '替身复现空操作'],
  },
  {
    name: 'move_bookmark 移动后才解析 fromPath',
    file: "src/lib/ai/tools/crud.ts",
    from: '  const fromPath = await resolvePath(bookmarkId);',
    to: '  const fromPath = "";',
    expectFail: ['move_bookmark fromPath 记录移动前路径'],
  },
  {
    name: 'resolvePath 把元根算进路径',
    file: "src/lib/ai/tools/context.ts",
    from: "    if (!node.parentId) break;\n    parts.unshift(node.title || '(未命名)');\n    cur = node.parentId;\n  }\n  return parts.join(' > ') || '(未知路径)';",
    to: "    parts.unshift(node.title || '(未命名)');\n    if (!node.parentId) break;\n    cur = node.parentId;\n  }\n  return parts.join(' > ') || '(未知路径)';",
    expectFail: ['路径不把元根渲染成'],
  },
  {
    name: 'check_urls skipped 聚合为数组',
    file: "src/lib/ai/tools/cleanup.ts",
    from: "  for (const u of skipped) out.push({ url: u, status: 'skipped', message: 'URL 格式无效，已跳过' });",
    to: "  if (skipped.length) out.push({ url: skipped, status: 'skipped', message: 'URL 格式无效，已跳过' });",
    expectFail: ['check_urls skipped 逐条输出'],
  },
  {
    name: 'move_bookmarks 缺文件夹循环校验',
    file: "src/lib/ai/tools/crud.ts",
    from: '      const node = (await chrome.bookmarks.get(id).catch(() => []))[0];\n      if (node && !node.url) await assertNoCycle(id, pid);\n',
    to: '',
    expectFail: ['move_bookmarks 拦截文件夹移入自身子树'],
  },
  {
    name: 'open_bookmarks 吞掉失败仍计数',
    file: "src/lib/ai/tools/crud.ts",
    from: '    try {\n      await chrome.tabs.create({ url: node.url, active: !background });\n      opened.push(node.title || node.url);\n    } catch {\n      // 单个标签页创建失败（如被浏览器拦截）只计成功数，不虚报 opened\n    }',
    to: '    await chrome.tabs.create({ url: node.url, active: !background });\n    opened.push(node.title || node.url);',
    expectFail: ['open_bookmarks 失败不虚报'],
  },
  {
    name: 'merge_folders 吞错仍 moved++',
    file: "src/lib/ai/tools/crud.ts",
    from: '      await jMove(child.id, { parentId: targetId });\n      moved++;\n    } catch {\n      // 单条移动失败不阻断整体，但要如实计数（原先吞错后仍 moved++ 会虚报成功数）\n      moveFailed++;\n    }',
    to: '      await jMove(child.id, { parentId: targetId }).catch(() => {});\n      moved++;\n    } catch {\n      moveFailed++;\n    }',
    expectFail: ['merge_folders 如实计数'],
  },
  {
    name: 'agent 调用点重复计入系统提示（预算虚高）',
    file: 'src/lib/ai/agent.ts',
    from: '  const usedTokens = () => estimateRequestTokens(apiMessages);',
    to: '  const usedTokens = () => fixedOverheadTokens() + estimateRequestTokens(apiMessages);',
    expectFail: ['预算记账正确时工具循环继续'],
  },
  {
    name: '计划确认不再与 abort 赛跑（轮次被中止后永久挂起）',
    file: 'src/lib/ai/plan-approval.ts',
    from: "    signal.addEventListener('abort', onAbort, { once: true });",
    to: '    void onAbort;',
    expectFail: ['轮次停在计划确认时被 abort，必须能结束（不能永远挂起）'],
  },
  {
    name: 'endUndoTransaction 不再校验轮次（迟到的收尾会偷走新轮次的事务）',
    file: 'src/lib/undo/recorder.ts',
    from: '  if (expectedRunId !== undefined && tx && tx.runId !== expectedRunId) return null;',
    to: '  if (false) return null;',
    expectFail: ['迟到的旧轮次收尾不得产出撤销点，也不得关闭新轮次的事务'],
  },
  {
    name: '预授权不再看已批准规模（声明 3 条却放行 200 条）',
    file: 'src/lib/ai/agent.ts',
    from: '    return stepCountOf(argsJson) <= declared;',
    to: '    return true;',
    expectFail: ['实际规模超过已批准上限时必须再次确认（批准范围不能被静默超出）'],
  },
  {
    name: '声明的条数又被静默丢掉（inferCount 不认 count 字段）',
    file: 'src/lib/ai/turn-plan.ts',
    from: '  if (typeof explicit === \'number\' && Number.isFinite(explicit) && explicit >= 0) {',
    to: '  if (false) {',
    expectFail: ['inferStepCount 认得显式的 count 数字（声明条数不会丢）'],
  },
  {
    name: '卡片又把"条数未声明"显示成确定数字',
    file: 'src/components/chat/chat-panel.tsx',
    from: "                    {step.countDeclared ? `${step.count} 项` : '条数未声明'}",
    to: "                    {`${step.count} 项`}",
    expectFail: ['UI：计划卡片渲染每步条数，且对"未声明条数"有如实文案'],
  },
  {
    name: 'planMode 不再把"先声明计划"写进系统提示（模型无从知道该声明）',
    file: 'src/lib/ai/agent.ts',
    from: "    config.planMode === true ? SYSTEM_PROMPT + PLAN_MODE_INSTRUCTION : SYSTEM_PROMPT;",
    to: '    SYSTEM_PROMPT;',
    expectFail: ['planMode 开启时，系统提示要求先声明整轮计划再动手'],
  },
  {
    name: '整轮预授权放行未声明的写操作（把安全边界交给模型自觉）',
    file: 'src/lib/ai/agent.ts',
    from: "            !withinGrant(tc.function.name, tc.function.arguments),",
    to: '            !turnGrant?.approved,',
    expectFail: ['已批准的声明之外的写操作，仍必须再次确认（不能靠模型自觉）'],
  },
  {
    name: '取消后不再阻断整轮（用户说过不要还继续追问）',
    file: 'src/lib/ai/agent.ts',
    from: '        if (turnGrant && !turnGrant.approved) {',
    to: '        if (false) {',
    expectFail: ['取消之后不再重复追问（用户已经说过不要，不该被再问一次）'],
  },
  {
    name: '确认登记表断线时按"批准"结算（面板关了反而放行）',
    file: 'src/lib/ai/plan-approval.ts',
    from: '      for (const settle of all) settle(false);',
    to: '      for (const settle of all) settle(true);',
    expectFail: ['cancelAll 把未决请求按"未批准"结算（绝不挂死一轮）'],
  },
  {
    name: '计划决定不再匹配 messageId（迟到的决定能批准别的轮次）',
    file: 'src/lib/ai/plan-approval.ts',
    from: '      const settle = pending.get(messageId);',
    to: '      const settle = [...pending.values()][0];',
    expectFail: ['对未知 messageId 的 resolve 返回 false（不命中）'],
  },
  {
    name: 'agent 不再走计划闸门（写操作在确认前就落库）',
    file: 'src/lib/ai/agent.ts',
    from: "      if (planEnabled && cls === 'write') {",
    to: '      if (false) {',
    expectFail: ['计划模式：发出 chat:plan 事件，且清单里是这一步的写操作'],
  },
  {
    name: '计划取消后仍继续执行（"取消"变成空话）',
    file: 'src/lib/ai/agent.ts',
    from: '      if (!approved) {',
    to: '      if (false) {',
    expectFail: ['计划模式取消：写操作零执行'],
  },
  {
    name: '轮次计划不再排除闸门类（propose_deletions 被二次延迟）',
    file: 'src/lib/ai/turn-plan.ts',
    from: "    if (classifyTool(s.name) !== 'write') continue;",
    to: "    if (classifyTool(s.name) === 'read' || classifyTool(s.name) === 'unknown') continue;",
    // 回滚后闸门类会进计划，先撞上"只保留写类"这条，再撞上"闸门类不进计划"——两条都是真信号
    expectFail: [
      'buildPlan：只保留写类，且保持原顺序',
      'buildPlan：闸门类不进计划（它本身就是"延迟的删除"）',
    ],
  },
  {
    name: '轮次计划丢了失败计数（部分失败被吞成成功）',
    file: 'src/lib/ai/turn-plan.ts',
    from: '      failed += 1;',
    to: '      failed += 0;',
    expectFail: ['applyPlan：单条失败不中断，并如实计数与带首个原因'],
  },
  {
    name: '轮次计划丢掉安全默认（未确认也会执行）',
    file: 'src/lib/ai/turn-plan.ts',
    from: '  if (opts.confirmed !== true) {',
    to: '  if (false) {',
    expectFail: ['applyPlan 默认不执行：未确认时 executor 零调用、并标 cancelled'],
  },
  {
    name: '快捷键打开侧边栏失败又静默（按了没反应）',
    file: 'src/entrypoints/background.ts',
    from: "        await toolbarError('MarkAI：侧边栏未能自动打开，请点扩展图标手动打开');",
    to: '        // reverted',
    expectFail: ['快捷键打开侧边栏失败时使用工具栏提示'],
  },
  {
    name: '删除预扫描又把读取失败当成"书签已不存在"（不确定被说成已达成）',
    file: 'src/lib/ai/deletion-executor.ts',
    from: '        throw new Error(\n          `无法确认该书签的状态（读取失败）：${e instanceof Error ? e.message : String(e)}`,\n        );',
    to: '        // reverted',
    expectFail: ['读取失败不得被当作"书签已不存在"而计入删除成功'],
  },
  {
    name: '复制后重命名失败又谎报标题（吞掉失败照样回报请求的标题）',
    file: "src/lib/ai/tools/crud.ts",
    from: '      renamed = false;\n      note = `副本已创建，但重命名失败（保留原标题）：${e instanceof Error ? e.message : String(e)}`;',
    to: '      renamed = true;\n      reportedTitle = title;',
    expectFail: ['复制后重命名失败时，不得声称副本已用请求的标题'],
  },
  {
    name: '主题保存失败又被静默吞掉（设置没保存却看不出）',
    file: 'src/stores/themeStore.ts',
    from: "      pushToast('主题设置没有保存成功', {",
    to: "      void e; if (false) pushToast('主题设置没有保存成功', {",
    expectFail: ['主题保存失败必须如实告知（不能静默丢弃设置）'],
  },
  {
    name: '批量移动丢掉了部分成功的计数（把"移了 2 项"说成整体失败）',
    file: 'src/lib/bookmarks/bulk.ts',
    from: '  const ok = results.filter((r) => r.status === \'fulfilled\').length;',
    to: '  const ok = results.length;',
    expectFail: ['moveMany：部分失败时仍数出成功项'],
  },
  {
    name: '部分失败又被报成全部成功（describeBulk 少了 failed 分支）',
    file: 'src/lib/bookmarks/bulk.ts',
    from: '  if (o.failed === 0) return { title: `已${action} ${o.ok} 项${where}`, opts: { variant: \'success\' } };',
    to: '  if (true) return { title: `已${action} ${o.ok} 项${where}`, opts: { variant: \'success\' } };',
    expectFail: [
      'describeBulk：部分成功 → destructive 且报出「X 项，Y 项失败」',
      'moveManyWithToast：部分失败时如实报「已移动 X 项，Y 项失败」',
    ],
  },
  {
    name: '打开链接失败又被吞掉（用户点了没反应）',
    file: 'src/lib/open-url.ts',
    from: "    pushToast('无法打开链接', { description: failureMessage(url, e), variant: 'destructive' });",
    to: '    void e;',
    expectFail: ['单个链接打开失败必须给出可见反馈'],
  },
  {
    name: '批量打开又重新无条件报成功（把部分失败说成全部打开）',
    file: 'src/lib/open-url.ts',
    from: '  if (failed === 0) {',
    to: '  if (true) {',
    expectFail: [
      '批量部分失败必须如实报出「X 个成功、Y 个失败」',
      '批量部分失败时不得出现"全部成功"式的 success 提示',
    ],
  },
  {
    name: '恢复时不再查 runId 终态（已消费的点会被残留 pending 复活成新点）',
    file: 'src/lib/undo/recorder.ts',
    from: '  if (state.terminalRunIds.includes(pending.runId)) {',
    to: '  if (false) {',
    expectFail: ['已终结 runId 的残留 pending 不得被提升成新的可执行点'],
  },
  {
    name: '消费点时不记终态（移除与记账不再原子）',
    file: 'src/lib/undo/recorder.ts',
    from: '  const terminal = point ? rememberTerminalRun(state.terminalRunIds, point.runId) : state.terminalRunIds;',
    to: '  const terminal = state.terminalRunIds;',
    expectFail: ['消费成功后，该 runId 被记为持久终态'],
  },
  {
    name: '撤销执行互斥被移除（重叠请求会各自重建一份子树）',
    file: 'src/lib/undo/apply.ts',
    from: '  if (inFlight.has(target.id)) {',
    to: '  if (false) {',
    expectFail: ['同一撤销点正在执行时，重叠的第二次请求必须被立即拒绝'],
  },
  {
    name: '消费写失败重新落进成功提示（把"记录没更新"说成"已撤销"）',
    file: 'src/stores/aiStore.ts',
    from: '      if (!r.ok) {',
    to: '      if (!r.ok && r.restored === 0) {',
    expectFail: ['消费写失败必须如实告警，绝不显示成功'],
  },
  {
    name: '读取撤销记录失败重新被当成"没有记录"（不确定性被说成确定）',
    file: 'src/stores/aiStore.ts',
    from: "      // SW 已回收、消息通道失败等：状态未知。列表可以是空的，但必须带 unknown 标记，\n      // 让面板说\"读取失败\"而不是\"没有可撤销的操作\"。\n      set({ undoPoints: [], undoNotice: null, undoNoticeAt: null, undoUnknown: true });",
    to: '      set({ undoPoints: [], undoNotice: null, undoNoticeAt: null });',
    expectFail: ['读取撤销记录失败时，必须标出"状态未知"而不是清成空的'],
  },
  {
    name: '文件夹逆操作退回递归 removeTree（回放中途失败会毁掉残留内容）',
    file: 'src/lib/undo/apply.ts',
    from: '      await chrome.bookmarks.remove(op.id);\n      return;',
    to: '      await chrome.bookmarks.removeTree(op.id);\n      return;',
    expectFail: ['回放中途失败留下非空文件夹时，绝不递归删除里面的内容'],
  },
  {
    name: '撤销新建文件夹不再预检内容（会递归删除后来移入的数据）',
    file: 'src/lib/undo/apply.ts',
    from: '  const conflicts = await findFolderRemovalConflicts(target);\n  if (conflicts.length > 0) {',
    to: '  const conflicts: FolderRemovalConflict[] = [];\n  if (conflicts.length > 0) {',
    expectFail: ['文件夹里有后来移入的内容时，撤销必须被拒绝'],
  },
  {
    name: '后端不再拒绝非最新撤销点（会跨轮次递归删除后来移入的数据）',
    file: 'src/lib/undo/apply.ts',
    from: '  if (id && target.id !== points[0]?.id) {',
    to: '  if (false) {',
    expectFail: ['非最新撤销点被拒绝且没有任何副作用'],
  },
  {
    name: '替身 remove 重新允许删非空目录（会让「撤销新建文件夹」冲突测试假绿）',
    file: 'tests/agent.test.ts',
    from: '    assert.equal(childrenOf(id).length, 0, `remove: 文件夹 ${id} 非空，应使用 removeTree`);',
    to: '    // reverted (旧的假替身：非空目录也照删)',
    expectFail: ['替身 remove 必须拒绝非空文件夹'],
  },
  {
    name: 'aiStore 重试未排除被重试的 user 消息',
    file: 'src/stores/aiStore.ts',
    from: '    const source = get().messages;\n    const history = (opts?.replaceLastUser ? source.slice(0, -1) : source).slice(-HISTORY_LIMIT);',
    to: '    const history = get().messages.slice(-HISTORY_LIMIT);',
    expectFail: ['重试时历史排除被重试的 user 消息'],
  },
  {
    name: 'themeStore.load 读取失败又被静默吞掉（回落到 system 却不告知）',
    file: 'src/stores/themeStore.ts',
    from: "      pushToast('无法读取主题设置', {",
    to: "      void 0; if (false) pushToast('无法读取主题设置', {",
    expectFail: ['themeStore.load 读取失败时必须给出警告提示（不静默回落）'],
  },
  {
    // 真实故障：菜单项曾用 contexts: ['bookmark']（Firefox 独有取值），
    // Chrome 于是把 5 项全部拒绝——症状只有控制台一条未捕获的 Promise 拒绝。
    name: '菜单项退回 Chrome 不支持的 bookmark 上下文（右键入口整体消失）',
    file: 'src/lib/ai/context-menus.ts',
    from: "  { id: 'markai:open', title: '打开 MarkAI 管理面板', contexts: ['action'] },",
    to: "  { id: 'markai:open', title: '打开 MarkAI 管理面板', contexts: ['bookmark'] },",
    expectFail: ['所有菜单项只用 Chrome 支持的上下文'],
  },
  {
    name: '注册失败又被静默吞掉（失败项不记账）',
    file: 'src/lib/ai/context-menus.ts',
    from: '      failed.push({ id: spec.id, message: e instanceof Error ? e.message : String(e) });',
    to: '      void e;',
    expectFail: ['MV3 的 Promise 拒绝被如实记账'],
  },
  {
    name: '扩展图标右键无书签上下文时退回失效提示（用户点「整理全部书签」却被告知书签已删除）',
    file: 'src/lib/ai/context-menu.ts',
    from: "  if (menuItemId === 'markai:open') return { text: '' };",
    to: '  // reverted',
    expectFail: ['扩展图标右键没有 bookmarkId'],
  },
  {
    name: '中栏文件夹子项数回退到 node.children（getChildren/search 不填充 → 恒为 0 项）',
    file: 'src/components/bookmark-list/bookmark-list.tsx',
    from: "            {folderCount === undefined ? '文件夹' : `文件夹 · ${folderCount} 项`}",
    to: '            文件夹 · {node.children?.length ?? 0} 项',
    expectFail: ['中栏文件夹子项数不得取自 getChildren/search 返回的 node.children'],
  },
  {
    name: '流被截断却当成正常结果（半截工具参数被当成真实调用发出去）',
    file: 'src/lib/ai/client.ts',
    from: "  if (!result.completed && (!result.argsComplete || result.pendingTail)) {\n    throw new ChatError('AI 回复在传输中被截断，工具调用参数不完整。');\n  }",
    to: '  // reverted: 截断不再被视为失败',
    expectFail: ['回复中途被截断：整轮重发'],
  },
  {
    name: '重发前不通知 UI 作废旧文本（两段回复首尾相接）',
    file: 'src/lib/ai/client.ts',
    from: '        handlers.onRestart?.();',
    to: '        // reverted: 不再通知 UI',
    expectFail: ['重发前必须回调 onRestart'],
  },
  {
    name: '上下文窗口回到"一律 1M"（128K 模型拿到 8 倍预算，护栏永不触发）',
    file: 'src/lib/providers.ts',
    from: "  return clamp(explicit ?? known, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW, known);",
    to: "  return clamp(explicit ?? 1_048_576, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW, 1_048_576);",
    // 实际首败是 T15 这条（它先于"显式值优先"那条执行）——按实测首败写，别写想当然的名字
    expectFail: ['resolveConfig 未填回落到预设（上下文窗口跟随模型）'],
  },
  {
    name: 'SSE 末尾残留的半截行不再被记为 pendingTail',
    file: 'src/lib/ai/stream.ts',
    from: '      const pendingTail = pendingData !== null;',
    to: '      const pendingTail = false;',
    expectFail: ['最后一个 SSE 行被拦腰截断'],
  },
  {
    // 对应真实故障：chat-panel 的撤销徽标用 bg-primary，而 main.css 从未定义 primary。
    // Tailwind v4 对未定义颜色静默不生成 CSS，编译/测试/构建全绿，只有真机才看出徽标没背景色。
    name: '自定义色只在浅色定义（深色下 bg-bubble 静默沿用近白底，浅底深字）',
    file: 'src/assets/main.css',
    from: "  --color-bubble: #19202a;",
    to: "  /* reverted: no dark bubble */",
    expectFail: ['深色主题必须与浅色定义同一套 token'],
  },
  {
    name: '深色主题底色回到紫色系（与浅色 Slate 铁律不同源，两套主题像两个产品）',
    file: 'src/assets/main.css',
    from: "  --color-background: #0d1016;",
    to: "  --color-background: #0f0911;",
    expectFail: ['深色主题底色不得偏紫'],
  },
  {
    // 滑块退回原生外观：webkit 与 moz 两套伪元素在 main.css 里是**交错**排列的
    // （不能写成连续块，锚点会匹配不到、反证直接 SKIP）。删掉 moz 侧的把手规则，
    // Firefox 上滑块就退回浏览器默认的方块 + 系统灰轨道。
    name: '滑块只剩 -webkit 伪元素（Firefox 上退回原生外观）',
    file: 'src/assets/main.css',
    from: `.markai-slider::-moz-range-thumb {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: var(--color-card);
  border: 2px solid var(--color-accent);
  box-shadow: 0 1px 2px rgb(16 24 40 / 0.2);
  transition:
    transform 100ms ease,
    box-shadow 100ms ease;
}
`,
    to: '/* reverted: moz 侧把手规则被删除 */\n',
    expectFail: ['滑块必须走 Slider 基元 + .markai-slider 样式'],
  },
  {
    // 真实故障：manifest 没有 key → Chrome 用加载目录的绝对路径派生扩展 ID →
    // chrome.storage.local 按 ID 隔离 → 每次更新都读不到 API Key / 模型 / 对话记录。
    // 没有任何运行时错误，只有用户投诉"每次都要重填配置"。
    name: 'manifest 的 key 被删（扩展 ID 随加载目录变化 → 每次更新都丢配置）',
    file: 'wxt.config.ts',
    from: "    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA3TNHgP/OL3lqvdwJtL3B0lTr5/8nXIa40wuUhuTAHCWAXU5KiPpXL+PqpYjbRLRFt2bvuHIDj2mlI+2kdIreMlfTEpAKzOiloTJ2rFf2sap+ZQth8uASTY0eX0+Ln7+wi3NHk5wI1TaFx8gFdRiXEPqSwdtkx7sWMBgtT2sdTFjrZ/BOlBDmvt+NHW+0Hb5A4j87FfJXdIYF7L2V5MpVRy0DK/DxmS3jzwxInBqbABE19l7CeeI81VBjKR+wDFQPI/516E55SjeBxpc2Tfm2ZshdGYVtaD3ax5AXE+swC2+D7doGsO2uMZOYi2eGasK6mzVgbgQ14uEfLr8t7ndSQwIDAQAB',\n",
    to: '    // reverted: key 被删除\n',
    expectFail: ['manifest 必须固定 key'],
  },
  {
    name: '扩展私钥目录 .keys/ 被移出 .gitignore（私钥泄漏即可伪造同 ID 扩展）',
    file: '.gitignore',
    from: '.keys/',
    to: '# reverted: .keys/ 不再被排除',
    expectFail: ['扩展签名的私钥不得进版本库'],
  },
];

/**
 * 定向复核：`node scripts/falsify.mjs --only=关键字`（可多次给，命中用例名即选）。
 * 存在的理由：全量 161 条 ≈ 1 小时（每条都要跑一遍全量测试），而"刚改过哪几处实现"
 * 通常只关心那几条；没有这个开关时，验一条也得等一小时，实际结果就是**没人验**。
 * 不带 `--only` 时行为完全不变（跑全量）。
 */
const only = process.argv
  .filter((a) => a.startsWith('--only='))
  .map((a) => a.slice('--only='.length))
  .filter(Boolean);
const selected = only.length ? cases.filter((c) => only.some((k) => c.name.includes(k))) : cases;

let allGood = true;

/**
 * 中断自保（两层）。
 *
 * 本脚本会**真实改写工作区源码**，原本只靠 `finally` 恢复——但 `finally` 挡不住
 * 进程被杀：SIGTERM/SIGINT 有信号处理兜底，**SIGKILL / 进程组回收则什么都跑不了**。
 * 被中断后源码停在"回滚态"，而它看起来完全像真代码：下一次跑测试会看到**假的失败**。
 * 本项目真实踩过两次：被回滚掉的 `await drainPendingWrites();` 与一处
 * `setErrorHint` 早退留在工作区，分别让一个无关的 pending 写入竞态用例稳定变红、
 * 让两条反证用例给出 `RED?`（失败集合为空）。定位它们花的时间远超跑一遍反证。
 *
 * 因此：
 * 1. **落盘备份**（`.falsify-pending.json`）：改写前写下「文件 + 原文」，
 *    恢复后删掉；即使被 SIGKILL 也能在**下次启动时自愈**（不依赖任何信号处理）；
 * 2. **信号处理**：SIGINT/SIGTERM/SIGHUP 优雅还原后退出，不留半截状态。
 */
const BACKUP = `${REPO}/.falsify-pending.json`;
let patched = null; // { path, orig }

function clearBackup() {
  try {
    unlinkSync(BACKUP);
  } catch {
    /* 不存在即无需清理 */
  }
}

function restorePatched() {
  if (!patched) return;
  try {
    writeFileSync(patched.path, patched.orig);
  } catch {
    /* 还原失败也继续退出：不能让信号处理本身卡住 */
  }
  patched = null;
  clearBackup();
}

// 上一次被强杀留下的回滚态：先自愈再继续，避免"用被污染的源码"跑反证
try {
  const stale = JSON.parse(readFileSync(BACKUP, 'utf8'));
  if (stale?.file && typeof stale.orig === 'string') {
    writeFileSync(`${REPO}/${stale.file}`, stale.orig);
    console.log(`⚠️  上次运行被强制中断，已自动还原 ${stale.file}（否则反证会用被回滚的源码跑）`);
  }
} catch {
  /* 没有备份文件 = 上次正常结束 */
}
clearBackup();

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    const where = patched?.path ?? null;
    restorePatched();
    console.log(
      `\n⚠️  收到 ${sig}：${where ? `已把 ${where} 还原为原文` : '当前没有待还原的文件'}，退出。`,
    );
    process.exit(130);
  });
}
process.on('exit', restorePatched);
process.on('uncaughtException', (e) => {
  restorePatched();
  console.error(e);
  process.exit(1);
});

if (only.length) {
  console.log(`定向复核：${selected.length} / ${cases.length} 条（--only=${only.join(' --only=')}）\n`);
}
if (selected.length === 0) {
  console.log('⚠️  --only 没有命中任何用例：请检查关键字（命中规则是"用例名包含该关键字"）');
  allGood = false;
}

for (const c of selected) {
  const path = `${REPO}/${c.file}`;
  const orig = readFileSync(path, 'utf8');
  if (!orig.includes(c.from)) {
    console.log(`SKIP   ${c.name}  —— 未找到回滚锚点（源码被重构过？请同步 cases）`);
    allGood = false;
    continue;
  }
  patched = { path, orig };
  writeFileSync(BACKUP, JSON.stringify({ file: c.file, orig }));
  writeFileSync(path, orig.replace(c.from, c.to));
  let red = false;
  let out = '';
  try {
    execSync('npx tsx tests/agent.test.ts', { cwd: REPO, stdio: 'pipe' });
  } catch (e) {
    red = true;
    out = `${e.stdout ?? ''}${e.stderr ?? ''}`;
  } finally {
    writeFileSync(path, orig);
    patched = null;
    clearBackup();
  }

  const failed = out
    .split('\n')
    .filter((l) => l.trim().startsWith('✘') || l.includes('  ✘ '))
    .map((l) => l.replace(/.*✘\s*/, '').trim());
  const hit = failed.find((f) => c.expectFail.some((e) => f.startsWith(e)));
  if (red && hit) {
    console.log(`RED ✔  ${c.name}\n         → 失败用例「${hit}」`);
  } else if (red) {
    console.log(`RED? ~  ${c.name}\n         → 变红但失败用例不在预期内：${JSON.stringify(failed.slice(0, 3))}`);
    allGood = false;
  } else {
    console.log(`GREEN ✘  ${c.name}  —— 回滚后仍然全绿：该测试是假绿！`);
    allGood = false;
  }
}

try {
  execSync('npx tsx tests/agent.test.ts', { cwd: REPO, stdio: 'pipe' });
  console.log('\n恢复后全绿 ✔');
} catch {
  console.log('\n恢复后测试未通过 ✘');
  allGood = false;
}
console.log(
  allGood
    ? only.length
      ? `\n定向复核通过：${selected.length} 条回滚后都按预期变红 ✔（**这不是全量结论**，全量共 ${cases.length} 条）`
      : `\n反证完成：${cases.length} 条测试都能被对应回滚证伪 ✔`
    : '\n反证存在缺口 ✘',
);
process.exit(allGood ? 0 : 1);
