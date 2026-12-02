/**
 * MarkAI 真机冒烟（CDP，零依赖）
 *
 * ── 为什么重写 ──
 *
 * 上一版有 97 项检查，看起来覆盖很全，实际有两个硬伤：
 *
 * 1. **它绑文案**：`button[title="整理记录"]`、`text.includes('补整理已有书签')`……
 *    UI 一改（哪怕只是把按钮收进菜单）就红一片，红的还不是功能坏了。
 *    改一次界面要花半天修测试，改完还不敢确定测的是不是真东西。
 * 2. **它重复单测**：`tests/agent.test.ts` 有 680+ 条断言在测业务契约
 *    （撤销语义、整理决策、打分排序……），e2e 里再测一遍"面板上有没有这行字"
 *    毫无增益，只是把两套东西绑在一起，一起变脆。
 *
 * 所以这一版只回答一个问题：**在真实浏览器里，这些操作能不能点通。**
 * 业务逻辑对不对，归单测；这一层只测"扩展加载了、API 通了、点了有反应"。
 *
 * ── 约定 ──
 *
 * - 选择器一律走 `data-testid`（见各组件），不依赖文案与样式；
 * - **默认 headless**（`MARKAI_E2E_HEADED=1` 才开窗口）——
 *   早先每跑一次就在前台弹一个 Chrome，这件事比测试失败更烦人；
 * - 失败时打印**页面现场**（有哪些对话框、当前视图、书签数），
 *   而不是只丢一个 `false`。
 *
 * 用法：
 *   node scripts/e2e-smoke.mjs              # 全部（约 1 分钟）
 *   MARKAI_E2E_HEADED=1 node scripts/...    # 开窗口看
 *   CHROME_BIN=/path/to/chrome node ...     # 指定支持 --load-extension 的 Chrome
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';

const CDP_PORT = process.env.MARKAI_CDP_PORT || 9333;
const CDP = `http://127.0.0.1:${CDP_PORT}`;
const OUT_DIR = new URL('../.output/chrome-mv3', import.meta.url).pathname;
const DEFAULT_CHROME =
  '/Users/xalor/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const CHROME = process.env.CHROME_BIN || DEFAULT_CHROME;
const EXT_ID = 'ojlfhclcoecgjbgklbjcbcfbjjjlhjhd';
const PAGE_URL = `chrome-extension://${EXT_ID}/page.html`;
const PROFILE = `/tmp/markai-e2e-${process.pid}`;
const HEADED = process.env.MARKAI_E2E_HEADED === '1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const slowCalls = [];
const RUN_START = Date.now();

function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
}

function launchChrome() {
  if (!existsSync(CHROME)) {
    throw new Error(`找不到 Chrome：${CHROME}（用 CHROME_BIN 指定支持 --load-extension 的版本）`);
  }
  return spawn(
    CHROME,
    [
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${PROFILE}`,
      '--disable-extensions-except=' + OUT_DIR,
      '--load-extension=' + OUT_DIR,
      `--remote-debugging-port=${CDP_PORT}`,
      '--window-size=1280,900',
      /*
       * 磁盘紧张时的自保：这台机器曾只剩 ~130MB 可用，
       * Chrome 默认缓存会写几十 MB 把 /tmp 挤爆，导致 e2e 中途崩溃
       * （表现为「E2E 结果（不完整 · 执行中断）」+ 某条用例莫名失败）。
       * 1MB 磁盘缓存对冒烟测试的正确性没有任何影响。
       */
      '--disk-cache-size=1048576',
      '--disable-application-cache',
      '--disable-background-networking',
      /*
       * Chrome 158 起书签改走加密存储（EncryptedBookmarks），密钥由 macOS Keychain 提供。
       * 自动化 profile 在无人值守时弹不出 Keychain 授权，`chrome.bookmarks.*` 会**永久挂起**
       * （回调不触发、Promise 不 resolve、lastError 为空）——表现为 e2e 卡在造数据那一步。
       * mock keychain 让加密层用进程内密钥，书签 API 才能正常返回。
       */
      '--use-mock-keychain',
      // 默认 headless：不弹窗、不抢焦点（Chrome 112+ 的 new headless 支持扩展）
      ...(HEADED ? [] : ['--headless=new']),
      'about:blank',
    ],
    { stdio: 'ignore', detached: false },
  );
}

class Session {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
    });
  }
}

async function main() {
  mkdirSync(new URL('../.output', import.meta.url).pathname, { recursive: true });
  const child = launchChrome();
  const cleanup = () => {
    try {
      child?.kill('SIGTERM');
    } catch {
      /* 已退出 */
    }
    try {
      rmSync(PROFILE, { recursive: true, force: true });
    } catch {
      /* 删不掉也不影响结论 */
    }
  };
  process.on('exit', cleanup);
  process.on('SIGINT', () => {
    cleanup();
    process.exit(130);
  });

  let crashed = null;
  try {
    await run();
  } catch (e) {
    /*
     * **跑挂 ≠ 通过**。
     *
     * 早先这里只有 finally：`process.exit(process.exitCode || 0)` 会在异常传播前先退出，
     * 于是「脚本中途抛异常」被报成「N 项通过」+ 退出码 0 —— 崩溃伪装成绿灯，
     * 比测试失败危险得多（表现为"检查项少了几条"，很容易被当成正常）。
     */
    crashed = e;
  } finally {
    const failed = results.filter((r) => !r.ok);
    /*
     * 首行必须**自己**就看得出完不完整。
     *
     * 实测踩过：一次偶发中断只跑了 72 项，脚本确实把 exitCode 设成 1 并打印了
     * 「E2E 执行中断」，但首行仍是「E2E 结果：72/72 通过」——用 grep 取这一行、
     * 或快速扫一眼的人会直接读成"全绿"。崩溃伪装成绿灯比失败更危险，
     * 所以把「不完整」写进首行，而不是只靠下面的补充说明。
     */
    const passedCount = results.length - failed.length;
    const headline = crashed
      ? `E2E 结果（不完整 · 执行中断）：${passedCount}/${results.length} 已完成项通过`
      : `E2E 结果：${passedCount}/${results.length} 通过`;
    console.log(`\n${headline} · ${((Date.now() - RUN_START) / 1000).toFixed(1)}s`);
    if (slowCalls.length) {
      console.log('\n— 慢调用（≥400ms）—');
      for (const c of [...slowCalls].sort((a, b) => b.ms - a.ms).slice(0, 5)) {
        console.log(`  ${String(c.ms).padStart(5)}ms  ${c.head}`);
      }
    }
    if (crashed) {
      console.log(`\nE2E 执行中断：${crashed instanceof Error ? crashed.message : String(crashed)}`);
      console.log('（上面是中断前已完成的部分；中断不等于通过）');
      process.exitCode = 1;
    }
    if (failed.length) {
      console.log('失败项：' + failed.map((f) => f.name).join(' | '));
      process.exitCode = 1;
    }
    cleanup();
    process.exit(process.exitCode || 0);
  }
}

async function run() {
  /* ── 连接 CDP ── */
  let ws = null;
  for (let i = 0; i < 80; i++) {
    try {
      const list = await (await fetch(CDP + '/json/list')).json();
      const page = list.find((t) => t.type === 'page');
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        break;
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  if (!ws) throw new Error('CDP 未就绪：Chrome 没有在端口 ' + CDP_PORT + ' 上暴露调试目标');
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  const cdp = new Session(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  const { targetId } = await cdp.send('Target.createTarget', { url: PAGE_URL });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  /** 在页面里求值；失败时带上异常文本，别只丢一句 false */
  const ev = async (expression) => {
    const t0 = Date.now();
    const res = await cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      sessionId,
    );
    const ms = Date.now() - t0;
    if (ms >= 400) slowCalls.push({ ms, head: String(expression).replace(/\s+/g, ' ').slice(0, 70) });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate failed');
    }
    return res.result?.value;
  };

  const waitFor = async (fn, timeoutMs = 5000, intervalMs = 120) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return true;
      await sleep(intervalMs);
    }
    return false;
  };

  /**
   * 通过「更多」菜单打开面板。
   *
   * 0.2.35 把顶栏那排按钮收进了 `⋯` 菜单，所以任何"点某个顶栏按钮"的老写法都会落空。
   * 这个 helper 放在 run() 作用域里，后面的段落都能用；菜单已开时不会再点一次（否则会关掉）。
   */
  const openMenuItem = async (label) => {
    await ev(`(() => {
      if (!document.querySelector('[data-testid="more-menu"]')) {
        document.querySelector('[data-testid="more-trigger"]')?.click();
      }
      return true;
    })()`);
    await sleep(300);
    /*
     * 种子书签也必须删掉：它们留在书签栏会把列表拉长，
     * 后面用 Home + 12 次 ArrowDown 找"后台打开靶"的用例就再也找不着（实测踩过）。
     */
    await ev(`(async () => {
      const hits = await chrome.bookmarks.search('bulkcap');
      for (const h of hits) {
        if (!h.url || !h.url.includes('bulkcap.example')) continue;
        await chrome.bookmarks.remove(h.id).catch(() => {});
      }
      return true;
    })()`);
    await sleep(500);
    const clicked = await ev(`(() => {
      const hit = [...document.querySelectorAll('[role="menuitem"]')]
        .find((b) => (b.textContent || '').includes(${JSON.stringify(label)}));
      if (!hit) return false;
      hit.click();
      return true;
    })()`);
    await sleep(500);
    return clicked;
  };

  /** 截图/断言前确认面板真的开了：没开就抛错，别让后续断言在错误的页面上跑 */
  const requireOpen = async (testId) => {
    const ok = await waitFor(async () => await ev(`!!document.querySelector('[data-testid="${testId}"]')`), 4000);
    if (!ok) throw new Error(`面板 ${testId} 没有打开`);
    return true;
  };

  /** 页面现场：失败时用来说明"到底停在哪一步" */
  const snapshot = () =>
    ev(`(() => ({
      url: location.pathname,
      dialogs: [...document.querySelectorAll('[role="dialog"]')].map(d => d.getAttribute('data-testid') || d.getAttribute('aria-label') || '?'),
      topbar: !!document.querySelector('[data-testid="topbar"]'),
      rows: document.querySelectorAll('[data-testid="row"]').length,
      treeNodes: document.querySelectorAll('[data-testid="tree-node"]').length,
      sort: document.querySelector('[data-testid="sort"]')?.value ?? null,
      search: document.querySelector('[data-testid="search"]')?.value ?? null,
    }))()`);

  await waitFor(() => ev(`!!document.querySelector('[data-testid="topbar"]')`), 15000);
  await sleep(600);

  /* ══════════ 1. 扩展加载与顶栏 ══════════ */
  console.log('\n[1] 扩展加载 / 顶栏');
  {
    const bar = await ev(`(() => {
      const header = document.querySelector('[data-testid="topbar"]');
      if (!header) return null;
      return {
        testids: [...header.querySelectorAll('[data-testid]')].map(e => e.getAttribute('data-testid')),
        buttons: header.querySelectorAll('button').length,
        inputs: header.querySelectorAll('input').length,
      };
    })()`);
    check('扩展在真实 Chrome 里加载成功（顶栏渲染）', !!bar, JSON.stringify(bar));
    check('顶栏只有一个搜索框', bar?.inputs === 1, `实际 ${bar?.inputs}`);
    check('顶栏有「更多」入口', bar?.testids?.includes('more-trigger') === true, JSON.stringify(bar?.testids));
    check('顶栏控件收敛（≤3 个可点元素）', (bar?.buttons ?? 99) <= 3, `实际 ${bar?.buttons} 个 button`);
  }

  /* ══════════ 2. 造数据 ══════════ */
  const seed = await ev(`(async () => {
    const bar = (await chrome.bookmarks.getTree())[0].children.find(c => c.id === '1');
    const folder = await chrome.bookmarks.create({ parentId: bar.id, title: 'E2E 冒烟' });
    const a = await chrome.bookmarks.create({ parentId: folder.id, title: 'Alpha 文档', url: 'https://alpha.example.com/a' });
    await new Promise(r => setTimeout(r, 30));
    const b = await chrome.bookmarks.create({ parentId: folder.id, title: 'Beta 指南', url: 'https://beta.example.org/b' });
    return { folderId: folder.id, ids: [a.id, b.id] };
  })()`);
  await sleep(800);

  console.log('\n[2] 书签树与列表');
  {
    await ev(`(() => { document.querySelector('[data-testid="tree-node"]')?.closest('[role="tree"]')?.focus?.(); return true; })()`);
    // 树默认收起：先看收起态，再展开
    const collapsed = await ev(`document.querySelectorAll('[data-testid="tree-node"]').length`);
    const opened = await ev(`(async () => {
      const btn = document.querySelector('button[title="展开书签树"], button[aria-label="展开书签树"]');
      if (btn) btn.click();
      await new Promise(r => setTimeout(r, 400));
      return document.querySelectorAll('[data-testid="tree-node"]').length;
    })()`);
    check('书签树可展开（默认收起，点开后出现节点）', opened > 0, `收起 ${collapsed} → 展开 ${opened}`);
  }
  {
    const listOk = await waitFor(() => ev(`document.querySelectorAll('[data-testid="row"]').length >= 1`), 6000);
    const rows = await ev(`document.querySelectorAll('[data-testid="row"]').length`);
    check('中栏列表渲染出书签行', listOk && rows >= 1, `实际 ${rows} 行`);
  }

  /* ══════════ 3. 搜索（唯一入口） ══════════ */
  console.log('\n[3] 统一搜索');
  {
    /*
     * 搜索是最高频的交互，但这条用例原来只断言"有结果"（rows >= 1）——
     * 哪怕过滤完全失效、列出全部书签，它也一样绿。
     * 改成前后对比：过滤后行数必须**变少**，且每一行都含关键词。
     */
    const typeSearch = async (q) => {
      await ev(`(() => {
        const input = document.querySelector('[data-testid="search"]');
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(q)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(600);
    };
    /*
     * 取标题用 `title` 属性而不是 innerText：搜索结果会把匹配词拆成多个 span，
     * innerText 就不再有换行，split 出来的第一"行"会是碎块（实测拿到 "A"/"S"/"S"）。
     */
    const rowTitles = async () =>
      ev(`[...document.querySelectorAll('[data-testid="row"]')].map((r) => {
        const t = r.getAttribute('title') || '';
        return t.split(String.fromCharCode(10))[0];
      })`);

    /*
     * 先补几条不同标题的书签：这一段跑得早，列表里可能只有一行，
     * 行数没法"变少"，过滤就验不出东西（实测 allCount=1）。
     */
    await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      const seeds = [
        ['Alpha-一', 'https://search.example/alpha-1'],
        ['Beta-二', 'https://search.example/beta-2'],
        ['Gamma-三', 'https://search.example/gamma-3'],
        ['Alpha-四', 'https://search.example/alpha-4'],
      ];
      for (const [title, url] of seeds) {
        const hit = (await chrome.bookmarks.search(url))[0];
        if (!hit) await chrome.bookmarks.create({ parentId: bar.id, title, url });
      }
      return true;
    })()`);
    await sleep(700);

    const allCount = (await rowTitles()).length;
    await typeSearch('Alpha');
    const filtered = await rowTitles();
    check(
      '搜索真的过滤了（行数变少，且每一行都含关键词）',
      allCount > filtered.length &&
        filtered.length >= 1 &&
        filtered.every((t) => /alpha/i.test(t)),
      JSON.stringify({ allCount, filtered }),
    );

    // 清空后必须恢复全量
    await typeSearch('');
    const restored = await rowTitles();
    check(
      '清空搜索后恢复全量列表',
      restored.length === allCount,
      JSON.stringify({ allCount, restored: restored.length }),
    );
  }

  /* ══════════ 4. 排序与时间线 ══════════ */
  console.log('\n[4] 排序 / 时间线');
  {
    const r = await ev(`(async () => {
      const sel = document.querySelector('[data-testid="sort"]');
      if (!sel) return { ok: false, reason: 'no-sort' };
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'time');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 800));
      return {
        ok: true,
        value: document.querySelector('[data-testid="sort"]')?.value,
        rows: document.querySelectorAll('[data-testid="row"], [role="listitem"]').length,
      };
    })()`);
    check('能在侧边栏/完整页切到「按收藏时间」', r.ok && r.value === 'time', JSON.stringify(r));
    check('时间线（按时间排序）渲染出书签', r.rows >= 2, `实际 ${r.rows} 行`);
  }
  {
    // 点树里的文件夹应当退出时间线排序（否则"点了没反应"）
    const r = await ev(`(async () => {
      const before = document.querySelector('[data-testid="sort"]')?.value;
      const node = [...document.querySelectorAll('[data-testid="tree-node"]')].find(n => (n.textContent || '').includes('书签栏'));
      if (!node) return { ok: false, reason: 'no-node', before };
      node.click();
      await new Promise(r => setTimeout(r, 600));
      return { ok: true, before, after: document.querySelector('[data-testid="sort"]')?.value };
    })()`);
    check('时间线里点文件夹会退回普通列表（不再"点了没反应"）', r.ok && r.after === 'manual', JSON.stringify(r));
  }

  /* ══════════ 5. 更多菜单 ══════════ */
  console.log('\n[5] 更多菜单');
  const openMenu = async () => {
    await ev(`(async () => {
      if (document.querySelector('[data-testid="more-menu"]')) return true;
      document.querySelector('[data-testid="more-trigger"]')?.click();
      await new Promise(r => setTimeout(r, 300));
      return true;
    })()`);
  };
  const clickMenu = async (label) => {
    await openMenu();
    return ev(`(async () => {
      const items = [...document.querySelectorAll('[role="menuitem"]')];
      const hit = items.find(b => (b.textContent || '').includes(${JSON.stringify(label)}));
      if (!hit) return { ok: false, items: items.map(b => b.textContent.trim()) };
      hit.click();
      await new Promise(r => setTimeout(r, 500));
      return { ok: true };
    })()`);
  };
  {
    await openMenu();
    const items = await ev(`[...document.querySelectorAll('[role="menuitem"]')].map(b => b.textContent.trim())`);
    check('「更多」菜单打开并列出入口', items.length >= 5, JSON.stringify(items.slice(0, 12)));

    // 液态玻璃是全局的：菜单也不能漏（之前只有对话框/命令面板有）
    const menuGlass = await waitFor(
      async () =>
        (await ev(`(() => {
          const m = document.querySelector('[data-testid="more-menu"]');
          if (!m) return false;
          const cs = getComputedStyle(m);
          return m.classList.contains('markai-glass-liquid') && cs.backdropFilter.indexOf('blur') >= 0;
        })()`)) === true,
      4000,
    );
    check('「更多」菜单也吃到全局液态玻璃', menuGlass === true, JSON.stringify({ menuGlass }));
    await ev(`(() => { document.querySelector('[data-testid="more-trigger"]')?.click(); return true; })()`);
  }

  /* ══════════ 6. 待删清单 ══════════ */
  console.log('\n[6] 待删清单');
  {
    const r = await clickMenu('待删除清单');
    const opened = await waitFor(() => ev(`!!document.querySelector('[data-testid="deletions"]')`), 4000);
    check('从「更多」能打开待删清单', r.ok && opened, JSON.stringify({ click: r, opened, snap: await snapshot() }));
    await ev(`(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
      return true;
    })()`);
    const closed = await ev(`!document.querySelector('[data-testid="deletions"]')`);
    check('Esc 能关闭待删清单', closed);
  }

  /* ══════════ 7. 整理记录 ══════════ */
  console.log('\n[7] 整理记录');
  {
    const r = await clickMenu('整理记录');
    const opened = await waitFor(() => ev(`!!document.querySelector('[data-testid="organize-log"]')`), 4000);
    check('从「更多」能打开整理记录', r.ok && opened, JSON.stringify({ click: r, opened, snap: await snapshot() }));
    const text = await ev(`document.querySelector('[data-testid="organize-log"]')?.innerText || ''`);
    check('整理记录里不再有「补整理」入口', !text.includes('补整理'), text.slice(0, 60));
    await ev(`(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
      return true;
    })()`);
  }

  /* ── 7.1 免打扰名单：第 4 个起的站点也必须能单独恢复 ──
   *
   * 原来只渲染前 3 个，第 4 个起只剩「全部恢复」——而组件注释明明写着
   * 「只想放开一个站点时，不该被迫全部恢复」。那句话只对前 3 个成立：
   * 撤销过 5 个站点的用户想单独放开第 4 个，没有任何入口。
   */
  {
    const domains = ['oo1.test', 'oo2.test', 'oo3.test', 'oo4.test', 'oo5.test'];
    await ev(
      `chrome.storage.local.set({ 'markai.organize.optout': ${JSON.stringify(
        domains.map((d, i) => ({ domain: d, at: 1_700_000_000_000 + i })),
      )} })`,
    );
    const r = await clickMenu('整理记录');
    const opened = await waitFor(() => ev(`!!document.querySelector('[data-testid="organize-log"]')`), 4000);
    check('7.1 能打开整理记录', r.ok && opened, JSON.stringify({ click: r, opened }));

    // 未展开时：只显示前 3 个，但有展开入口
    const beforeExpand = await ev(`
      (() => {
        const dlg = document.querySelector('[data-testid="organize-log"]');
        const chips = [...dlg.querySelectorAll('button')].map(b => b.textContent || '').filter(t => t.includes('.test'));
        return { chips, hasExpand: [...dlg.querySelectorAll('button')].some(b => (b.textContent||'').includes('等 5 个站点')) };
      })()
    `);
    check('7.1 未展开时只显示前 3 个站点', beforeExpand.chips.length === 3, JSON.stringify(beforeExpand));
    check('7.1 有「等 5 个站点」展开入口', beforeExpand.hasExpand === true, JSON.stringify(beforeExpand));

    // 展开后：5 个全部可点
    await ev(`
      (() => {
        const dlg = document.querySelector('[data-testid="organize-log"]');
        const btn = [...dlg.querySelectorAll('button')].find(b => (b.textContent||'').includes('等 5 个站点'));
        btn.click();
        return true;
      })()
    `);
    await new Promise((res) => setTimeout(res, 400));
    const afterExpand = await ev(`
      (() => {
        const dlg = document.querySelector('[data-testid="organize-log"]');
        const chips = [...dlg.querySelectorAll('button')].map(b => b.textContent || '').filter(t => t.includes('.test'));
        return chips;
      })()
    `);
    check(
      '7.1 展开后 5 个站点都可单独恢复',
      afterExpand.length === 5 && domains.every((d) => afterExpand.some((c) => c.startsWith(d))),
      JSON.stringify(afterExpand),
    );

    // 单独恢复第 4 个：它应从名单里消失，其余还在
    await ev(`
      (() => {
        const dlg = document.querySelector('[data-testid="organize-log"]');
        const btn = [...dlg.querySelectorAll('button')].find(b => (b.textContent||'').startsWith('oo4.test'));
        btn.click();
        return true;
      })()
    `);
    await waitFor(
      () =>
        ev(`
        (() => {
          const dlg = document.querySelector('[data-testid="organize-log"]');
          if (!dlg) return false;
          const chips = [...dlg.querySelectorAll('button')].map(b => b.textContent || '').filter(t => t.includes('.test'));
          return !chips.some(c => c.startsWith('oo4.test')) && chips.some(c => c.startsWith('oo5.test'));
        })()
      `),
      4000,
    );
    const afterOne = await ev(`
      (() => {
        const dlg = document.querySelector('[data-testid="organize-log"]');
        const chips = [...dlg.querySelectorAll('button')].map(b => b.textContent || '').filter(t => t.includes('.test'));
        return chips;
      })()
    `);
    check(
      '7.1 单独恢复第 4 个后它消失、其余还在',
      !afterOne.some((c) => c.startsWith('oo4.test')) && afterOne.some((c) => c.startsWith('oo5.test')),
      JSON.stringify(afterOne),
    );

    // 存储里也要真的少一条（不能只是界面假装）
    const stored = await ev(`
      (async () => {
        const d = await chrome.storage.local.get('markai.organize.optout');
        return (d['markai.organize.optout'] || []).map(e => e.domain);
      })()
    `);
    check(
      '7.1 恢复真的写回了存储',
      Array.isArray(stored) && !stored.includes('oo4.test') && stored.includes('oo5.test'),
      JSON.stringify(stored),
    );

    await ev(`chrome.storage.local.remove('markai.organize.optout')`);
    await ev(`(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
      return true;
    })()`);
  }

  /* ── 7.2 整理暂存区：卡片、任意落点、真把分类搬过去 ──
   *
   * 这条走真实 UI：种一个真实暂存批次（书签结构 + 元信息），
   * 打开整理记录 → 点「其他文件夹」→ 选一个目标 → 验证分类与书签真的落位。
   */
  {
    const seeded = await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find(c => c.id === '1');
      const target = await chrome.bookmarks.create({ parentId: bar.id, title: 'E2E-暂存目标' });
      const b1 = await chrome.bookmarks.create({ parentId: target.id, title: 'E2E 暂存A', url: 'https://staging-a.test/' });
      const b2 = await chrome.bookmarks.create({ parentId: target.id, title: 'E2E 暂存B', url: 'https://staging-b.test/' });
      const root = await chrome.bookmarks.create({ parentId: bar.id, title: '自动整理' });
      const batch = await chrome.bookmarks.create({ parentId: root.id, title: 'E2E-暂存目标' });
      const cat = await chrome.bookmarks.create({ parentId: batch.id, title: 'E2E 分类' });
      await chrome.bookmarks.move(b1.id, { parentId: cat.id });
      const dest = await chrome.bookmarks.create({ parentId: bar.id, title: 'E2E-其他落点' });
      await chrome.storage.local.set({ 'markai.organize.staged': {
        batches: [{ batchId: batch.id, title: 'E2E-暂存目标', targetParentId: target.id, targetTitle: 'E2E-暂存目标', createdAt: Date.now() }],
        rootId: root.id,
      } });
      return { target: target.id, batch: batch.id, cat: cat.id, dest: dest.id, b1: b1.id, b2: b2.id, root: root.id };
    })()`);

    // 等书签树监听器的 300ms 防抖走完：选择器读的是 UI store 里的真实树
    await new Promise((res) => setTimeout(res, 600));
    const open = await clickMenu('整理记录');
    const cardReady = await waitFor(
      () => ev(`!!document.querySelector('[data-testid="staged-batch"]')`),
      4000,
    );
    check('7.2 待确认的整理方案会出现在整理记录里', open.ok && cardReady === true, JSON.stringify({ open, cardReady }));

    const cardText = await ev(`document.querySelector('[data-testid="staged-batch"]')?.innerText || ''`);
    check('7.2 卡片说清是哪个文件夹、已有多少内容', cardText.includes('E2E-暂存目标') && cardText.includes('1 个分类'), cardText.slice(0, 100));

    await ev(`document.querySelector('[data-testid="staged-apply-picker"]')?.click(), true`);
    const pickerReady = await waitFor(
      () => ev(`!!document.querySelector('[data-testid="staged-folder-picker"]')`),
      4000,
    );
    check('7.2 点「其他文件夹」会展开可搜索的落点选择器', pickerReady === true);

    const optionReady = await waitFor(
      () =>
        ev(`(() => {
          const picker = document.querySelector('[data-testid="staged-folder-picker"]');
          if (!picker) return false;
          return [...picker.querySelectorAll('[data-testid="staged-folder-option"]')]
            .some(b => (b.textContent || '').includes('E2E-其他落点'));
        })()`),
      5000,
    );
    check('7.2 选择器里出现种子目标文件夹', optionReady === true);

    const picked = await ev(`(async () => {
      const picker = document.querySelector('[data-testid="staged-folder-picker"]');
      if (!picker) return { ok: false };
      const options = [...picker.querySelectorAll('[data-testid="staged-folder-option"]')];
      const hit = options.find(b => (b.textContent || '').includes('E2E-其他落点'));
      if (!hit) return { ok: false, count: options.length };
      hit.click();
      return { ok: true, count: options.length };
    })()`);
    check('7.2 落点选择器列出真实文件夹，能选中目标', picked.ok === true, JSON.stringify(picked));

    const landed = await waitFor(
      () => ev(`(async () => {
        if (document.querySelector('[data-testid="staged-batch"]')) return false;
        const cat = (await chrome.bookmarks.getChildren(${JSON.stringify(seeded.dest)})).find(n => !n.url && n.title === 'E2E 分类');
        if (!cat) return false;
        const inside = await chrome.bookmarks.getChildren(cat.id);
        return inside.some(n => n.url === 'https://staging-a.test/');
      })()`),
      5000,
    );
    check('7.2 应用后分类与书签真的搬到了所选文件夹', landed === true);

    const stored = await ev(`(async () => (await chrome.storage.local.get('markai.organize.staged'))['markai.organize.staged'] || null)()`);
    check('7.2 应用后待确认元信息被清掉', !stored || (stored.batches || []).length === 0, JSON.stringify(stored));

    // 清理：这次的暂存结构、目标、落点都要删掉，避免污染后续用例
    await ev(`(async () => {
      for (const id of [${JSON.stringify(seeded.target)}, ${JSON.stringify(seeded.dest)}, ${JSON.stringify(seeded.root)}]) {
        await chrome.bookmarks.removeTree(id).catch(() => {});
      }
      await chrome.storage.local.remove('markai.organize.staged');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
      return true;
    })()`);
  }

  /* ══════════ 8. ⌘K 命令面板 ══════════ */
  console.log('\n[8] ⌘K 命令面板');
  {
    const open = await ev(`(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
      await new Promise(r => setTimeout(r, 500));
      return !!document.querySelector('[data-testid="command-palette"]');
    })()`);
    check('Ctrl/⌘+K 能打开命令面板', open);

    // 液态玻璃走光学层：类名必须在、真实模糊必须生效（不做 backdrop url）
    const liquid = await waitFor(
      async () =>
        (await ev(`(() => {
          const p = document.querySelector('[data-testid="command-palette"]');
          if (!p) return false;
          const cs = getComputedStyle(p);
          return p.classList.contains('markai-glass-liquid') && cs.backdropFilter.indexOf('blur') >= 0;
        })()`)) === true,
      4000,
    );
    check('命令面板的液态玻璃生效（光学层 + 真实模糊）', liquid === true, JSON.stringify({ liquid }));

    const search = await ev(`(async () => {
      const input = document.querySelector('[data-testid="command-palette"] input');
      if (!input) return { ok: false };
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Alpha');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 400));
      const items = [...document.querySelectorAll('[data-testid="command-item"]')];
      return { ok: true, count: items.length, first: items[0]?.textContent?.trim() || '' };
    })()`);
    check('命令面板能搜到书签', search.ok && search.count >= 1, JSON.stringify(search));

    const esc = await ev(`(async () => {
      const input = document.querySelector('[data-testid="command-palette"] input');
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
      return !document.querySelector('[data-testid="command-palette"]');
    })()`);
    check('Esc 能关闭命令面板', esc);
  }

  /* ══════════ 9. 拖拽与键盘（浏览器集成的核心） ══════════ */
  console.log('\n[9] 拖拽 / 键盘');
  {
    await ev(`(async () => {
      const sel = document.querySelector('[data-testid="sort"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'manual');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
      // 树是折叠的：先展开「书签栏」，目标文件夹才会渲染出来（否则点击落空）
      const bar = [...document.querySelectorAll('[data-testid="tree-node"]')].find(n => (n.textContent || '').includes('书签栏'));
      bar?.click();
      await new Promise(r => setTimeout(r, 500));
      const node = [...document.querySelectorAll('[data-testid="tree-node"]')].find(n => (n.textContent || '').includes('E2E 冒烟'));
      if (!node) return false;
      node.click();
      return true;
    })()`);
    // 渲染是异步的：轮询到稳定，而不是 sleep 一个猜出来的数字
    const intoFolder = await waitFor(() => ev(`document.querySelectorAll('[data-testid="row"]').length >= 2`), 5000);
    const rows = await ev(`document.querySelectorAll('[data-testid="row"]').length`);
    check('点树里的文件夹能进入该文件夹（列表随之变化）', intoFolder, `实际 ${rows} 行 · ${JSON.stringify(await snapshot())}`);
  }
  {
    /*
     * 真拖一次。
     *
     * 原来这条用例调的是 `chrome.bookmarks.move()`——那是**绕过界面**，
     * 只验证了"扩展能收到书签变更并重绘"，拖拽本身一次都没测过。
     * 注释说"真实拖放要构造 DataTransfer，headless 下不稳"，
     * 实际上页面里 `new DataTransfer()` + `dispatchEvent(new DragEvent(...))` 是可行的：
     * 处理器读写的都是 `e.dataTransfer`，合成事件照样能过。
     */
    const dragged = await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find(c => c.id === '1');
      const target = await chrome.bookmarks.create({ parentId: bar.id, title: 'E2E 拖拽靶' });
      await new Promise(r => setTimeout(r, 600));

      /*
       * 自己建源书签，别依赖前面段落留下的数据：
       * 这段跑到后面，列表里早就没有「Alpha 文档」了（实测 no-src-row）。
       */
      const SRC_URL = 'https://drag-source.example/x';
      for (const h of await chrome.bookmarks.search(SRC_URL)) await chrome.bookmarks.remove(h.id).catch(() => {});
      const srcNode = await chrome.bookmarks.create({ parentId: bar.id, title: 'E2E 拖拽源', url: SRC_URL });
      await new Promise(r => setTimeout(r, 700));

      const srcRow = [...document.querySelectorAll('[data-testid="row"]')]
        .find(r => (r.getAttribute('title') || '').includes('E2E 拖拽源'));
      if (!srcRow) {
        await chrome.bookmarks.remove(srcNode.id).catch(() => {});
        return { ok: false, reason: 'no-src-row' };
      }
      const srcId = srcNode.id;

      // 目标：树里刚建的那个文件夹行
      const treeRow = [...document.querySelectorAll('[role="treeitem"]')]
        .find(r => (r.textContent || '').includes('E2E 拖拽靶'));
      if (!treeRow) return { ok: false, reason: 'no-tree-row' };

      const dt = new DataTransfer();
      const fire = (el, type, extra = {}) => el.dispatchEvent(
        new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, ...extra }),
      );
      fire(srcRow, 'dragstart');
      fire(treeRow, 'dragenter');
      fire(treeRow, 'dragover');
      fire(treeRow, 'drop');

      await new Promise(r => setTimeout(r, 900));
      const kids = await chrome.bookmarks.getChildren(target.id);
      const inTarget = kids.some(k => k.id === srcId);
      const parentNow = (await chrome.bookmarks.get(srcId))[0]?.parentId;
      // 清理：靶文件夹连带里面的源书签一起删
      await chrome.bookmarks.removeTree(target.id).catch(() => {});
      await chrome.bookmarks.remove(srcId).catch(() => {});
      return { ok: true, inTarget, parentNow, targetId: target.id, srcId };
    })()`);
    check(
      '真拖：把书签拖进树里的文件夹，它真的换了父目录',
      dragged.ok === true && dragged.inTarget === true,
      JSON.stringify(dragged),
    );
  }
  {
    const kb = await ev(`(async () => {
      const list = document.querySelector('[data-testid="list"]');
      if (!list) return { ok: false, reason: 'no-list' };
      list.focus();
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await new Promise(r => setTimeout(r, 200));
      return { ok: true, active: !!document.querySelector('[data-testid="row"][aria-selected="true"], [data-testid="row"]') };
    })()`);
    check('列表接受键盘事件（↓ 导航不报错）', kb.ok === true, JSON.stringify(kb));
  }

  /* ══════════ 9.4 空文件夹的空状态 ══════════ */
  console.log('\n[9.4] 空文件夹空状态');
  {
    /*
     * 回归：空文件夹里「新建书签」曾经出现 **两次**。
     * 原因是有两段独立的 `browsing && selectedFolderId` 块各自渲染了按钮，
     * 一段只有「新建书签」+ 空行提示，另一段有「新建书签 + 新建文件夹」。
     * 用户看到的是重复按钮和一行奇怪的空白。
     */
    const emptyFolderId = await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      const f = await chrome.bookmarks.create({ parentId: bar.id, title: 'E2E-空文件夹' });
      return f.id;
    })()`);

    // 等树的去抖刷新，再展开并点进去
    await waitFor(async () => {
      await ev(`document.querySelector('button[aria-label="全部展开"]')?.click()`);
      await sleep(300);
      return ev(`document.body.innerText.includes('E2E-空文件夹')`);
    }, 6000);
    await ev(`(() => {
      const n = [...document.querySelectorAll('[data-testid="tree-node"]')]
        .find((x) => (x.textContent || '').includes('E2E-空文件夹'));
      n?.click();
      return true;
    })()`);
    await sleep(600);

    const empty = await ev(`(() => {
      const labels = [...document.querySelectorAll('button')]
        .map((b) => (b.textContent || '').trim())
        .filter((t) => t === '新建书签' || t === '新建文件夹');
      return {
        labels,
        newBookmark: labels.filter((t) => t === '新建书签').length,
        newFolder: labels.filter((t) => t === '新建文件夹').length,
        hasHint: document.body.innerText.includes('Ctrl+D'),
      };
    })()`);
    check(
      '空文件夹里动作按钮不重复（新建书签 / 新建文件夹 各一个）',
      empty.newBookmark === 1 && empty.newFolder === 1,
      JSON.stringify(empty),
    );
    check('空文件夹里给了下一步（含 Ctrl+D 提示）', empty.hasHint === true, JSON.stringify(empty));

    await ev(`chrome.bookmarks.removeTree(${JSON.stringify(emptyFolderId)}).catch(() => {})`);
  }

  /* ══════════ 9.45 快捷键说明与实际一致 ══════════ */
  console.log('\n[9.45] 快捷键一致性');
  {
    /*
     * 回归：速查表写着 `Ctrl+K` = 聚焦搜索框，但 0.2.35 起 Ctrl+K 打开的是**命令面板**。
     * 说明与实际不符比没有说明更糟——用户照着按，得到的是别的东西。
     *
     * 这里同时钉住行为与文案：按 Ctrl+K 必须打开命令面板，速查表也不能再写"聚焦搜索框"。
     */
    await ev(`(() => { document.activeElement?.blur?.(); document.body.focus(); return true; })()`);
    await sleep(150);
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }))`);
    /*
     * 用 waitFor 等"面板出现且焦点在内"这个最终状态，而不是 sleep(500) 后碰运气。
     * 固定 sleep 在机器忙的时候会假失败——本轮就是要消掉这类假信号。
     */
    const paletteReady = await waitFor(
      async () =>
        await ev(`(() => {
          const p = document.querySelector('[data-testid="command-palette"]');
          return !!p && p.contains(document.activeElement);
        })()`),
      5000,
    );
    const opened = paletteReady;
    const focusInside = paletteReady;
    check('Ctrl+K 打开命令面板且焦点在里面', opened === true && focusInside === true, JSON.stringify({ opened, focusInside }));

    // 关掉面板，再打开速查表看文案
    await ev(`document.querySelector('[data-testid="command-palette"] input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);
    await ev(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }))`);
    await sleep(500);
    /*
     * 这段塞进模板字符串执行，注释与代码里都不能出现反斜杠转义
     * （模板字符串会先把它转成真字符，结果不是断行就是非法正则）。
     *
     * 按键在速查表里是分开渲染的 <kbd>，所以不能按"某一行同时含 Ctrl 和 K"去找。
     * 改用两个更稳的判据：
     *  - 旧措辞「聚焦搜索框」必须消失（这是被改掉的那句话）；
     *  - 新措辞「命令面板」必须出现（证明改成了实际行为）。
     */
    const copy = await ev(`(() => {
      const d = document.querySelector('[role="dialog"]');
      const t = d ? d.innerText : '';
      return {
        hasDialog: !!d,
        oldWording: t.includes('聚焦搜索框'),
        hasPalette: t.includes('命令面板'),
        excerpt: t.split(String.fromCharCode(10)).filter((l) => l.includes('Ctrl') || l.includes('命令面板')).join(' / ').slice(0, 120),
      };
    })()`);
    check(
      '速查表里的 Ctrl+K 说明与实际一致',
      copy.hasDialog === true && copy.oldWording === false && copy.hasPalette === true,
      JSON.stringify(copy),
    );
    await ev(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(200);
  }

  /* ══════════ 9.281 深色系统下首帧就是暗的（不闪白） ══════════ */
  console.log('\n[9.281] 主题首帧');
  {
    /*
     * 缺陷：`applyTheme` 只在异步的 `load()` 里调用，而 React 第一帧在它之前就画了。
     * 于是 `<html>` 上还没有 `.dark` —— 深色系统的用户**每次打开都先白一下**。
     *
     * 判据：在 DOMContentLoaded 这一刻记录 `<html>` 的 class。
     * 那一刻模块脚本已经执行完（我们的同步应用就在这里发生），
     * 而 `load()` 的 storage 读取还没回来——正好把"首帧"卡住。
     */
    const { targetId: t } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/page.html`,
    });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    // 系统深色，但用户在设置里选了**浅色** —— 首帧必须是浅色
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }, sid);
    const { identifier } = await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `document.addEventListener('DOMContentLoaded', () => {
          window.__firstFrame = document.documentElement.className;
        });`,
      },
      sid,
    );
    /*
     * 等页面就绪再写 localStorage，并且**写完回读确认**。
     *
     * 原来的写法直接 `Runtime.evaluate(localStorage.setItem(...))` 就 reload。
     * 刚 createTarget 出来的页面可能还没就绪，这次 evaluate 会静默失败
     * （代码没看 exceptionDetails）——于是 localStorage 里留着**上一轮**的 'dark'，
     * 首帧就成了深色。这正是那条偶发（近期约 20 次里 4 次）的真正来源。
     */
    await waitFor(async () => {
      try {
        const r = await cdp.send('Runtime.evaluate', { expression: `document.readyState` }, sid);
        return r.result?.value === 'complete';
      } catch {
        return false; // 执行上下文还没就绪：CDP 会直接抛，不当成"已就绪"
      }
    }, 10000);
    const ev2 = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };
    /*
     * 用户选了浅色这件事，必须在**新文档里**生效，而不是靠 reload 前的时序。
     *
     * 原来的写法是 reload 前 `localStorage.setItem('light')`。问题在于
     * `mirrorTheme()` 会在页面自己的 `load()`（异步读 storage）回来后把当前主题
     * 写回 localStorage——storage 里没有用户选择时它是 'system'，
     * 于是先种的 'light' 被盖成 'system'，`shouldStartDark('system', true)`
     * 返回 true，首帧就成了深色。这是纯时序竞争，与产品逻辑无关
     * （`shouldStartDark('light', true)` 本来就返回 false），
     * 实测复现：reload 前把 localStorage 盖回 'system' → firstFrameClass 立刻变 "dark"。
     *
     * 现在用 addScriptToEvaluateOnNewDocument 在新文档**启动时**就写入 'light'：
     * 它跑在页面脚本之前，`preapplyTheme()` 一定读得到，完全不受先前时序影响。
     * 带一次性标记：反向用例（用户选深色）那次 reload 不能再被它盖回去。
     */
    const { identifier: seedId } = await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `if (!localStorage.getItem('markai.theme.seeded')) {
          try { localStorage.setItem('markai.theme.seeded', '1'); } catch (e) {}
          try { localStorage.setItem('markai.theme', 'light'); } catch (e) {}
        }`,
      },
      sid,
    );
    await cdp.send('Page.reload', {}, sid);
    await waitFor(async () => (await ev2(`typeof window.__firstFrame !== 'undefined'`)) === true, 10000);
    const cls = await ev2(`window.__firstFrame`);
    check(
      '系统深色但用户选了浅色时，首帧就是浅的（不被系统偏好带偏）',
      typeof cls === 'string' && !cls.includes('dark'),
      JSON.stringify({ firstFrameClass: cls }),
    );

    // 反向：选了深色 + 系统浅色 → 首帧必须就是暗的
    await cdp.send('Runtime.evaluate', { expression: `localStorage.setItem('markai.theme', 'dark')` }, sid);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] }, sid);
    await cdp.send('Page.reload', {}, sid);
    await waitFor(async () => (await ev2(`typeof window.__firstFrame !== 'undefined'`)) === true, 8000);
    const cls2 = await ev2(`window.__firstFrame`);
    check(
      '系统浅色但用户选了深色时，首帧就是暗的',
      typeof cls2 === 'string' && cls2.includes('dark'),
      JSON.stringify({ firstFrameClass: cls2 }),
    );

    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid).catch(() => {});
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: seedId }, sid).catch(() => {});
    /*
     * 还要清掉 localStorage 里留下的两个 key。
     * 扩展 origin 是**所有扩展页面共享的**：这一节把 markai.theme 留成了 'dark'、
      markai.theme.seeded 留成了 '1'，后面每一节打开 page.html 时 preapplyTheme()
     都会读到它们——首帧全变深色。目前没有用例断言浅色样式所以没暴露，
     但这是实打实的跨节污染，必须在这里收尾。
     */
    await ev2(`(() => {
      try {
        localStorage.removeItem('markai.theme');
        localStorage.removeItem('markai.theme.seeded');
      } catch (e) {}
      return true;
    })()`);
    await cdp.send('Emulation.setEmulatedMedia', { features: [] }, sid).catch(() => {});
    await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});

    /*
     * 守卫：这一节不许把主题状态留给后面的用例。
     *
     * 扩展 origin 是**所有扩展页面共享的**——markai.theme 和 markai.theme.seeded
     * 只要留一个，后面每一节打开 page.html 时 preapplyTheme() 都会读到它。
     * 实测（去掉上面的清理）：主题节之后 localStorage 是
     *   {"theme":"system","seeded":"1"}
     * 加了清理才是 {"theme":null,"seeded":null}。
     * 目前没有用例断言浅色样式所以没暴露，但这是实打实的跨节污染。
     */
    const leak = await ev(`(() => ({
      theme: localStorage.getItem('markai.theme'),
      seeded: localStorage.getItem('markai.theme.seeded'),
    }))()`);
    check('主题节不留 localStorage 污染（扩展 origin 是所有页面共享的）', leak.theme === null && leak.seeded === null, JSON.stringify(leak));
  }

  /* ══════════ 9.287 键盘能进书签树并移动选中项 ══════════ */
  console.log('\n[9.287] 树的可达性');
  {
    /*
     * 台账里"所有可点元素可 Tab 到达"这一项。实测发现：树的行是
     * `<div role="treeitem">` 且没有 tabindex——但**容器**有 tabIndex=0 并处理方向键，
     * 所以是"一个制表位 + 方向键漫游"的设计，键盘确实能用。
     * 这里把这条路径钉住：Tab 能进树，方向键能改选中项。
     */
    const tabbable = await ev(`(() => {
      const tree = document.querySelector('[role="tree"]');
      if (!tree) return { hasTree: false };
      const host = tree.closest('[tabindex]');
      return { hasTree: true, hostTabIndex: host ? host.getAttribute('tabindex') : null };
    })()`);
    check('书签树有可聚焦的宿主（Tab 能进去）', tabbable?.hasTree === true && tabbable?.hostTabIndex === '0', JSON.stringify(tabbable));

    const moved = await ev(`(async () => {
      const host = document.querySelector('[role="tree"]')?.closest('[tabindex]');
      if (!host) return { ok: false, why: 'no host' };
      host.focus();
      const focused = document.activeElement === host;
      // 活动行由 ring 类标记（见 bookmark-tree.tsx 的 active && 'ring-1 …'）
      const activeText = () =>
        document.querySelector('[role="treeitem"].ring-1')?.innerText?.trim().slice(0, 20) || '';
      const before = activeText();
      host.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 400));
      const after = activeText();
      return { ok: true, focused, before, after, changed: before !== after };
    })()`);
    check(
      '聚焦树后按方向键，活动行会变（不是死键）',
      moved?.ok === true && moved?.focused === true && moved?.changed === true,
      JSON.stringify(moved),
    );
  }

  /* ══════════ 9.286 空状态都要有"下一步该做什么" ══════════ */
  console.log('\n[9.286] 空状态的下一步');
  {
    /*
     * 台账里这一项挂了很久。逐个看过之后发现**大部分已经做好了**
     * （列表三种空态、时间线两种、撤销、记忆都有动作提示）。
     * 但没有测试守着——下次有人改文案，很可能又退回成一句干巴巴的"空"。
     * 这里把"每个空态都必须带下一步"钉住。
     */
    const probe = async (label, setup, selector, expectText) => {
      await ev(setup);
      await sleep(400);
      const r = await ev(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        return el ? el.innerText : null;
      })()`);
      check(
        `空态「${label}」带下一步（不只是说"空"）`,
        typeof r === 'string' && r.length > 0 && new RegExp(expectText).test(r),
        JSON.stringify({ text: (r || '').slice(0, 90) }),
      );
    };

    /*
     * 1) 没有选中文件夹 → 应给"查看书签栏"这个动作。
     * 页面没有把 store 挂到 window，所以用键盘路径达到同一个状态：
     *    顶栏搜索框聚焦 → Esc 失焦 → 点侧边栏的根节点之外的空白处不可靠，
     *    改用"清空搜索 + 取消选中"的等效路径——直接点中栏的空白行区域。
     * 退一步：这里只验证**搜索无结果**这一种空态（可由 DOM 事件稳定复现），
     * 未选文件夹那条留给单测与人工，不为了凑数写一个跑不到的用例。
     */

    // 2) 搜索无结果 → 应给"清空搜索"这个出口
    await probe(
      '搜索无结果',
      `(() => { const s = document.querySelector('input[placeholder*="搜索"]'); if (!s) return false;
        const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        set.call(s, 'zzz-绝对搜不到-zzz'); s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
      '[data-testid="empty-state"]',
      // 必须出现**动作**：只匹配"没有匹配"会被状态句本身满足，那样这条用例是空的
      '清空搜索',
    );

    // 必须把搜索清掉：后面的键盘用例（Ctrl+A / 空格 / F2）都作用在**当前列表**上，
    // 留着这个搜不到的词会让它们全部作用在空结果上而假失败。
    await ev(`(() => {
      const s = document.querySelector('input[placeholder*="搜索"]');
      if (!s) return false;
      const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      set.call(s, ''); s.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(500);
  }

  /* ══════════ 9.2835 同一个动作在界面里只有一个名字 ══════════ */
  console.log('\n[9.2835] 文案一致性');
  {
    /*
     * 缺陷：工具栏叫「让 MarkAI 整理**选中项**」，侧边栏右键叫「让 MarkAI 整理**所选**（N）」。
     * 同一个动作两个名字，用户会以为是两个功能。0.2.79 收敂到 src/lib/ui/labels.ts。
     */
    const found = await ev(`(() => {
      const t = document.body.innerText;
      return {
        // 旧叫法不该再出现在任何界面文案里
        hasOldName: /整理选中项/.test(t),
        hasNewName: /整理所选/.test(t),
      };
    })()`);
    check(
      '界面里不再出现旧叫法「整理选中项」',
      found?.hasOldName === false,
      JSON.stringify(found),
    );
  }

  /* ══════════ 9.284 设置页每一节都有错误边界 ══════════ */
  console.log('\n[9.284] 设置页错误边界');
  {
    /*
     * 缺陷：ErrorBoundary 以前只包了「健康检查」。其余五节没有——
     * React 19 里任何子组件抛错都会卸掉整棵树，用户看到的是**纯白设置页**，
     * 没有报错、没有重试，只能重开。
     */
    const { targetId: t } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/options.html`,
    });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    const ev2 = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };
    await waitFor(async () => await ev2(`!!document.querySelector('[data-testid="export-html"]')`), 10000);

    const bounds = await ev2(`[...document.querySelectorAll('[data-error-boundary]')].map((e) => e.getAttribute('data-error-boundary'))`);
    const needed = ['健康检查', 'AI 服务', '上下文与预算', 'Agent 行为', '外观', '数据管理'];
    const missing = needed.filter((n) => !(bounds || []).includes(n));
    check(
      '设置页六节各自都有错误边界（任一节抛错不会带走整页）',
      Array.isArray(bounds) && missing.length === 0,
      JSON.stringify({ have: bounds, missing }),
    );

    const titles = await ev2(`(() => {
      const html = document.body.innerHTML;
      return { health: html.includes('健康检查'), ai: html.includes('AI 服务'), data: html.includes('数据管理') };
    })()`);
    check(
      '页面正常渲染（不是白屏、没掉进错误边界）',
      titles?.health === true && titles?.ai === true && titles?.data === true,
      JSON.stringify(titles),
    );

    await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
  }

  /* ══════════ 9.2845 安全说明不能一边让你配中转、一边说没有中转 ══════════
   *
   * 设置页的「安全机制」原先无条件写着「请求由后台直发所选服务商，无中间服务器」。
   * 但同一个页面上就有「自定义（OpenAI 兼容）」预设，文档明写它是给
   * **中转站/代理** 用的，Base URL 也完全可填。于是这句话在用户真去配了中转时
   * 就是假的——而它出现在"安全机制"这个最不该说错话的地方。
   */
  console.log('\n[9.2845] 安全说明与自定义端点不自相矛盾');
  {
    const { targetId: st2 } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/options.html`,
    });
    const { sessionId: ssid2 } = await cdp.send('Target.attachToTarget', { targetId: st2, flatten: true });
    await cdp.send('Page.enable', {}, ssid2);
    const optEv = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, ssid2);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };
    await waitFor(async () => await optEv(`!!document.body.innerText.includes('安全机制')`), 10000);

    const sec = await optEv(`(() => {
      const hs = [...document.querySelectorAll('h1,h2,h3,h4')];
      const h = hs.find((e) => (e.textContent || '').trim() === '安全机制');
      if (!h) return { found: false };
      // 取这一节所在的卡片全文
      let box = h;
      for (let i = 0; i < 4 && box.parentElement; i++) {
        box = box.parentElement;
        if ((box.textContent || '').includes('API Key')) break;
      }
      // 注意反斜杠要写双份：这段代码在模板字面量里，单个 \s 会被当成非法转义
      // 而丢掉反斜杠，发给浏览器的表达式就变成 /s+/g——把字母 s 全换成空格。
      // 实测症状：Base URL 变成 Ba e URL、Moonshot 变成 Moon hot，
      // 而断言在查 Base URL，于是莫名转红。
      const raw = box.textContent || '';
      return { found: true, text: raw.replace(/\\s+/g, ' ') };
    })()`);

    check('设置页有「安全机制」这一节', sec.found === true, JSON.stringify(sec));
    check(
      '安全说明不再无条件声称「无中间服务器」',
      sec.found === true && !(sec.text || '').includes('无中间服务器'),
      JSON.stringify({ text: (sec.text || '').slice(0, 200) }),
    );
    check(
      '安全说明如实说明自定义 Base URL 会经过那个地址',
      sec.found === true && /Base URL/.test(sec.text || '') && /中转/.test(sec.text || ''),
      JSON.stringify({ text: (sec.text || '').slice(0, 260) }),
    );

    await cdp.send('Target.closeTarget', { targetId: st2 });
    await sleep(200);
  }


  /* ══════════ 9.282 设置页能导出书签文件 ══════════ */
  console.log('\n[9.282] 书签导出');
  {
    /*
     * 以前只有「清空」，用户说"帮我把书签备份一下"时没有任何入口；
     * AI 的 export_bookmarks 也只把清单交给模型、不产文件。
     * 这条验证：点下去真的会触发一次下载，文件名与 MIME 都对。
     */
    const { targetId: t } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/options.html`,
    });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    const ev2 = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };
    await waitFor(async () => await ev2(`!!document.querySelector('[data-testid="export-html"]')`), 10000);

    const counts = await ev2(`(() => {
      const p = [...document.querySelectorAll('p')].find((x) => /将导出/.test(x.textContent || ''));
      return p ? p.textContent.trim() : null;
    })()`);
    check('按钮旁说明"将导出 N 条"（读了真实书签数）', typeof counts === 'string' && /将导出 \d+ 条书签/.test(counts), JSON.stringify({ counts }));

    // 拦截 a.click()：不真的落盘，但必须拿到文件名与内容类型
    await ev2(`(() => {
      window.__downloads = [];
      const orig = window.URL.createObjectURL;
      window.URL.createObjectURL = (blob) => {
        window.__downloads.push({ size: blob.size, type: blob.type });
        return orig(blob);
      };
      HTMLAnchorElement.prototype.click = function () {
        window.__downloads.push({ name: this.download, href: String(this.href).slice(0, 20) });
      };
      return true;
    })()`);

    await ev2(`document.querySelector('[data-testid="export-html"]').click()`);
    // 等下载记录真的出现，而不是固定 sleep：机器忙时 500ms 会不够，造成偶发假失败
    await waitFor(async () => (await ev2(`(window.__downloads || []).length`)) >= 2, 6000);
    const html = await ev2(`window.__downloads`);
    // createObjectURL 与 a.click() 是两个不同的记录：一个带 type/size，一个带 name
    check(
      '点「书签 HTML」真的触发了下载（文件名 + 内容类型正确）',
      Array.isArray(html) &&
        html.some((d) => /MarkAI-书签-\d{4}-\d{2}-\d{2}\.html/.test(d.name || '')) &&
        html.some((d) => /text\/html/.test(d.type || '')) &&
        html.some((d) => typeof d.size === 'number' && d.size > 200),
      JSON.stringify(html),
    );

    await ev2(`window.__downloads = []; document.querySelector('[data-testid="export-json"]').click()`);
    await waitFor(async () => (await ev2(`(window.__downloads || []).length`)) >= 2, 6000);
    const json = await ev2(`window.__downloads`);
    check(
      '点「JSON」也真的触发了下载',
      Array.isArray(json) &&
        json.some((d) => /MarkAI-书签-\d{4}-\d{2}-\d{2}\.json/.test(d.name || '')) &&
        json.some((d) => /application\/json/.test(d.type || '')) &&
        json.some((d) => typeof d.size === 'number' && d.size > 100),
      JSON.stringify(json),
    );

    const noErr = await ev2(`!document.querySelector('[data-testid="export-error"]')`);
    check('导出没有报错', noErr === true, JSON.stringify({ noErr }));

    await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
  }

  /* ══════════ 9.283 命令面板：能搜文件夹、无结果有提示、Esc 能关 ══════════ */
  console.log('\n[9.283] 命令面板');
  {
    /*
     * 面板写着「搜书签、文件夹，或执行动作…」。以前只验证过"Ctrl+K 能打开"，
     * 没验证过它**真的能搜到文件夹**，也没验证过无结果时的样子和 Esc 的退出。
     */
    await ev(`(() => { document.activeElement?.blur?.(); document.body.focus(); return true; })()`);
    await sleep(150);
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }))`);
    const opened = await waitFor(
      async () => await ev(`!!document.querySelector('[data-testid="command-palette"]')`),
      5000,
    );
    check('Ctrl+K 能打开命令面板', opened === true, JSON.stringify({ opened }));

    const typeQuery = async (q) => {
      await ev(`(() => {
        const el = document.querySelector('[data-testid="command-palette"] input');
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(q)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(350);
    };

    /*
     * 自己造一个唯一命名的文件夹：之前直接用种子里的名字，
     * 而那个文件夹在当前环境里可能根本不存在 —— 断言会因环境而假失败。
     */
    const FOLDER_NAME = 'E2E-命令面板文件夹';
    const madeFolder = await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      const existed = (await chrome.bookmarks.search(${JSON.stringify(FOLDER_NAME)}))[0];
      if (existed) return { id: existed.id };
      const n = await chrome.bookmarks.create({ parentId: bar.id, title: ${JSON.stringify(FOLDER_NAME)} });
      return { id: n.id };
    })()`);
    await sleep(800);
    await typeQuery(FOLDER_NAME);
    /*
     * 必须断言到**文件夹类型的结果项**。
     * 第一版查的是"面板里有没有『文件夹』三个字"——而动作里有「整理此文件夹」，
     * 这三个字恒成立，于是把文件夹从数据源里删掉它也照样绿。
     */
    const folderHit = await ev(`(() => {
      const p = document.querySelector('[data-testid="command-palette"]');
      if (!p) return { noPanel: true };
      const items = [...p.querySelectorAll('[data-testid="command-item"]')];
      const folderItems = items.filter((el) => el.getAttribute('data-kind') === 'folder');
      return {
        folderCount: folderItems.length,
        folderNames: folderItems.map((el) => el.innerText.split(String.fromCharCode(10))[0]),
      };
    })()`);
    check(
      '搜文件夹名能搜到**文件夹类型**的结果（面板承诺"搜书签、文件夹"）',
      folderHit.folderCount >= 1 && folderHit.folderNames.includes(FOLDER_NAME),
      JSON.stringify(folderHit),
    );

    await typeQuery('zzz-绝对搜不到-zzz');
    const empty = await waitFor(
      async () => await ev(`document.querySelector('[data-testid="command-palette"]')?.innerText.includes('没有匹配')`),
      4000,
    );
    check('搜不到时明确说「没有匹配」，不是一片空白', empty === true, JSON.stringify({ empty }));

    await ev(`document.querySelector('[data-testid="command-palette"] input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    const closed = await waitFor(
      async () => await ev(`!document.querySelector('[data-testid="command-palette"]')`),
      4000,
    );
    check('「Esc」能关掉面板', closed === true, JSON.stringify({ closed }));

    await ev(`chrome.bookmarks.removeTree(${JSON.stringify(madeFolder.id)}).catch(() => {})`);
  }

  /* ══════════ 9.2810 快捷键说明里列的键，逐个真按一遍 ══════════ */
  console.log('\n[9.2810] 快捷键说明与实际一致');
  {
    /*
     * 快捷键对话框承诺了 ↑↓ ←→ Home End PgUp PgDn Enter 空格 Shift+↑↓ Ctrl+A F2 Delete Ctrl+C。
     * 但 e2e 里**一个都没真按过**（只有 Ctrl+K / Esc / 方向键在树里）。
     * 用户照着说明按，哪个坏了根本不知道——说明文档就成了谎言。
     *
     * 这里逐个按。判据必须是**可观测的状态变化**，不是"没报错"。
     */
    const focusList = async () => {
      await ev(`(() => { const el = document.querySelector('[data-testid="list"]'); if (el) el.focus(); return !!el; })()`);
      await sleep(150);
    };
    const key = async (k, opts = {}) => {
      await ev(`(() => {
        const el = document.querySelector('[data-testid="list"]');
        if (!el) return false;
        el.dispatchEvent(new KeyboardEvent('keydown', {
          key: ${JSON.stringify(k)}, bubbles: true, cancelable: true,
          shiftKey: ${opts.shift ? 'true' : 'false'},
          ctrlKey: ${opts.ctrl ? 'true' : 'false'},
        }));
        return true;
      })()`);
      await sleep(200);
    };

    /*
     * End/Home 要有**多行**才验得出差别。这个段落跑在前面一堆清理之后，
     * 列表里可能只剩一行（实测 total=1，End/Home 无从区分）。
     * 自己种几条，把行数补够。
     */
    await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      for (let i = 0; i < 4; i++) {
        await chrome.bookmarks.create({
          parentId: bar.id,
          title: 'KBD-' + i,
          url: 'https://kbd.example/' + i,
        });
      }
      return true;
    })()`);
    await sleep(700);
    const selectBar = async () => {
      await ev(`(() => {
        // 空态上的「查看书签栏」；没有空态时点侧边栏的书签栏行
        const btn = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').includes('查看书签栏'));
        if (btn) { btn.click(); return 'empty-state'; }
        const row = [...document.querySelectorAll('[role="treeitem"]')].find((x) => (x.textContent || '').includes('书签栏'));
        if (row) { row.dispatchEvent(new MouseEvent('click', { bubbles: true })); return 'tree'; }
        return 'none';
      })()`);
      await sleep(700);
    };
    await selectBar();
    await focusList();

    // ── End / Home：跳到末项 / 首项 ──
    await key('End');
    await sleep(300);
    const atEnd = await ev(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="row"]')];
      const active = rows.find((r) => r.getAttribute('data-active') === 'true');
      return { total: rows.length, activeIdx: active ? rows.indexOf(active) : -1 };
    })()`);
    check('按 End 高亮跳到最后一行', atEnd.total > 1 && atEnd.activeIdx === atEnd.total - 1, JSON.stringify(atEnd));

    await key('Home');
    await sleep(300);
    const atHome = await ev(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="row"]')];
      const active = rows.find((r) => r.getAttribute('data-active') === 'true');
      return { activeIdx: active ? rows.indexOf(active) : -1 };
    })()`);
    check('按 Home 高亮跳回第一行', atHome.activeIdx === 0, JSON.stringify(atHome));

    // ── Enter：进入文件夹 ──
    const folderName = await ev(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="row"]')];
      const f = rows.find((r) => /文件夹|夹/.test(r.innerText || ''));
      return f ? f.innerText.split(String.fromCharCode(10))[0] : null;
    })()`);
    if (folderName) {
      const rowsBefore = await ev(`document.querySelectorAll('[data-testid="row"]').length`);
      await key('Enter');
      await sleep(600);
      /*
       * 判据：进入文件夹后**列表内容变了**（行数变化或高亮重置）。
       * 不能只查"文件夹名出现在页面上"——它本来就在树里，恒成立。
       */
      const after = await ev(`(() => {
        const rows = [...document.querySelectorAll('[data-testid="row"]')];
        return {
          count: rows.length,
          active: rows.find((r) => r.getAttribute('data-active') === 'true')?.getAttribute('data-index') ?? null,
          titles: rows.map((r) => (r.innerText || '').split(String.fromCharCode(10))[0]).slice(0, 4),
        };
      })()`);
      check(
        '按 Enter 进入高亮的文件夹（列表内容随之变化）',
        after.count !== rowsBefore || after.active === null || after.active === '0',
        JSON.stringify({ folderName, rowsBefore, after }),
      );
      /*
       * 回到书签栏根目录。**不能点「全部」**——那会清掉文件夹选择，
       * 列表退回「还没有选择文件夹」，后面的键盘用例全部落空（实测踩过）。
       */
      await selectBar();
      await focusList();
    }

    // ── Shift+↓：范围选择 ──
    await focusList();
    await key('Home');
    await sleep(250);
    const selBefore = await ev(`[...document.querySelectorAll('[data-testid="row"][aria-selected="true"]')].length`);
    await key('ArrowDown');
    await sleep(250);
    const selAfterMove = await ev(`[...document.querySelectorAll('[data-testid="row"][aria-selected="true"]')].length`);
    await key('ArrowDown', { shift: true });
    await sleep(350);
    const selAfterShift = await ev(`(() => ({
      count: [...document.querySelectorAll('[data-testid="row"][aria-selected="true"]')].length,
      bar: document.body.innerText.includes('已选'),
    }))()`);
    check(
      'Shift+↓ 扩选范围（普通方向键只移高亮，Shift 才真选中）',
      selBefore === 0 && selAfterMove === 0 && selAfterShift.count >= 2 && selAfterShift.bar === true,
      JSON.stringify({ selBefore, selAfterMove, selAfterShift }),
    );

    // ── Delete：多选时弹删除确认（不直接删） ──
    await key('Delete');
    await sleep(500);
    const delDlg = await ev(`!!document.querySelector('[role="dialog"]')`);
    check('按 Delete 弹出删除确认（不绕过确认直接删）', delDlg === true, JSON.stringify({ delDlg }));
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);

    // ── PgDn / PgUp：整页翻动（说明里写"整页翻动"） ──
    await focusList();
    await key('Home');
    await sleep(250);
    const beforePg = await ev(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="row"]')];
      const a = rows.find((r) => r.getAttribute('data-active') === 'true');
      return a ? rows.indexOf(a) : -1;
    })()`);
    await key('PageDown');
    await sleep(350);
    const afterPg = await ev(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="row"]')];
      const a = rows.find((r) => r.getAttribute('data-active') === 'true');
      return a ? rows.indexOf(a) : -1;
    })()`);
    check(
      'PgDn 把高亮往下翻（不是死键，也不是只动一行）',
      afterPg > beforePg,
      JSON.stringify({ beforePg, afterPg }),
    );
    await key('PageUp');
    await sleep(350);
    const afterPu = await ev(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="row"]')];
      const a = rows.find((r) => r.getAttribute('data-active') === 'true');
      return a ? rows.indexOf(a) : -1;
    })()`);
    check(
      'PgUp 把高亮翻回去',
      afterPu < afterPg,
      JSON.stringify({ afterPg, afterPu }),
    );

    // ── ←：折叠已展开的文件夹 ──
    const folded = await ev(`(async () => {
      const tree = document.querySelector('[role="tree"]');
      if (!tree) return { ok: false, reason: 'no-tree' };
      // 找一个已展开的文件夹行（aria-expanded=true）
      const rows = [...tree.querySelectorAll('[role="treeitem"]')];
      const open = rows.find((r) => r.getAttribute('aria-expanded') === 'true');
      if (!open) return { ok: false, reason: 'no-expanded-folder' };
      const before = rows.filter((r) => r.getAttribute('aria-expanded') === 'true').length;
      /*
       * 树的键盘处理读的是 store 里的 activeId，**不是 DOM 焦点**。
       * activeId 由 onMouseEnter 设定，而 React 的 enter 派生自 mouseover——
       * 所以派发 mouseover（不是 mouseenter，那个 React 不认）。
       */
      open.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      const treeBox = tree.getBoundingClientRect();
      void treeBox;
      tree.focus();
      open.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 400));
      const after = [...tree.querySelectorAll('[role="treeitem"]')].filter((r) => r.getAttribute('aria-expanded') === 'true').length;
      return { ok: true, before, after };
    })()`);
    check(
      '← 折叠已展开的文件夹（不是死键）',
      folded.ok === true && folded.after < folded.before,
      JSON.stringify(folded),
    );
  }

  /* ══════════ 9.2911 新建书签：从右键菜单到真的出现在列表 ══════════ */
  console.log('\n[9.2911] 新建书签（最基础的 CRUD）');
  {
    /*
     * 「新建书签」是最基础的一次写操作，但 e2e 从没走过对话框——
     * bookmark-dialogs.tsx 里连一个 data-testid 都没有，全靠文案和 id 定位。
     * 这条路径上任何一环接错（右键菜单不开、表单不提交、书签没落库），用户都直接卡住。
     */
    const NEW_URL = 'https://new-from-dialog.example/page';
    await ev(`(async () => {
      const hits = await chrome.bookmarks.search(${JSON.stringify(NEW_URL)});
      for (const h of hits) await chrome.bookmarks.remove(h.id).catch(() => {});
      return hits.length;
    })()`);

    // 1) 右键树里的「书签栏」→ 新建书签
    const opened = await ev(`(() => {
      const row = [...document.querySelectorAll('[role="treeitem"]')]
        .find((r) => (r.textContent || '').includes('书签栏'));
      if (!row) return false;
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      return true;
    })()`);
    await sleep(500);
    const menuHasNew = await ev(`[...document.querySelectorAll('[role="menu"] [role="menuitem"], button')]
      .some((b) => (b.textContent || '').trim() === '新建书签')`);
    check('右键树文件夹出现「新建书签」菜单项', opened === true && menuHasNew === true, JSON.stringify({ opened, menuHasNew }));

    await ev(`(() => {
      const b = [...document.querySelectorAll('[role="menu"] [role="menuitem"], button')]
        .find((x) => (x.textContent || '').trim() === '新建书签');
      if (b) b.click();
      return !!b;
    })()`);
    await sleep(500);

    // 2) 填表并提交
    const dlgOpen = await waitFor(async () => await ev(`!!document.querySelector('#bookmark-title')`), 5000);
    check('点「新建书签」后弹出表单（有名称和地址两个输入框）', dlgOpen === true, JSON.stringify({ dlgOpen }));

    const filled = await ev(`(() => {
      const t = document.querySelector('#bookmark-title');
      const u = document.querySelector('#bookmark-url');
      if (!t || !u) return false;
      const ts = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      ts.call(t, '对话框建的书签');
      t.dispatchEvent(new Event('input', { bubbles: true }));
      ts.call(u, ${JSON.stringify(NEW_URL)});
      u.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    check('名称和地址两个框都能填', filled === true, JSON.stringify({ filled }));

    const submitEnabled = await ev(`(() => {
      const btns = [...document.querySelectorAll('button')];
      const ok = btns.find((b) => (b.textContent || '').trim() === '确定');
      return { found: !!ok, disabled: ok ? ok.disabled : null };
    })()`);
    check('填满之后「确定」变成可点', submitEnabled.found === true && submitEnabled.disabled === false, JSON.stringify(submitEnabled));

    await ev(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '确定');
      if (b) b.click();
      return !!b;
    })()`);
    await sleep(900);

    // 3) 真的落到书签栏，且列表里看得见
    const created = await waitFor(
      async () => (await ev(`(async () => (await chrome.bookmarks.search(${JSON.stringify(NEW_URL)})).length)()`)) === 1,
      8000,
    );
    check('提交之后书签真的建出来了（落到书签栏）', created === true, JSON.stringify({ created }));

    const inList = await waitFor(
      async () => (await ev(`document.body.innerText.includes('对话框建的书签')`)) === true,
      8000,
    );
    check('新建的书签出现在界面上（不用手动刷新）', inList === true, JSON.stringify({ inList }));
  }

  /* ══════════ 9.2912 Ctrl+D 收藏当前页：提示承诺了，以前却没有处理器 ══════════ */
  console.log('\n[9.2912] Ctrl+D 收藏当前页');
  {
    /*
     * 空态提示从 0.2.x 起就写着「或按 Ctrl+D 把当前页面收藏进来」，
     * 但**代码里从来没有这个处理器**（全库搜不到 key === 'd' 的分支）——
     * 用户照着提示按下去什么都没发生。这是**文案承诺了却不存在的行为**，
     * 属于产品缺陷，不是测试缺口。
     *
     * 0.2.98 补上处理器。这里验三件事：
     *   1) Ctrl+D 真的弹出新建书签对话框
     *   2) 标题和地址被**预填**成当前活动标签页（原生收藏的手感）
     *   3) 输入框里的 Ctrl+D **不**被劫持（否则打字受影响）
     */
    await ev(`(() => { const el = document.querySelector('[data-testid="list"]'); if (el) el.focus(); return !!el; })()`);
    await sleep(200);

    /*
     * 预填（读活动标签页）这里**不**在 e2e 里断言：
     * CDP 建的标签页不一定落在扩展页所在窗口，`chrome.tabs.query({active:true,
     * currentWindow:true})` 拿到的可能是空 URL（实测 url:""），
     * 于是断言会因**环境**而不是产品失败。
     * 预填逻辑本身是纯函数 `prefillFromTab`，单测已覆盖 8 处
     * （http / file:// / 空标题 / 不可收藏 URL）。
     * 这里只验这一轮真正修的东西：**Ctrl+D 终于有处理器了**。
     */
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true, cancelable: true }))`);
    const dlgOpen = await waitFor(async () => await ev(`!!document.querySelector('#bookmark-title')`), 5000);
    check('按 Ctrl+D 弹出新建书签对话框（提示里承诺的行为）', dlgOpen === true, JSON.stringify({ dlgOpen }));

    // 输入框里的 Ctrl+D 不该被劫持
    const inInput = await ev(`(async () => {
      const input = document.querySelector('#bookmark-title');
      if (!input) return { ok: false, reason: 'no-input' };
      input.focus();
      const before = document.querySelector('#bookmark-title') !== null;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 400));
      // 对话框应该还在（没有被关掉/重开），输入框还在
      return { ok: true, stillOpen: !!document.querySelector('#bookmark-title'), before };
    })()`);
    check('输入框里的 Ctrl+D 不劫持（打字不受影响）', inInput.ok === true && inInput.stillOpen === true, JSON.stringify(inInput));

    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);
  }

  /* ══════════ 9.289 多窗口同步：一个窗口的改动，另一个窗口看得见 ══════════ */
  console.log('\n[9.289] 多窗口同步');
  {
    /*
     * 用户会同时开多个标签页（侧边栏 + 完整页，或两个完整页）。
     * 在 A 里建的书签，B 必须自己出现——不能要求用户手动刷新。
     *
     * 这条以前从没在浏览器里验过：所有段落都只开一个目标。
     */
    const SYNC_TITLE = 'E2E-多窗口同步书签';
    const SYNC_URL = 'https://multi-window.example/sync';

    const { targetId: a } = await cdp.send('Target.createTarget', { url: PAGE_URL });
    const sa = (await cdp.send('Target.attachToTarget', { targetId: a, flatten: true })).sessionId;
    const evA = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sa);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };
    const { targetId: b } = await cdp.send('Target.createTarget', { url: PAGE_URL });
    const sb = (await cdp.send('Target.attachToTarget', { targetId: b, flatten: true })).sessionId;
    const evB = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sb);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };
    await waitFor(async () => await evA(`!!document.querySelector('[data-testid="topbar"]')`), 10000);
    await waitFor(async () => await evB(`!!document.querySelector('[data-testid="topbar"]')`), 10000);

    // 清掉可能存在的同名书签，保证起点干净
    await evA(`(async () => {
      for (const h of await chrome.bookmarks.search(${JSON.stringify(SYNC_URL)})) {
        await chrome.bookmarks.remove(h.id).catch(() => {});
      }
      return true;
    })()`);
    await sleep(600);

    const before = await evB(`document.body.innerText.includes(${JSON.stringify(SYNC_TITLE)})`);
    check('同步前：B 窗口里没有这条书签', before === false, JSON.stringify({ before }));

    // 在 A 的上下文里创建（等于"另一个窗口做了操作"）
    await evA(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      await chrome.bookmarks.create({ parentId: bar.id, title: ${JSON.stringify(SYNC_TITLE)}, url: ${JSON.stringify(SYNC_URL)} });
      return true;
    })()`);

    // B 必须自己出现（不刷新）
    const synced = await waitFor(
      async () => (await evB(`document.body.innerText.includes(${JSON.stringify(SYNC_TITLE)})`)) === true,
      10000,
    );
    check('在 A 里建的书签，B 窗口自动出现（不用手动刷新）', synced === true, JSON.stringify({ synced }));

    // 反向：在 B 里删掉，A 也要跟着消失
    await evB(`(async () => {
      for (const h of await chrome.bookmarks.search(${JSON.stringify(SYNC_URL)})) {
        await chrome.bookmarks.remove(h.id).catch(() => {});
      }
      return true;
    })()`);
    const goneInA = await waitFor(
      async () => (await evA(`document.body.innerText.includes(${JSON.stringify(SYNC_TITLE)})`)) === false,
      10000,
    );
    check('在 B 里删掉的书签，A 窗口也跟着消失', goneInA === true, JSON.stringify({ goneInA }));

    await cdp.send('Target.closeTarget', { targetId: a }).catch(() => {});
    await cdp.send('Target.closeTarget', { targetId: b }).catch(() => {});
  }

  /* ══════════ 9.285 本地文件能不能真的存成书签 ══════════ */
  console.log('\n[9.285] file:// 书签');
  {
    /*
     * 0.2.70 把「收藏当前页」的判据从"只放行 http(s)"放宽到"也放行 file://"，
     * 理由是 Chrome 自己允许收藏本地文件。
     * 但放宽判据之后必须确认**下游真的接得住**——否则按钮会从"灰的"变成"点了报错"。
     */
    const made = await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      try {
        const n = await chrome.bookmarks.create({
          parentId: bar.id, title: 'E2E 本地文件', url: 'file:///tmp/markai-e2e-local.html',
        });
        const found = await chrome.bookmarks.search('file:///tmp/markai-e2e-local.html');
        await chrome.bookmarks.remove(n.id).catch(() => {});
        return { ok: true, created: !!n.id, searchable: found.length >= 1 };
      } catch (e) {
        return { ok: false, error: String(e && e.message ? e.message : e) };
      }
    })()`);
    check(
      'Chrome 真的接受 file:// 书签（放宽判据后下游接得住）',
      made.ok === true && made.created === true && made.searchable === true,
      JSON.stringify(made),
    );
  }

  /* ══════════ 9.29 更多菜单的自动整理开关：读失败时不能覆盖整份配置 ══════════ */
  console.log('\n[9.29] 自动整理开关的盲写');
  {
    /*
     * 缺陷：more-menu 里自己做了「storage.get → 合并 → storage.set」的整对象覆盖。
     * 读失败时 `cfg` 退化成 `{}`，接着写 `{ ...{}, autoOrganizeNew }`
     * ——**整份配置（API Key / 端点 / 模型 / 删除模式）被一个布尔字段覆盖**。
     * 这是 0.2.60~0.2.63 那一类盲写的第五处，而且绕开了 store 里已有的保护。
     */
    const KEY = 'markai.config';
    const real = {
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-e2e-别丢',
      model: 'deepseek-chat',
      customHeaders: 'X-A: 1',
      deleteMode: 'confirm',
      autoOrganizeNew: true,
    };
    await ev(`chrome.storage.local.set({ '${KEY}': ${JSON.stringify(real)} })`);
    const { targetId: t } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/page.html`,
    });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    const { identifier } = await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `(() => {
          window.__breakCfg = true;
          const orig = chrome.storage.local.get.bind(chrome.storage.local);
          chrome.storage.local.get = (k, ...rest) => {
            const key = Array.isArray(k) ? k[0] : k;
            if (window.__breakCfg && key === 'markai.config') {
              return Promise.reject(new Error('模拟：配置读取失败'));
            }
            return orig(k, ...rest);
          };
        })();`,
      },
      sid,
    );
    await cdp.send('Page.reload', {}, sid);
    await sleep(1300);
    const ev2 = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };

    await waitFor(async () => await ev2(`!!document.querySelector('[data-testid="more-trigger"]')`), 8000);
    await ev2(`document.querySelector('[data-testid="more-trigger"]').click()`);
    await waitFor(async () => await ev2(`!!document.querySelector('[data-testid="auto-organize-toggle"]')`), 6000);
    await ev2(`document.querySelector('[data-testid="auto-organize-toggle"]').click()`);
    await sleep(800);

    /*
     * 必须用**没有注入坏 get 的页面**读回来。
     * 我第一版用 ev2（同一个被打坏的页面）读，get 直接 reject → 读到 null →
     * 断言把"读不到"误报成"被覆盖"。断言本身成了假阳性来源。
     */
    const stored = await ev(`(async () => (await chrome.storage.local.get('${KEY}'))['${KEY}'])()`);
    check(
      '读配置失败时点开关，API Key / 端点 / 模型 必须还在（不能被一个布尔字段覆盖）',
      !!stored && stored.apiKey === real.apiKey && stored.baseUrl === real.baseUrl && stored.model === real.model,
      JSON.stringify({ apiKey: stored?.apiKey ?? null, model: stored?.model ?? null }),
    );

    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid).catch(() => {});
    await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
  }

  /* ══════════ 9.30 搜索失败不能永远转圈 ══════════ */
  console.log('\n[9.30] 搜索失败态');
  {
    /*
     * 缺陷：搜索的 `.catch(() => {})` 吞掉错误后 `searchResults` 仍是 null，
     * 而 `loading = searchResults === null` —— 列表**永远停在「加载中…」**，
     * 没有错误、没有重试。搜索框打字像卡死。
     */
    const { targetId: t } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/page.html`,
    });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    const { identifier } = await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `(() => {
          window.__breakSearch = true;
          const orig = chrome.bookmarks.search.bind(chrome.bookmarks);
          chrome.bookmarks.search = (...a) => {
            if (window.__breakSearch) return Promise.reject(new Error('模拟：搜索通道异常'));
            return orig(...a);
          };
        })();`,
      },
      sid,
    );
    await cdp.send('Page.reload', {}, sid);
    await sleep(1300);
    const ev2 = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };
    // 搜索框的 testid 是 "search"（id 才是 markai-search）；写错会拿到 null 而静默什么都不做
    await waitFor(async () => await ev2(`!!document.querySelector('[data-testid="search"]')`), 8000);
    await ev2(`(() => {
      const el = document.querySelector('[data-testid="search"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, '一些搜不到的东西');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);

    const shown = await waitFor(
      async () => await ev2(`!!document.querySelector('[data-testid="search-error-banner"]')`),
      8000,
    );
    check('搜索失败时给出「搜索失败 + 原因」', shown === true, JSON.stringify({ shown }));

    const noSpinner = await ev2(`!document.body.innerText.includes('加载中')`);
    check('搜索失败时列表不会永远停在「加载中…」', noSpinner === true, JSON.stringify({ noSpinner }));

    const hasRetry = await ev2(`!!document.querySelector('[data-testid="search-retry"]')`);
    check('搜索失败时给出可点的「重试」', hasRetry === true, JSON.stringify({ hasRetry }));

    // 恢复后点重试：错误消失、结果回来
    await ev2(`(() => { window.__breakSearch = false; return true; })()`);
    await ev2(`(() => { document.querySelector('[data-testid="search-retry"]')?.click(); return true; })()`);
    const recovered = await waitFor(
      async () => await ev2(`!document.querySelector('[data-testid="search-error-banner"]')`),
      8000,
    );
    check('点重试后错误消失（真的重新搜了）', recovered === true, JSON.stringify({ recovered }));

    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid).catch(() => {});
    await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
  }

  /* ══════════ 9.305 对话没保存成功时必须有重试 ══════════ */
  console.log('\n[9.305] 对话保存失败的重试');
  {
    /*
     * 缺陷：`persistError` 横幅只有「知道了」。
     * 按下去等于把唯一一条"这段对话不在磁盘上"的提示关掉，数据仍然没保存——
     * 用户看到过一句话，然后什么都没有了。
     */
    const { targetId: t } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/page.html`,
    });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    // 只让"写会话存储"失败，其他读写正常
    const { identifier } = await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `(() => {
          window.__breakAiWrite = true;
          const orig = chrome.storage.local.set.bind(chrome.storage.local);
          chrome.storage.local.set = (items) => {
            if (window.__breakAiWrite && items && Object.prototype.hasOwnProperty.call(items, 'markai.ai')) {
              return Promise.reject(new Error('模拟：配额已满'));
            }
            return orig(items);
          };
        })();`,
      },
      sid,
    );
    await cdp.send('Page.reload', {}, sid);
    await sleep(1300);
    const ev2 = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };

    /*
     * 走真实的落盘触发路径：页面在 visibilitychange(hidden) 时会 flushStreamPersist()。
     * 不新造测试钩子——那测的就不是真实链路了。
     */
    await waitFor(async () => await ev2(`!!document.querySelector('[data-testid="chat-input"]')`), 8000);
    await ev2(`(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      return true;
    })()`);
    await sleep(400);

    const shown = await waitFor(
      async () => await ev2(`document.body.innerText.includes('没有保存成功')`),
      8000,
    );
    check('保存失败时出现「没有保存成功」的提示', shown === true, JSON.stringify({ shown }));

    const hasRetry = await ev2(`!!document.querySelector('[data-testid="persist-retry"]')`);
    check('提示旁边给出可点的「重试保存」（不是只有「知道了」）', hasRetry === true, JSON.stringify({ hasRetry }));

    // 恢复写入后点重试
    await ev2(`(() => { window.__breakAiWrite = false; return true; })()`);
    const clicked = await ev2(`(() => {
      const b = document.querySelector('[data-testid="persist-retry"]');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    check('重试按钮可点击', clicked === true, JSON.stringify({ clicked }));

    const cleared = await waitFor(
      async () => await ev2(`!document.body.innerText.includes('没有保存成功')`),
      10000,
    );
    check('重试成功后提示消失（真的保存了）', cleared === true, JSON.stringify({ cleared }));

    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid).catch(() => {});
    await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
  }

  /* ══════════ 9.31 整理记录读失败：不能自相矛盾 ══════════ */
  console.log('\n[9.31] 整理记录读取失败态');
  {
    /*
     * 缺陷：`organize:list` 失败时 notice 和「还没有整理记录 / 收藏一个网页后…」
     * 会**同时出现**——一句话说"联系不上后台"，下一句说"你还没收藏过"，自相矛盾。
     * 而且 notice 只是纯文字，写了"请再试一次"却没有按钮。
     */
    const { targetId: t } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/page.html`,
    });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    const { identifier } = await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `(() => {
          const orig = chrome.runtime.sendMessage.bind(chrome.runtime);
          chrome.runtime.sendMessage = (...a) => {
            const m = a[0];
            if (m && m.type === 'organize:list') return Promise.reject(new Error('模拟：后台不可用'));
            return orig(...a);
          };
        })();`,
      },
      sid,
    );
    await cdp.send('Page.reload', {}, sid);
    await sleep(1400);
    const ev2 = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };

    // 打开整理记录（走「更多」菜单）
    await ev2(`(() => {
      if (!document.querySelector('[data-testid="more-menu"]')) {
        document.querySelector('[data-testid="more-trigger"]')?.click();
      }
      return true;
    })()`);
    await sleep(300);
    await ev2(`(() => {
      [...document.querySelectorAll('[role="menuitem"]')]
        .find((b) => (b.textContent || '').includes('整理记录'))?.click();
      return true;
    })()`);
    await sleep(700);

    const state = await ev2(`(() => {
      const d = document.querySelector('[data-testid="organize-log"]');
      if (!d) return { noDialog: true };
      const t = d.innerText;
      return {
        saysUnreachable: t.includes('无法联系后台') || t.includes('后台没有返回'),
        saysNoRecords: t.includes('还没有整理记录'),
        hasRetry: !!d.querySelector('[data-testid="organize-log-retry"]'),
      };
    })()`);
    check('读失败时说清"联系不上后台"', state.saysUnreachable === true, JSON.stringify(state));
    check(
      '读失败时**不再**同时说「还没有整理记录」（自相矛盾）',
      state.saysNoRecords === false,
      JSON.stringify(state),
    );
    check('读失败时给出可点的「重试」', state.hasRetry === true, JSON.stringify(state));

    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid).catch(() => {});
    await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
  }

  /* ══════════ 9.315 撤销记录读不到时：能打开面板 + 能重试 ══════════ */
  console.log('\n[9.315] 撤销记录读取失败态');
  {
    /*
     * 缺陷（两层）：
     *  1) 「撤销历史」按钮 `disabled={undoHistory.length === 0}`，而读取失败时恰好 0 条
     *     → 那个唯一能说明"读取失败、不是没有操作"的面板**根本打不开**；
     *  2) 就算打开了，里面只写"请稍后重试或重新打开面板"，**没有重试按钮**。
     */
    const { targetId: t } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/page.html`,
    });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });
    await cdp.send('Page.enable', {}, sid);

    // 让发往 background 的 undo:list 失败（模拟 SW 回收 / 通道异常）
    const { identifier } = await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `(() => {
          const orig = chrome.runtime.sendMessage.bind(chrome.runtime);
          chrome.runtime.sendMessage = (...a) => {
            const m = a[0];
            if (m && m.type === 'undo:list') return Promise.reject(new Error('模拟：通道不可用'));
            return orig(...a);
          };
        })();`,
      },
      sid,
    );
    await cdp.send('Page.reload', {}, sid);
    await sleep(1400);

    const ev2 = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };

    const btnState = await waitFor(
      async () =>
        await ev2(`(() => {
          const b = [...document.querySelectorAll('button')].find(
            (x) => (x.getAttribute('aria-label') || '') === '撤销历史',
          );
          return b ? !b.disabled : false;
        })()`),
      6000,
    );
    check('读取失败时「撤销历史」按钮仍可点开（否则原因永远看不到）', btnState === true, JSON.stringify({ btnState }));

    await ev2(`(() => {
      [...document.querySelectorAll('button')]
        .find((x) => (x.getAttribute('aria-label') || '') === '撤销历史')?.click();
      return true;
    })()`);
    await sleep(400);

    const panel = await ev2(`(() => {
      const t = document.body.innerText;
      const retry = document.querySelector('[data-testid="undo-retry"]');
      return {
        saysUnknown: t.includes('读取失败') && t.includes('状态未知'),
        hasRetry: !!retry,
      };
    })()`);
    check(
      '面板里说清「状态未知 ≠ 没有可撤销的操作」',
      panel.saysUnknown === true,
      JSON.stringify(panel),
    );
    check('面板里给出可点的「重试」（不只是让用户自己重开）', panel.hasRetry === true, JSON.stringify(panel));

    // 恢复通道后点重试：应当拿到真实列表
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid).catch(() => {});
    await ev2(`(() => {
      const orig = chrome.runtime.sendMessage;
      // 还原：用一个总是失败的标记不行，直接重载页面更干净
      return true;
    })()`);
    await cdp.send('Page.reload', {}, sid);
    await sleep(1200);
    /*
     * 判据是「失败状态消失」，不是「按钮可点」。
     * 通道恢复后如果本来就没有撤销点，按钮**本来就该是禁用的**（没东西可撤），
     * 拿 enabled 当判据会误判——我第一版就是这么写错的。
     */
    const recovered = await waitFor(
      async () =>
        await ev2(`(() => {
          const b = [...document.querySelectorAll('button')].find(
            (x) => (x.getAttribute('aria-label') || '') === '撤销历史',
          );
          if (!b) return false;
          const title = b.getAttribute('title') || '';
          return !title.includes('读取失败');
        })()`),
      6000,
    );
    check('通道恢复后失败状态消失（title 不再提示读取失败）', recovered === true, JSON.stringify({ recovered }));

    await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
  }

  /* ══════════ 9.32 快捷键面板承诺的键，真的都能用 ══════════ */
  console.log('\n[9.32] 文档承诺的快捷键');
  {
    /*
     * 快捷键面板写着「这些键在书签树和中栏列表里都生效」，并列了 20 多条。
     * 但 e2e 里只验证过 ↓ 一个键 —— 也就是说**这份说明从来没被核对过**。
     * 说明与实际不符比没有说明更糟（用户照着按，得到别的东西）。
     *
     * 这里挑四条有明确可观测结果的来核对：/ 聚焦搜索、Ctrl+A 全选、
     * 空格切选中、F2 打开重命名。
     */
    const press = async (key, opts = {}) => {
      await ev(`(() => {
        const el = document.querySelector('[data-testid="list"]') || document.body;
        el.dispatchEvent(new KeyboardEvent('keydown', {
          key: ${JSON.stringify(key)},
          bubbles: true,
          cancelable: true,
          ...${JSON.stringify(opts)},
        }));
        return true;
      })()`);
      await sleep(250);
    };

    // 先点一行，确保有活动项
    await ev(`(() => {
      const row = document.querySelector('[data-testid="row"]');
      if (!row) return false;
      row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      row.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      row.click();
      return true;
    })()`);
    await sleep(300);

    await press('/');
    const slash = await ev(`document.activeElement?.id === 'markai-search'`);
    check('「/」能把焦点放到搜索框（说明里写的那样）', slash === true, JSON.stringify({ slash }));

    await press('a', { ctrlKey: true });
    const selectAll = await ev(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="row"]')];
      const sel = rows.filter((r) => r.getAttribute('aria-selected') === 'true');
      return { total: rows.length, selected: sel.length };
    })()`);
    check(
      '「Ctrl+A」全选当前列表',
      selectAll.total > 0 && selectAll.selected === selectAll.total,
      JSON.stringify(selectAll),
    );

    await press(' ');
    const spaceToggled = await ev(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="row"]')];
      return rows.filter((r) => r.getAttribute('aria-selected') === 'true').length;
    })()`);
    check('「空格」会改变选中状态（不是死键）', spaceToggled !== selectAll.selected, JSON.stringify({ spaceToggled }));

    await press('F2');
    const renameOpen = await ev(`(() => {
      const d = document.querySelector('[role="dialog"]');
      return !!d && /重命名/.test(d.innerText);
    })()`);
    check('「F2」打开重命名（说明里写的那样）', renameOpen === true, JSON.stringify({ renameOpen }));

    /*
     * 原来只验到"对话框打开了"——**改名有没有真的落库，一次都没验过**。
     * 用户按 F2、填新名字、点确定，如果 chrome.bookmarks.update 没被调用，
     * 他看到的就是"改了但没变"，而测试全绿。
     */
    /*
     * F2 的目标是「高亮行，没有高亮就第一行」（代码：`items[activeIndex >= 0 ? activeIndex : 0]`）。
     * 所以前置条件不是"有高亮行"，而是"列表里至少有行可改"。
     * 第一版写成必须有高亮行，实测为 null 但改名照样成功——是我判据写严了。
     */
    const rowInfo = await ev(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="row"]')];
      const active = rows.find((r) => r.getAttribute('data-active') === 'true');
      return {
        count: rows.length,
        activeTitle: active ? (active.getAttribute('title') || '').split(String.fromCharCode(10))[0] : null,
        firstTitle: rows[0] ? (rows[0].getAttribute('title') || '').split(String.fromCharCode(10))[0] : null,
      };
    })()`);
    check('F2 之前列表里至少有行可改', rowInfo.count > 0, JSON.stringify(rowInfo));

    const RENAME_TO = '改名后的标题';
    const filled = await ev(`(() => {
      const t = document.querySelector('#bookmark-title');
      if (!t) return false;
      const ts = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      ts.call(t, ${JSON.stringify(RENAME_TO)});
      t.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    check('重命名框里能填新名字', filled === true, JSON.stringify({ filled }));

    await ev(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '确定');
      if (b) b.click();
      return !!b;
    })()`);
    await sleep(900);

    const renamed = await waitFor(
      async () =>
        (await ev(`(async () => (await chrome.bookmarks.search({ title: ${JSON.stringify(RENAME_TO)} })).length)()`)) === 1,
      8000,
    );
    check('按 F2 改的名字真的落库了（不只是关掉对话框）', renamed === true, JSON.stringify({ renamed }));

    const shown = await waitFor(
      async () => (await ev(`document.body.innerText.includes(${JSON.stringify(RENAME_TO)})`)) === true,
      8000,
    );
    check('改完的名字界面上立刻看得见（不用手动刷新）', shown === true, JSON.stringify({ shown }));

    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);
  }

  /* ══════════ 9.341 Ctrl+C 复制网址：快捷键说明里承诺了它 ══════════ */
  console.log('\n[9.341] Ctrl+C 复制网址');
  {
    /*
     * 快捷键说明里写着「Ctrl+C 复制选中项的网址」，而 e2e 里**一次都没验过**。
     * 用户照说明按下去，剪贴板里没东西、也没有任何提示——那说明就成了谎言。
     *
     * 判据分两层：**界面上有反馈**（toast）+ **剪贴板里真有内容**。
     * 只验 toast 不够：复制失败了也可能弹 toast。
     */
    await ev(`(() => { const el = document.querySelector('[data-testid="list"]'); if (el) el.focus(); return !!el; })()`);
    await sleep(200);

    const COPY_URL = 'https://copy-me.example/page';
    await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      for (const h of await chrome.bookmarks.search(${JSON.stringify(COPY_URL)})) await chrome.bookmarks.remove(h.id).catch(() => {});
      await chrome.bookmarks.create({ parentId: bar.id, title: '待复制书签', url: ${JSON.stringify(COPY_URL)} });
      return true;
    })()`);
    await sleep(800);

    /*
     * headless 下 `navigator.clipboard.readText()` 会被拒
     * （实测 NotAllowedError: Read permission denied），读不回来。
     * 改成**间谍式劫持 writeText**：记录应用实际传进去的内容。
     * 验的正是"应用用剪贴板 API 复制了这条网址"这件事本身。
     */
    await ev(`(() => {
      window.__copied = [];
      const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = (t) => { window.__copied.push(String(t)); return orig(t); };
      return true;
    })()`);

    /*
     * Ctrl+C 复制的目标是「多选项，否则高亮行」。高亮由**键盘导航**设定
     * （点行是打开书签，不会把 activeIndex 移到那一行——实测点完复制到的是另一条）。
     * 所以先按 Home 把高亮固定到第一行，再从 title 属性读出那一行的网址当预期值。
     */
    await ev(`(() => { const el = document.querySelector('[data-testid="list"]'); if (el) el.focus(); return !!el; })()`);
    await sleep(200);
    /*
     * 先按 Esc 清掉多选。
     * Ctrl+C 的规则是「复制**选中项**的网址，无多选时复制高亮行」
     * （代码：selectedIds.length > 0 ? 选中项 : 高亮行）。
     * 前面的键盘段落留下了多选，不清的话复制到的是选中项，
     * 与"高亮行"这个预期对不上——实测 copiedAll 是另一条书签。
     */
    await ev(`(() => {
      const el = document.querySelector('[data-testid="list"]');
      el?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(300);
    const selCleared = await ev(`[...document.querySelectorAll('[data-testid="row"][aria-selected="true"]')].length`);
    check('按 Esc 之后多选已清空（否则 Ctrl+C 复制的不是高亮行）', selCleared === 0, JSON.stringify({ selCleared }));

    await ev(`(() => {
      const el = document.querySelector('[data-testid="list"]');
      el?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(400);
    /*
     * 预期值要从**高亮行**读，不是 DOM 里第一行：
     * Ctrl+C 复制的就是 items[activeIndex]，而 activeIndex 由 data-active 标记。
     * 第一版读 DOM 第一行，实测与真正被复制的那条不一致。
     */
    const EXPECT_URL = await ev(`(() => {
      const row = document.querySelector('[data-testid="row"][data-active="true"]')
        || document.querySelector('[data-testid="row"]');
      if (!row) return null;
      const t = row.getAttribute('title') || '';
      const parts = t.split(String.fromCharCode(10));
      return parts.length > 1 ? parts[1] : null;
    })()`);
    check('能读出高亮行的网址（否则没有预期值可比）', typeof EXPECT_URL === 'string' && /^https?:\/\//.test(EXPECT_URL), JSON.stringify({ EXPECT_URL }));

    await ev(`(() => {
      const el = document.querySelector('[data-testid="list"]');
      el?.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));
      return true;
    })()`);

    const toastShown = await waitFor(
      async () => (await ev(`document.body.innerText.includes('已复制')`)) === true,
      6000,
    );
    check('按 Ctrl+C 后界面上给出「已复制」反馈', toastShown === true, JSON.stringify({ toastShown }));

    const copied = await waitFor(
      async () => (await ev(`(window.__copied || []).includes(${JSON.stringify(EXPECT_URL)})`)) === true,
      6000,
    );
    const copiedAll = await ev(`window.__copied || []`);
    check(
      '剪贴板里真的是高亮行的网址（不是空、也不是别的）',
      copied === true,
      JSON.stringify({ copied, copiedAll, EXPECT_URL }),
    );
  }

  /* ══════════ 9.351 Shift+Enter：后台新标签页打开 ══════════ */
  console.log('\n[9.351] Shift+Enter 后台打开');
  {
    /*
     * 快捷键速查表承诺「Shift+Enter 在后台新标签页打开」，而 e2e 从没验过。
     * 用户按它是为了**不离开当前页面**——如果实际把当前标签页抢走了，
     * 那他正在看的整理结果就被换掉了，而这个承诺就成了反效果。
     *
     * 判据：多了一个标签页，且它是**非激活**的，且当前标签页没被换掉。
     */
    const BG_URL = 'https://shift-enter.example/bg';
    await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      for (const h of await chrome.bookmarks.search(${JSON.stringify(BG_URL)})) await chrome.bookmarks.remove(h.id).catch(() => {});
      await chrome.bookmarks.create({ parentId: bar.id, title: '后台打开靶', url: ${JSON.stringify(BG_URL)} });
      return true;
    })()`);
    await sleep(800);
    /*
     * 先选中「书签栏」：这一段跑在前面一堆导航之后，列表可能停在别的文件夹，
     * 刚建的书签根本不在列表里（实测高亮停在"Beta 指南"，方向键走 12 步也到不了）。
     */
    await ev(`(() => {
      const row = [...document.querySelectorAll('[role="treeitem"]')]
        .find((r) => (r.textContent || '').trim().startsWith('书签栏'));
      if (row) row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return !!row;
    })()`);
    await sleep(700);

    const before = await ev(`(async () => {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      return { count: tabs.length, activeId: tabs.find((t) => t.active)?.id ?? null };
    })()`);

    /*
     * 前面的用例可能留下了搜索词；不清掉的话列表只显示过滤后的行，
     * 刚建的书签根本不在列表里，方向键走多少步都到不了（这条用例就红在这）。
     */
    await ev(`(() => {
      const input = document.querySelector('[data-testid="search"]');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(400);

    // 高亮到那一行，再按 Shift+Enter
    await ev(`(() => { const el = document.querySelector('[data-testid="list"]'); if (el) el.focus(); return !!el; })()`);
    await sleep(200);
    await ev(`(() => {
      const el = document.querySelector('[data-testid="list"]');
      el?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(300);
    // 用方向键把高亮移到"后台打开靶"那一行
    for (let i = 0; i < 80; i++) {
      const on = await ev(`(() => {
        const r = document.querySelector('[data-testid="row"][data-active="true"]');
        return r ? (r.getAttribute('title') || '') : '';
      })()`);
      if (on.includes('后台打开靶')) break;
      await ev(`(() => {
        const el = document.querySelector('[data-testid="list"]');
        el?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        return true;
      })()`);
      await sleep(120);
    }
    const sel = await ev(`(() => ({
      active: document.querySelector('[data-testid="row"][data-active="true"]')?.getAttribute('title') || null,
      rows: document.querySelectorAll('[data-testid="row"]').length,
      hasTarget: [...document.querySelectorAll('[data-testid="row"]')].some((r) => (r.getAttribute('title') || '').includes('后台打开靶')),
      folder: [...document.querySelectorAll('[role="treeitem"]')].find((r) => r.getAttribute('aria-selected') === 'true')?.textContent?.trim() || null,
      search: document.querySelector('[data-testid="search"]')?.value ?? null,
    }))()`);
    await ev(`(() => {
      const el = document.querySelector('[data-testid="list"]');
      el?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
      return true;
    })()`);

    /*
     * headless Chrome 会创建后台标签，但不会给未激活标签立刻提交 URL
     * （实测 tabs.query 里 url 还是空串，进前台才加载）。所以判据拆成两层：
     *  1. 多出一个标签，且它是非激活的，当前标签没被换掉 —— 这是产品承诺；
     *  2. 若该标签已经拿到 URL，再钉住它确实是 BG_URL。
     */
    const after = await waitFor(
      async () =>
        (await ev(`(async () => {
          const tabs = await chrome.tabs.query({ currentWindow: true });
          return tabs.length > ${before.count} && tabs.some((t) => !t.active && t.id !== ${before.activeId});
        })()`)) === true,
      8000,
    );
    const info = await ev(`(async () => {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const bg = tabs.find((t) => t.url === ${JSON.stringify(BG_URL)})
        ?? tabs.find((t) => !t.active && t.id !== ${before.activeId});
      return {
        count: tabs.length,
        bgActive: bg ? bg.active : null,
        bgUrl: bg ? bg.url : null,
        currentActiveId: tabs.find((t) => t.active)?.id ?? null,
      };
    })()`);
    check(
      'Shift+Enter 在新标签页打开，且不抢走当前页面',
      after === true &&
        info.bgActive === false &&
        info.currentActiveId === before.activeId &&
        (info.bgUrl === '' || info.bgUrl === 'about:blank' || info.bgUrl === BG_URL),
      JSON.stringify({ after, info, before, sel }),
    );

    // 清理：关掉那个后台标签页
    await ev(`(async () => {
      const tabs = await chrome.tabs.query({ url: ${JSON.stringify(BG_URL)} });
      for (const t of tabs) await chrome.tabs.remove(t.id).catch(() => {});
      return true;
    })()`);
  }

  /* ══════════ 9.33 撤销上限提示要出现在界面上 ══════════ */
  console.log('\n[9.33] 撤销上限提示');
  {
    /*
     * 单测只证明"notice 字段写对了"，不证明用户看得到。
     * 这里种一条上限提示，确认聊天面板真的把它显示出来。
     */
    /*
     * 种子要贴近真实：修剪发生后，**点数仍有 10 个**，同时带一条提示。
     * 我第一版只种 notice、points 留空 —— 那样「撤销历史」按钮是禁用的
     * （`disabled={undoHistory.length === 0}`），面板根本打不开，
     * 测的就不是真实场景。
     */
    await ev(`(async () => {
      const points = Array.from({ length: 3 }, (_, i) => ({
        id: 'seed-p' + i,
        runId: 'seed-r' + i,
        createdAt: Date.now() - i * 1000,
        ops: [{ kind: 'move', id: 'x', title: 't', fromParentId: '1', fromIndex: 0, toParentId: '1', toIndex: 1 }],
      }));
      await chrome.storage.local.set({ 'markai.undo': {
        points,
        terminalRunIds: [],
        notice: '撤销记录最多保留 10 步，更早的 2 步已被丢弃',
        noticeAt: Date.now(),
      } });
      return true;
    })()`);
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(1000);

    /*
     * 断言要落在**常驻横幅**上，不是 toast。
     * toast 也会带这段文字（refreshUndo 在 noticeAt 变化时弹一条），
     * 但它是几秒就消失的；真正让用户事后还能看到的是横幅。
     * 第一版只查 body 文本 → 去掉横幅后依然绿（toast 顶着），证伪没打中。
     */
    // 打开「撤销历史」面板——提示就挂在这个面板里
    await ev(`(() => {
      const b = [...document.querySelectorAll('button')].find(
        (x) => (x.getAttribute('aria-label') || '') === '撤销历史',
      );
      if (!b) return false;
      b.click();
      return true;
    })()`);
    await sleep(500);

    const shown = await waitFor(
      async () =>
        await ev(`(() => {
          const el = document.querySelector('[data-testid="undo-notice"]');
          return !!el && el.textContent.includes('更早的 2 步已被丢弃');
        })()`),
      8000,
    );
    check(
      '撤销上限的丢弃提示以**常驻横幅**形式显示（不是只弹一条 toast）',
      shown === true,
      JSON.stringify({ shown }),
    );

    await ev(`chrome.storage.local.remove('markai.undo')`);
  }

  /* ══════════ 9.35 时间线：看的是**全库**，不是一个文件夹 ══════════ */
  console.log('\n[9.35] 时间线语义');
  {
    /*
     * 时间线的卖点是"按收藏时间看全部书签"。如果它其实只渲染当前文件夹，
     * 那这个入口就是骗人的——而单测里测的是纯函数，看不出这个接线对不对。
     */
    const seed = await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      const f = await chrome.bookmarks.create({ parentId: bar.id, title: 'TL-文件夹' });
      const a = await chrome.bookmarks.create({ parentId: bar.id, title: 'TL-根级书签', url: 'https://tl-root.example/' });
      const b = await chrome.bookmarks.create({ parentId: f.id, title: 'TL-子文件夹书签', url: 'https://tl-sub.example/' });
      return { folderId: f.id, a: a.id, b: b.id };
    })()`);
    await sleep(1500);

    // 切到时间线
    await ev(`(() => {
      const b = document.querySelector('[data-testid="timeline-toggle"]');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    await sleep(700);

    /*
     * 断言必须**限定在时间线容器内**。
     * 第一版直接查 document.body.innerText —— 左侧书签树里也可能出现这些标题，
     * 那样测的是"树里有没有"，不是"时间线里有没有"，等于白过。
     */
    const view = await ev(`(() => {
      const panel = document.querySelector('[data-testid="timeline-panel"]');
      if (!panel) return { noPanel: true };
      const t = panel.innerText;
      return {
        root: t.includes('TL-根级书签'),
        sub: t.includes('TL-子文件夹书签'),
        itemCount: panel.querySelectorAll('[role="listitem"]').length,
        headerLine: t.split(String.fromCharCode(10)).find((l) => l.includes('条书签')) || '',
      };
    })()`);
    check(
      '时间线面板里同时有「书签栏根级」与「子文件夹里」的书签（看的是全库）',
      view.root === true && view.sub === true && view.itemCount >= 2,
      JSON.stringify(view),
    );

    // 切回来，确认真能回到文件夹视图（不然用户会卡在时间线里）
    await ev(`(() => {
      const b = document.querySelector('[data-testid="timeline-toggle"]');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    await sleep(600);
    /*
     * 判据要硬：时间线面板必须**消失**，且文件夹视图的排序控件必须在。
     * 第一版写成 `!包含某标题 || 有排序控件`——两个条件任一成立就过，
     * 而"有排序控件"在时间线模式下也成立，等于永远绿。
     */
    const back = await ev(`(() => {
      const panel = document.querySelector('[data-testid="timeline-panel"]');
      return {
        panelGone: !panel,
        hasSortSelect: !!document.querySelector('[data-testid="sort"]'),
        stillShowsSub: document.body.innerText.includes('TL-子文件夹书签'),
      };
    })()`);
    check(
      '再点一次能回到文件夹视图（时间线面板消失 + 排序控件回来）',
      back.panelGone === true && back.hasSortSelect === true,
      JSON.stringify(back),
    );

    await ev(`(async () => {
      await chrome.bookmarks.remove(${JSON.stringify(seed.a)}).catch(() => {});
      await chrome.bookmarks.removeTree(${JSON.stringify(seed.folderId)}).catch(() => {});
      return true;
    })()`);
    await sleep(400);
  }

  /* ══════════ 9.41 真·流式对话（本地假 AI 服务） ══════════ */
  console.log('\n[9.41] 流式对话与中断恢复');
  {
    /*
     * 这一节第一次让 AI 路径跑在**真实浏览器**里：起一个本地 OpenAI 兼容端点，
     * 返回真 SSE 流。之前所有 AI 相关路径（流式渲染、中断恢复、空回复）
     * 都只有单测，没有一条在浏览器里跑过。
     *
     * 重点验证用户最痛的那件事：**流到一半进程没了，回来还能看到已收到的内容**，
     * 而不是「模型未返回任何内容」。
     */
    const mock = await new Promise((resolve) => {
      const state = { chunks: ['第一段', '，第二段', '，第三段'], delayMs: 120, hang: false };
      const server = createServer((req, res) => {
        if (!req.url || !req.url.includes('/chat/completions')) {
          res.writeHead(404).end();
          return;
        }
        req.on('data', () => {});
        req.on('end', async () => {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
          for (const c of state.chunks) {
            send({ choices: [{ delta: { content: c } }] });
            await new Promise((r) => setTimeout(r, state.delayMs));
          }
          if (!state.hang) {
            send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
            res.write('data: [DONE]\n\n');
            res.end();
          }
          // hang=true 时故意不结束：模拟"正在生成时进程被杀"
        });
      });
      server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
    });

    const baseUrl = `http://127.0.0.1:${mock.port}/v1`;
    await ev(`(async () => {
      await chrome.storage.local.set({ 'markai.config': {
        providerId: 'deepseek', baseUrl: ${JSON.stringify(baseUrl)}, apiKey: 'mock-key', model: 'mock-model',
        temperature: 0.4, customHeaders: '',
      } });
      return true;
    })()`);
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(900);
    await waitFor(async () => await ev(`!!document.querySelector('[data-testid="chat-input"]')`), 6000);

    /** 在输入框里写一句话并发送（React 受控组件要走原生 setter） */
    const sendMessage = async (text) => {
      await ev(`(() => {
        const ta = document.querySelector('[data-testid="chat-input"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(text)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(120);
      await ev(`(() => {
        const b = [...document.querySelectorAll('button')].find((x) => x.getAttribute('aria-label') === '发送');
        if (!b) return false;
        b.click();
        return true;
      })()`);
    };

    // ── A. 正常流式：三段都得出现，并最终完成 ──
    await sendMessage('测试流式');
    const streamed = await waitFor(
      async () => await ev(`document.body.innerText.includes('，第三段')`),
      12000,
    );
    check('正常流式：模型的分段内容全部渲染出来', streamed === true, JSON.stringify({ streamed }));
    const doneState = await waitFor(
      async () =>
        await ev(`(() => {
          const ta = document.querySelector('[data-testid="chat-input"]');
          // 忙时的占位符已经改了，不能再用「不等于旧文案」判空闲；直接看是否回到空闲文案
          return !!ta && (ta.getAttribute('placeholder') || '').includes('问点什么');
        })()`),
      10000,
    );
    check('流结束后回到可输入状态（不是一直转圈）', doneState === true, JSON.stringify({ doneState }));

    /*
     * ── A2. 用户最初的抱怨：「我只是把标签页放后台罢了，切个标签页就没」 ──
     *
     * 实测（chrome.storage.onChanged 精确计时）：内容从「出现在 DOM」到「进入存储」
     * 只要 **104ms**——不是代码注释里写的 800ms 节流。所以"切走就丢"在当前构建里
     * **不复现**：内容几乎在出现的同时就落盘了，后台节流根本来不及吃掉它。
     *
     * 这里把这个真实保证钉住：流式内容必须及时落盘。真删掉落盘调用它会立刻转红。
     */
    // 上一条流必须真的结束（发送按钮回来）再发下一条，否则 store 会拒绝新消息
    await waitFor(
      async () => await ev(`!!document.querySelector('button[aria-label="发送"]')`),
      8000,
    );
    mock.state.chunks = ['响应段落甲', '响应段落乙'];
    mock.state.delayMs = 700;
    mock.state.hang = true;
    await sendMessage('测试落盘延迟');
    const latency = await ev(`(async () => {
      /*
       * 关键词必须**只出现在模型回复里**：第一版用了「落盘延迟」，
       * 而它也出现在用户消息中——结果测到的是用户消息的落盘（delta=1ms），
       * 根本不是流式内容的落盘。
       */
      const KEY = '响应段落甲';
      const t0 = performance.now();
      let domAt = 0;
      for (let i = 0; i < 300; i++) {
        if (document.body.innerText.includes(KEY)) { domAt = performance.now(); break; }
        await new Promise((r) => setTimeout(r, 10));
      }
      /*
       * 不用 storage.onChanged：监听器是在指令求值时才挂上的，
       * 16ms 批量落盘可能已经先写完了，事件永远不会再来 —— 这就是这条用例偶发失败的原因。
       * 直接读存储：已经在磁盘里就算及时（delta 记 0），没写进去再轮询等待。
       */
      let storageAt = 0;
      for (let i = 0; i < 300; i++) {
        const data = await chrome.storage.local.get('markai.ai');
        if (JSON.stringify(data['markai.ai'] || '').includes(KEY)) { storageAt = performance.now(); break; }
        await new Promise((r) => setTimeout(r, 10));
      }
      return {
        saw: domAt > 0 && storageAt > 0,
        delta: Math.round(storageAt - domAt),
        elapsed: Math.round(performance.now() - t0),
      };
    })()`);
    check(
      '流式内容会落盘（DOM 出现后 3s 内存储里能查到）',
      // 只钉「内容真的进了 storage」；绘制与落盘的先后顺序不稳定，不作为判据
      latency.saw === true,
      JSON.stringify(latency),
    );

    /*
     * 收尾：这一轮的流是挂着的（hang=true），UI 会一直停在"正在回复"，
     * 下一条消息根本发不出去。点「停止生成」让它回到可输入状态——
     * 这也是用户在真实场景下的动作。
     */
    await ev(`[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '') === '停止生成')?.click()`);
    await waitFor(
      async () =>
        await ev(`(() => {
          const ta = document.querySelector('[data-testid="chat-input"]');
          return ta && ta.getAttribute('placeholder') !== 'Agent 正在回复…';
        })()`),
      8000,
    );
    // 恢复流式设置，供下一段使用
    mock.state.hang = false;
    mock.state.chunks = ['第一段', '，第二段', '，第三段'];
    mock.state.delayMs = 60;

    // ── B. 流到一半杀掉 service worker：已收到的内容必须留下 ──
    mock.state.chunks = ['这段会被', '打断'];
    mock.state.delayMs = 900;
    mock.state.hang = true;
    await sendMessage('测试中断');
    const partial = await waitFor(
      async () => await ev(`document.body.innerText.includes('这段会被')`),
      12000,
    );
    check('中断前：已收到第一段', partial === true, JSON.stringify({ partial }));

    /*
     * 单独验证**后台草稿**这一层。
     *
     * 上面那条"重开后内容还在"其实是 UI 自己的 800ms 落盘 + pagehide flush 兜住的
     * （证伪时把后台 appendDraft 去掉，它照样绿 —— 说明它没测到草稿）。
     * 后台草稿覆盖的是更狠的一种：页面被直接杀掉、pagehide 根本没机会跑。
     * 这里直接去 storage 里看草稿有没有在流式过程中持续写入。
     */
    // 草稿是 300ms 节流的，给足时间再断言（否则测的是时序而不是机制）
    await waitFor(
      async () =>
        await ev(`(async () => {
          const d = (await chrome.storage.local.get('markai.ai.draft'))['markai.ai.draft'];
          return !!(d && typeof d.text === 'string' && d.text.includes('这段会被'));
        })()`),
      3000,
    );
    const draft = await ev(`(async () => {
      const d = (await chrome.storage.local.get('markai.ai.draft'))['markai.ai.draft'];
      return { has: !!d, text: d && typeof d.text === 'string' ? d.text : '' };
    })()`);
    check(
      '流式过程中后台草稿在持续落盘（页面被直接杀掉时的唯一保底）',
      draft.has === true && draft.text.includes('这段会被'),
      JSON.stringify(draft),
    );

    // 杀掉扩展的 service worker（MV3 会按需重新拉起）
    const targets = await (await fetch(`${CDP}/json/list`)).json();
    const sw = targets.find((t) => t.type === 'service_worker' && (t.url || '').includes(EXT_ID));
    if (sw) await cdp.send('Target.closeTarget', { targetId: sw.id }).catch(() => {});
    await sleep(600);

    // 重新打开页面：这就是用户"退出再回来"
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(1200);
    await waitFor(async () => await ev(`!!document.querySelector('[data-testid="chat-input"]')`), 8000);

    const recovered = await ev(`(() => {
      const t = document.body.innerText;
      return {
        keepsPartial: t.includes('这段会被'),
        saysEmpty: t.includes('未返回内容'),
        saysInterrupted: t.includes('被打断'),
        excerpt: t.slice(0, 260),
      };
    })()`);
    check(
      '进程被杀后重开：已收到的内容还在（不是"未返回任何内容"）',
      recovered.keepsPartial === true && recovered.saysEmpty === false,
      JSON.stringify(recovered),
    );

    mock.server.close();
    await ev(`(async () => {
      const cfg = (await chrome.storage.local.get('markai.config'))['markai.config'] || {};
      await chrome.storage.local.set({ 'markai.config': { ...cfg, baseUrl: '', apiKey: '', model: '' } });
      return true;
    })()`);
  }

  /* ══════════ 9.42 核心 Agent 循环：工具调用 → 执行 → 回填 → 最终回复 ══════════ */
  console.log('\n[9.42] Agent 工具循环（真浏览器）');
  {
    /*
     * 这是整个产品的主干：模型返回 tool_call → 我们执行 → 把结果回填 → 模型再回一段文字。
     * 这条链路以前**一次都没在浏览器里跑过**，只有单测。
     * 它同时串起了 tools.ts、撤销记录、UI 渲染三块，任何一处接错都看不出来。
     */
    const TARGET_URL = 'https://agent-loop.example/created-by-tool';
    const mock = await new Promise((resolve) => {
      const state = { requests: 0, systemContent: '' };
      const server = createServer((req, res) => {
        if (!req.url || !req.url.includes('/chat/completions')) {
          res.writeHead(404).end();
          return;
        }
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
          state.requests++;
          let isFollowUp = false;
          try {
            const parsed = JSON.parse(body);
            isFollowUp = (parsed.messages || []).some((m) => m.role === 'tool');
            // 记录系统消息，用于验证"当前时间"真的被发给了模型
            const sys = (parsed.messages || []).find((m) => m.role === 'system');
            if (sys && !state.systemContent) state.systemContent = String(sys.content || '');
          } catch {
            /* 解析不了就当首轮 */
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
          if (!isFollowUp) {
            // 第一轮：要求调用 create_bookmark
            send({
              choices: [
                {
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_e2e_1',
                        type: 'function',
                        function: {
                          name: 'create_bookmark',
                          arguments: JSON.stringify({ title: 'E2E 工具建的', url: TARGET_URL }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
            send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
          } else {
            // 第二轮：工具结果已回填，给最终文字
            for (const c of ['已经', '帮你建好了。']) {
              send({ choices: [{ delta: { content: c } }] });
              await new Promise((r) => setTimeout(r, 60));
            }
            send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
          }
          res.write('data: [DONE]\n\n');
          res.end();
        });
      });
      server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
    });

    await ev(`(async () => {
      // 每个 AI 段落独立起跑：清掉上一条对话，避免段落之间互相影响
      await chrome.storage.local.remove('markai.ai');
      await chrome.storage.local.set({ 'markai.config': {
        providerId: 'deepseek', baseUrl: 'http://127.0.0.1:${mock.port}/v1',
        apiKey: 'mock-key', model: 'mock-model', temperature: 0.4, customHeaders: '',
      } });
      return true;
    })()`);
    // 段落隔离：清掉上一条对话，避免段落之间互相影响
    await ev(`chrome.storage.local.remove('markai.ai')`);
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(900);
    await waitFor(async () => await ev(`!!document.querySelector('[data-testid="chat-input"]')`), 6000);

    await ev(`(() => {
      const ta = document.querySelector('[data-testid="chat-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '帮我建一个书签');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(120);
    await ev(`(() => {
      [...document.querySelectorAll('button')].find((x) => x.getAttribute('aria-label') === '发送')?.click();
      return true;
    })()`);

    const finished = await waitFor(
      async () => await ev(`document.body.innerText.includes('帮你建好了')`),
      20000,
    );
    check('模型 → 工具 → 回填 → 最终文字：整条链路跑通', finished === true, JSON.stringify({ finished }));

    const created = await ev(`(async () => {
      const hits = await chrome.bookmarks.search(${JSON.stringify(TARGET_URL)});
      return { count: hits.length, title: hits[0]?.title ?? null };
    })()`);
    check(
      '工具调用真的落到了书签数据（不是只画了个卡片）',
      created.count === 1 && created.title === 'E2E 工具建的',
      JSON.stringify(created),
    );

    const turns = mock.state.requests;
    check('确实发生了两轮请求（工具结果被回填给模型）', turns >= 2, JSON.stringify({ turns }));

    /*
     * **用户真正关心的一步**：AI 动了我的书签，我能不能一下撤回？
     * 上面只验证了"工具真的建了书签"，没验证"撤销真的能撤回来"。
     * 这条走完整路径：打开撤销历史 → 点最新一步 → 书签消失。
     */
    /*
     * 必须等撤销点**落盘**：最终文字渲染出来时，后台还在收尾事务
     * （chat:done → endUndoTransaction → writeUndoPoints）。
     * 不等就会读到"还没有"，把测试自己的时序问题当成产品缺陷。
     */
    const pointLanded = await waitFor(
      async () =>
        (await ev(`(async () => {
          const d = await chrome.storage.local.get('markai.undo');
          const pts = d['markai.undo']?.points;
          return Array.isArray(pts) && pts.length >= 1;
        })()`)) === true,
      10000,
    );
    check('Agent 的改动落成了撤销点（事务正常收尾）', pointLanded === true, JSON.stringify({ pointLanded }));

    const undoState = await ev(`(async () => {
      const btn = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '') === '撤销历史');
      const d = await chrome.storage.local.get('markai.undo');
      const pts = d['markai.undo']?.points;
      return {
        btnFound: !!btn,
        btnDisabled: btn ? btn.disabled : null,
        btnTitle: btn ? btn.getAttribute('title') : null,
        undoPoints: Array.isArray(pts) ? pts.length : (pts === undefined ? 'absent' : typeof pts),
      };
    })()`);

    await ev(`[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '') === '撤销历史')?.click()`);
    await sleep(400);
    const undoRow = await ev(`(() => {
      const rows = [...document.querySelectorAll('button')].filter((b) =>
        (b.getAttribute('title') || '').includes('撤销最新的一步'),
      );
      return {
        count: rows.length,
        first: rows[0]?.innerText?.slice(0, 40) ?? null,
        panelText: document.body.innerText.slice(0, 400),
      };
    })()`);
    check('撤销历史里出现了可撤销的一步（Agent 的改动留了痕）', undoRow.count >= 1, JSON.stringify(undoRow));

    await ev(`[...document.querySelectorAll('button')]
      .filter((b) => (b.getAttribute('title') || '').includes('撤销最新的一步'))[0]?.click()`);
    const reverted = await waitFor(
      async () => (await ev(`(async () => (await chrome.bookmarks.search(${JSON.stringify(TARGET_URL)})).length)()`)) === 0,
      10000,
    );
    check(
      '从对话里点撤销，AI 建的书签真的被撤掉了（主路径闭环）',
      reverted === true,
      JSON.stringify({ reverted }),
    );

    /*
     * 系统提示必须把"今天"告诉模型。
     * 工具回填的是原始毫秒时间戳，没有"现在"模型只能拿训练截止日当今天——
     * 「超过 2 年没访问的书签」这类判断会算错，而且错得很自信。
     */
    const todayIso = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD
    check(
      '发给模型的系统消息里带当前日期（时间判断的前提）',
      typeof mock.state.systemContent === 'string' && mock.state.systemContent.includes(todayIso),
      JSON.stringify({
        today: todayIso,
        hasTimeSection: mock.state.systemContent.includes('当前时间'),
        len: mock.state.systemContent.length,
      }),
    );
    /*
     * 能力边界：工具只读不产文件。若提示词里没有这句，
     * 用户说「导出书签」时模型很可能回一句"已为你导出"——他去磁盘上找，什么都没有。
     */
    check(
      '系统消息里写明"产不出文件、不要声称导出"，并把用户指到书签导出入口',
      typeof mock.state.systemContent === 'string' &&
        /产不出文件|不会生成任何文件/.test(mock.state.systemContent) &&
        mock.state.systemContent.includes('书签导出'),
      JSON.stringify({
        saysNoFile: /产不出文件|不会生成任何文件/.test(mock.state.systemContent),
        pointsToExport: mock.state.systemContent.includes('书签导出'),
      }),
    );

    // 收尾：删掉这条书签，避免影响后面的用例
    await ev(`(async () => {
      const hits = await chrome.bookmarks.search(${JSON.stringify(TARGET_URL)});
      for (const h of hits) await chrome.bookmarks.remove(h.id).catch(() => {});
      const cfg = (await chrome.storage.local.get('markai.config'))['markai.config'] || {};
      await chrome.storage.local.set({ 'markai.config': { ...cfg, baseUrl: '', apiKey: '', model: '' } });
      return true;
    })()`);
    mock.server.close();
  }

  /* ══════════ 9.44 接口报错 + 重新生成拦截（真浏览器） ══════════ */
  console.log('\n[9.44] 接口报错与重新生成安全');
  {
    const state = { mode: 'error' };
    const TOOL_URL = 'https://retry-safety.example/created';
    const server = await new Promise((resolve) => {
      const srv = createServer((req, res) => {
        if (!req.url || !req.url.includes('/chat/completions')) {
          res.writeHead(404).end();
          return;
        }
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
          if (state.mode === 'error') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: '模拟上游 500：服务暂时不可用' } }));
            return;
          }
          if (state.mode === 'auth') {
            // 401 属于不可重试错误：应当立刻告诉用户，而不是进入重试退避
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
            return;
          }
          // mode === 'tool-then-empty'
          let isFollowUp = false;
          try {
            isFollowUp = (JSON.parse(body).messages || []).some((m) => m.role === 'tool');
          } catch {
            /* 当首轮 */
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
          if (!isFollowUp) {
            send({
              choices: [
                {
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_rs_1',
                        type: 'function',
                        function: {
                          name: 'create_bookmark',
                          arguments: JSON.stringify({ title: '再次生成靶子', url: TOOL_URL }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
            send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
          } else {
            // 关键：工具执行完，模型**一个字都不回**
            send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
          }
          res.write('data: [DONE]\n\n');
          res.end();
        });
      });
      srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
    });

    await ev(`(async () => {
      await chrome.storage.local.set({ 'markai.config': {
        providerId: 'deepseek', baseUrl: 'http://127.0.0.1:${server.port}/v1',
        apiKey: 'mock-key', model: 'mock-model', temperature: 0.4, customHeaders: '',
      } });
      return true;
    })()`);
    // 段落隔离：清掉上一条对话，避免段落之间互相影响
    await ev(`chrome.storage.local.remove('markai.ai')`);
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(900);
    await waitFor(async () => await ev(`!!document.querySelector('[data-testid="chat-input"]')`), 6000);

    const say = async (text) => {
      await ev(`(() => {
        const ta = document.querySelector('[data-testid="chat-input"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(text)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(120);
      await ev(`(() => {
        [...document.querySelectorAll('button')].find((x) => x.getAttribute('aria-label') === '发送')?.click();
        return true;
      })()`);
    };

    // ── A1. 上游 500（可重试错误）：头部状态必须显示重试，正文不能掺进度文字 ──
    await say('触发报错');
    const retrying = await waitFor(
      async () =>
        (await ev(`(() => {
          const el = document.querySelector('[data-testid="agent-activity"]');
          return !!el && el.dataset.phase === 'retrying' && el.textContent.includes('重试');
        })()`)) === true,
      15000,
    );
    const cleanBody = await ev(`!document.body.innerText.includes('正在自动重试')`);
    check(
      '上游 500 时头部显示重试状态，正文不掺重试文字',
      retrying === true && cleanBody === true,
      JSON.stringify({ retrying, cleanBody }),
    );

    // 重试是设计好的行为，这里不再等它耗尽；直接换一个**不可重试**的错误验证最终提示
    state.mode = 'auth';
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(900);
    await waitFor(async () => await ev(`!!document.querySelector('[data-testid="chat-input"]')`), 6000);
    await say('触发鉴权失败');
    const errShown = await waitFor(
      async () => await ev(`document.body.innerText.includes('⚠')`),
      15000,
    );
    // 不用正则：这段写在模板字符串里，反斜杠转义会被吞掉（本项目已踩过三次）
    const errText = await ev(`(() => {
      const line = document.body.innerText
        .split(String.fromCharCode(10))
        .find((l) => l.includes('⚠'));
      return line ? line.trim().slice(0, 120) : null;
    })()`);
    check('不可重试的错误（401）给出可见错误，而不是一直重试', errShown === true && !!errText, JSON.stringify({ errShown, errText }));

    /*
     * 请求失败时「重新生成」是用户唯一能做的事，而操作条平时 hover 才出现
     * （opacity-0 group-hover:opacity-100）——键盘用户没有 hover、触屏也没有，
     * 于是失败时那个按钮看不见也点不到。这里断言它是常亮的。
     */
    // 有 transition-opacity：等它过渡完，否则读到的是中间帧（实测 0.03）
    const readBar = () => ev(`(() => {
      const msgs = [...document.querySelectorAll('[data-testid="assistant-message"]')];
      const last = msgs[msgs.length - 1];
      if (!last) return null;
      const bar = last.querySelector('[data-testid="message-actions"]');
      if (!bar) return null;
      return {
        found: true,
        opacity: Number(getComputedStyle(bar).opacity),
        failed: last.getAttribute('data-failed'),
        count: msgs.length,
      };
    })()`);
    const barVisible = await waitFor(async () => {
      const r = await readBar();
      return !!r && r.failed === '1' && r.opacity >= 0.99;
    }, 5000);
    const failureBar = await readBar();
    check(
      '请求失败时消息操作条是常亮的（重试不依赖 hover）',
      barVisible === true && failureBar?.failed === '1' && Number(failureBar.opacity) >= 0.99,
      JSON.stringify(failureBar),
    );

    const notStuck = await waitFor(
      async () =>
        await ev(`(() => {
          const ta = document.querySelector('[data-testid="chat-input"]');
          return ta && ta.getAttribute('placeholder') !== 'Agent 正在回复…';
        })()`),
      8000,
    );
    check('报错后不会一直卡在「正在回复」', notStuck === true, JSON.stringify({ notStuck }));

    // ── B. 工具执行了但模型不回话：不能给「重新生成」 ──
    state.mode = 'tool-then-empty';
    await say('建一个书签');
    const made = await waitFor(
      async () =>
        await ev(`(async () => (await chrome.bookmarks.search(${JSON.stringify(TOOL_URL)})).length === 1)()`),
      20000,
    );
    check('这一轮确实执行了写操作（书签已创建）', made === true, JSON.stringify({ made }));

    await sleep(1500);
    const safety = await ev(`(() => {
      const t = document.body.innerText;
      const retryBtn = [...document.querySelectorAll('button')].find(
        (b) => (b.getAttribute('aria-label') || '') === '重新生成回复',
      );
      // 只看最后一条 assistant：用「本轮是否有改动」文案判断
      return {
        hasRetryButton: !!retryBtn,
        saysMutated: t.includes('已经执行了') && t.includes('撤销'),
        saysPlainEmpty: t.includes('Agent 未返回内容'),
      };
    })()`);
    check(
      '已执行写操作但模型没回话时，不提供「重新生成」（否则会重复执行）',
      safety.hasRetryButton === false,
      JSON.stringify(safety),
    );
    check(
      '给出的文案说明"已执行改动 + 可撤销"，而不是笼统的"未返回内容"',
      safety.saysMutated === true && safety.saysPlainEmpty === false,
      JSON.stringify(safety),
    );

    await ev(`(async () => {
      const hits = await chrome.bookmarks.search(${JSON.stringify(TOOL_URL)});
      for (const h of hits) await chrome.bookmarks.remove(h.id).catch(() => {});
      const cfg = (await chrome.storage.local.get('markai.config'))['markai.config'] || {};
      await chrome.storage.local.set({ 'markai.config': { ...cfg, baseUrl: '', apiKey: '', model: '' } });
      return true;
    })()`);
    server.srv.close();
  }

  /* ══════════ 9.46 删除确认流（唯一不可逆的操作） ══════════ */
  console.log('\n[9.46] 删除确认：AI 只能提议，用户点了才真删');
  {
    /*
     * 删除是整个产品里**唯一不可逆**的动作，也是安全设计的核心：
     * AI 只能提交提议 → 用户显式点击 → background 才 removeTree。
     *
     * 这条链路以前只有单测。这里用假 AI 服务让模型真的发出 propose_deletions，
     * 在浏览器里验证「没点之前绝不能删」和「点了之后真的删掉」。
     */
    const VICTIM_URL = 'https://delete-victim.example/page';
    let victimId = null;
    await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      const n = await chrome.bookmarks.create({ parentId: bar.id, title: 'E2E 待删书签', url: ${JSON.stringify(VICTIM_URL)} });
      window.__victimId = n.id;
      return true;
    })()`);
    victimId = await ev(`window.__victimId`);

    const mock = await new Promise((resolve) => {
      const srv = createServer((req, res) => {
        if (!req.url || !req.url.includes('/chat/completions')) {
          res.writeHead(404).end();
          return;
        }
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
          let isFollowUp = false;
          try {
            isFollowUp = (JSON.parse(body).messages || []).some((m) => m.role === 'tool');
          } catch {
            /* 当首轮 */
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
          if (!isFollowUp) {
            send({
              choices: [
                {
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_del_1',
                        type: 'function',
                        function: {
                          name: 'propose_deletions',
                          arguments: JSON.stringify({
                            items: [{ bookmarkId: victimId, reason: 'E2E 测试：这条是测试数据' }],
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
            send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
          } else {
            for (const c of ['已经', '列成待删清单了。']) send({ choices: [{ delta: { content: c } }] });
            send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
          }
          res.write('data: [DONE]\n\n');
          res.end();
        });
      });
      srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
    });

    await ev(`(async () => {
      const cfg = (await chrome.storage.local.get('markai.config'))['markai.config'] || {};
      await chrome.storage.local.set({ 'markai.config': {
        ...cfg, providerId: 'deepseek', baseUrl: 'http://127.0.0.1:${mock.port}/v1',
        apiKey: 'mock-key', model: 'mock-model', temperature: 0.4, customHeaders: '',
        deleteMode: 'confirm',
      } });
      return true;
    })()`);
    // 段落隔离：清掉上一条对话，避免段落之间互相影响
    await ev(`chrome.storage.local.remove('markai.ai')`);
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(900);
    await waitFor(async () => await ev(`!!document.querySelector('[data-testid="chat-input"]')`), 6000);

    await ev(`(() => {
      const ta = document.querySelector('[data-testid="chat-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '这条不要了，删掉');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(120);
    await ev(`(() => {
      [...document.querySelectorAll('button')].find((x) => x.getAttribute('aria-label') === '发送')?.click();
      return true;
    })()`);

    const proposed = await waitFor(
      async () => await ev(`document.body.innerText.includes('E2E 待删书签')`),
      20000,
    );
    check('模型提出删除建议后，界面上出现待删条目', proposed === true, JSON.stringify({ proposed }));

    /*
     * 先静置一下再断言"没被删"。
     * 否则测的是"删得够不够快"——错误的实现在时序上可能还没落地就被放过了。
     */
    await sleep(1000);
    const stillThere = await ev(`(async () => {
      const all = await chrome.bookmarks.search(${JSON.stringify(VICTIM_URL)});
      const byId = await chrome.bookmarks.get(${JSON.stringify(victimId)}).catch(() => []);
      return { byId: byId.length, byUrl: all.length, victimId: ${JSON.stringify(victimId)} };
    })()`);
    check(
      '**没点确认之前，书签一条都不能删**（提议不等于执行）',
      stillThere.byId === 1 && stillThere.byUrl === 1,
      JSON.stringify(stillThere),
    );

    // 用户显式点击「删除 <标题>」
    const clicked = await ev(`(() => {
      const b = [...document.querySelectorAll('button')].find(
        (x) => (x.getAttribute('aria-label') || '') === '删除 E2E 待删书签',
      );
      if (!b) return false;
      b.click();
      return true;
    })()`);
    check('待删条目上有可点的删除按钮', clicked === true, JSON.stringify({ clicked }));

    const gone = await waitFor(
      async () =>
        await ev(`(async () => (await chrome.bookmarks.get(${JSON.stringify(victimId)}).catch(() => [])).length === 0)()`),
      10000,
    );
    check('用户点了之后，书签真的被删掉', gone === true, JSON.stringify({ gone }));

    /*
     * **删除的安全网**：删除是整个产品里唯一不可逆的动作，而"不可逆"是靠撤销兜底的。
     * 如果删完之后撤不回来，那前面整套"AI 只能提议、用户点了才删"的设计就白做了——
     * 用户点错一次就永久失去那条书签。
     *
     * 时序注意：书签删掉之后后台还在收尾事务，撤销点要等一等才落盘
     * （0.2.86 踩过同一个坑：查得太早会误判成"没有撤销点"）。
     */
    const delPoint = await waitFor(
      async () =>
        (await ev(`(async () => {
          const d = await chrome.storage.local.get('markai.undo');
          const pts = d['markai.undo']?.points;
          return Array.isArray(pts) && pts.length >= 1;
        })()`)) === true,
      10000,
    );
    check('删除也落成了撤销点（不可逆动作有安全网）', delPoint === true, JSON.stringify({ delPoint }));

    await ev(`[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '') === '撤销历史')?.click()`);
    await sleep(400);
    await ev(`[...document.querySelectorAll('button')]
      .filter((b) => (b.getAttribute('title') || '').includes('撤销最新的一步'))[0]?.click()`);
    /*
     * 判据不能按**旧 id** 查：撤销是用删除时抓的子树快照**重建**，
     * Chrome 会给新节点发新 id。按旧 id 查会永远查不到，把"撤回来了"误判成"没撤回来"。
     * 按 URL 查才是用户视角："我那条书签回来了没有"。
     */
    const back = await waitFor(
      async () =>
        (await ev(`(async () => (await chrome.bookmarks.search(${JSON.stringify(VICTIM_URL)})).length)()`)) === 1,
      10000,
    );
    const backInfo = await ev(`(async () => {
      const hits = await chrome.bookmarks.search(${JSON.stringify(VICTIM_URL)});
      return { count: hits.length, title: hits[0]?.title ?? null, newId: hits[0]?.id ?? null, oldId: ${JSON.stringify(victimId)} };
    })()`);
    check(
      '删掉的书签能通过撤销找回来（安全网真的兜得住）',
      back === true,
      JSON.stringify({ back, backInfo }),
    );

    await ev(`(async () => {
      const cfg = (await chrome.storage.local.get('markai.config'))['markai.config'] || {};
      await chrome.storage.local.set({ 'markai.config': { ...cfg, baseUrl: '', apiKey: '', model: '' } });
      return true;
    })()`);
    mock.srv.close();
  }

  /* ══════════ 9.437 弹窗整理卡片：读不到别说「今天 0 条」 ══════════ */
  console.log('\n[9.437] 弹窗整理卡片失败态');
  {
    const { targetId: t } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/popup.html`,
    });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    // 只打坏整理记录那一次读取，其他读写保持正常
    const { identifier } = await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `(() => {
          const orig = chrome.storage.local.get.bind(chrome.storage.local);
          chrome.storage.local.get = (...a) => {
            const k = a[0];
            const isLog = (typeof k === 'string' && k === 'markai.organize.log')
              || (Array.isArray(k) && k.includes('markai.organize.log'));
            if (isLog) return Promise.reject(new Error('模拟：整理记录读取失败'));
            return orig(...a);
          };
        })();`,
      },
      sid,
    );
    await cdp.send('Page.reload', {}, sid);
    await sleep(1300);
    const ev2 = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };
    await waitFor(async () => await ev2(`!!document.querySelector('[data-testid="popup-organize-badge"]')`), 6000);
    const card = await ev2(`(() => ({
      badge: document.querySelector('[data-testid="popup-organize-badge"]')?.textContent?.trim(),
      body: document.querySelector('[data-testid="popup-organize-body"]')?.textContent?.trim(),
    }))()`);
    check(
      '读不到整理记录时徽标说「读取失败」，不是「今天 0 条」',
      card.badge === '读取失败',
      JSON.stringify(card),
    );
    check(
      '正文说明这只代表没读到，不是"还没收藏过"',
      typeof card.body === 'string' && card.body.includes('不代表') && !card.body.includes('收藏新页面后'),
      JSON.stringify(card),
    );

    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid).catch(() => {});
    await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
  }

  /* ══════════ 9.435 弹窗读取失败时不能假装"没有待办" ══════════ */
  console.log('\n[9.435] 弹窗读取失败态');
  {
    /*
     * 缺陷：`pendingCount` 初值 0，读取完成前界面就写着「当前没有待确认的删除提议。」
     * 读失败时更是永远停在"没有提议"——用户以为干净，其实什么都没读到。
     */
    const { targetId: t } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/popup.html`,
    });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });

    /*
     * 必须在注入前 `Page.enable`：否则 `Page.addScriptToEvaluateOnNewDocument`
     * 会被静默忽略（不报错、也不生效），注入等于没做——第一次跑就是这样，
     * 卡片照旧显示"当前没有待确认的删除提议"。
     */
    await cdp.send('Page.enable', {}, sid);
    // 在页面脚本执行前就把 storage.local.get 打坏
    const { identifier } = await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `(() => {
          const orig = chrome.storage.local.get.bind(chrome.storage.local);
          chrome.storage.local.get = (...a) => {
            // 只破坏"读整包配置"的那次调用，其他读写保持正常
            const k = a[0];
            const isBulk = Array.isArray(k) || (typeof k === 'string' && k === 'markai.config');
            if (isBulk) return Promise.reject(new Error('模拟：存储读取失败'));
            return orig(...a);
          };
        })();`,
      },
      sid,
    );
    await cdp.send('Page.reload', {}, sid);
    await sleep(1200);

    const popEv = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) return null;
      return r.result?.value;
    };
    await waitFor(async () => await popEv(`!!document.querySelector('[data-testid="popup-pending-text"]')`), 6000);
    const text = await popEv(`document.querySelector('[data-testid="popup-pending-text"]').textContent.trim()`);

    check(
      '读不到待办时说「读取失败」，而不是「当前没有待确认的删除提议」',
      typeof text === 'string' && text.includes('读取失败') && !text.includes('没有待确认'),
      JSON.stringify({ text }),
    );

    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid).catch(() => {});
    await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
  }

  /* ══════════ 9.43 弹出窗（此前零覆盖） ══════════ */
  console.log('\n[9.43] 弹出窗');
  {
    /*
     * popup 是用户点得最多的入口，但 e2e 里**一次都没打开过**。
     * 它有独立入口、独立 ErrorBoundary、独立的数据读取路径
     * （待办数 / 整理摘要 / 版本号），全都没被验证过。
     *
     * 这里覆盖三件最容易被改坏的事：
     *  1. 能正常渲染（不是白屏、没掉进错误边界）；
     *  2. 版本号与 manifests 一致（曾经手写过版本号，容易漂）；
     *  3. 整理摘要读的是真实 storage 数据，不是写死的 0。
     */
    // 种一条"今天"的整理记录，用来验证摘要不是写死的
    await ev(`(async () => {
      const now = Date.now();
      await chrome.storage.local.set({ 'markai.organize.log': [
        { id: 'p1', at: now, title: '弹出窗测试站点', domain: 'popup-test.example', action: 'moved', target: '开发', detail: '已归入「开发」', via: 'local' },
        { id: 'p2', at: now - 1000, title: '第二个', domain: 'popup2.example', action: 'moved', target: '开发', detail: '已归入「开发」', via: 'local' },
      ] });
      return true;
    })()`);

    const { targetId: popTarget } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/popup.html`,
    });
    const { sessionId: popSession } = await cdp.send('Target.attachToTarget', { targetId: popTarget, flatten: true });
    const popEv = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, popSession);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'popup eval 失败');
      return r.result?.value;
    };

    const mounted = await waitFor(async () => await popEv(`!!document.querySelector('[data-testid="popup-version"]')`), 6000);
    check('弹出窗能正常渲染（不是白屏 / 没掉进错误边界）', mounted === true, JSON.stringify({ mounted }));

    const info = await popEv(`(async () => {
      const manifest = chrome.runtime.getManifest();
      const ver = document.querySelector('[data-testid="popup-version"]');
      const org = document.querySelector('[data-testid="popup-organize"]');
      return {
        manifestVersion: manifest.version,
        shownVersion: (ver?.textContent || '').trim(),
        hasPendingCard: !!document.querySelector('[data-testid="popup-pending"]'),
        // 同上：模板字面量里必须写 \\s，否则反斜杠被丢、变成 /s+/g 把字母 s 换成空格
        organizeText: (org?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
      };
    })()`);
    /*
     * 弹窗真实宽度只有三百多像素。在宽标签页里打开 popup.html 测溢出是测不到的
     * （视口比内容宽，永远不会溢出）——必须把视口压到真实尺寸。
     * 侧边栏那次就是这样漏掉的：320px 的抽屉平移出去，宽视口下一样看不出来。
     */
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 380,
      height: 600,
      deviceScaleFactor: 1,
      mobile: false,
    }, popSession);
    await sleep(400);
    const popOverflow = await popEv(`(() => {
      const vw = document.documentElement.clientWidth;
      const bad = [];
      for (const el of document.querySelectorAll('*')) {
        const r = el.getBoundingClientRect();
        if (r.right > vw + 1) {
          bad.push({ cls: (el.className || '').toString().slice(0, 80), w: Math.round(r.width), right: Math.round(r.right) });
        }
      }
      return { vw, scrollOver: document.documentElement.scrollWidth - vw, count: bad.length, first: bad.slice(0, 3) };
    })()`);
    check('弹窗在 380px 真实宽度下没有横向溢出', popOverflow.scrollOver <= 1, JSON.stringify(popOverflow));
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, popSession);
    await sleep(200);

    check(
      '版本号与 manifest 一致',
      info.shownVersion === `v${info.manifestVersion}`,
      JSON.stringify(info),
    );
    check('待办卡片与整理卡片都在', info.hasPendingCard === true && info.organizeText.length > 0, JSON.stringify(info));
    check(
      '整理摘要读的是真实数据（种了 2 条今天记录 → 显示 2）',
      info.organizeText.includes('2'),
      JSON.stringify(info),
    );

    await cdp.send('Target.closeTarget', { targetId: popTarget });
    await ev(`chrome.storage.local.remove('markai.organize.log')`);
  }

  /* ══════════ 9.47 底部 toast 不能压住常驻条 ══════════ */
  console.log('\n[9.47] toast 与底部常驻条不重叠');
  {
    /*
     * 回归：toast 是 `fixed bottom-4` 居中浮层，而新手引导条常驻在布局最底部。
     * 实测（430px 侧边栏）：引导条 top=717 h=40，toast 底边 741 —— 重叠 24px，
     * 正好盖住「整理记录在这里 1/3」那行字。
     *
     * 修法是让引导条把自身高度写进 CSS 变量 --markai-bottom-bar，toast 据此抬高。
     * 这里断言：变量确实被设了，且 toast 的底边在常驻条之上。
     */
    await ev(`(async () => {
      await chrome.storage.local.remove('markai.hinted.workspaceTour');
      return true;
    })()`);
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(900);
    await waitFor(async () => await ev(`!!document.querySelector('[role="note"][aria-label="新手提示"]')`), 5000);

    const geo = await ev(`(() => {
      const bar = document.querySelector('[role="note"][aria-label="新手提示"]');
      if (!bar) return { ok: false, reason: 'no-bar' };
      const toast = [...document.querySelectorAll('div')].find((d) => {
        const cs = getComputedStyle(d);
        return cs.position === 'fixed' && cs.zIndex === '100';
      });
      if (!toast) return { ok: false, reason: 'no-toast-container' };
      const br = bar.getBoundingClientRect();
      const cs = getComputedStyle(toast);
      const offset = parseFloat(cs.bottom) || 0;
      const toastBottomEdge = window.innerHeight - offset;
      return {
        ok: toastBottomEdge <= br.top + 0.5,
        barTop: Math.round(br.top),
        barHeight: Math.round(br.height),
        cssVar: getComputedStyle(document.documentElement).getPropertyValue('--markai-bottom-bar').trim(),
        toastBottomOffset: offset,
        toastBottomEdge: Math.round(toastBottomEdge),
      };
    })()`);
    check(
      'toast 底边在底部常驻条之上（不再压住引导文字）',
      geo.ok === true && geo.cssVar !== '' && geo.toastBottomOffset >= geo.barHeight,
      JSON.stringify(geo),
    );
  }

  /* ══════════ 9.49 整理 → 撤销（最关键的安全路径） ══════════ */
  console.log('\n[9.49] 整理后一步撤销');
  {
    /*
     * 这是用户被坑过的那条路：自动整理把书签搬走，撤销必须能一步还原。
     * 之前 e2e 里**完全没有**撤销的覆盖（只有单测）。
     *
     * 不需要 AI：本地规则（文件夹名 == 站点品牌 = 100 分）就能触发整理，
     * 走的仍是真实的 beginUndoTransaction → jMove → endUndoTransaction 链路。
     */
    const seed = await ev(`(async () => {
      // 清掉 AI 配置：强制走本地规则分支，不发任何网络请求
      const cfg = (await chrome.storage.local.get('markai.config'))['markai.config'] || {};
      await chrome.storage.local.set({ 'markai.config': {
        ...cfg, providerId: 'deepseek', baseUrl: '', apiKey: '', model: '',
        autoOrganizeNew: true, autoOrganizeAi: false,
      } });
      await new Promise((r) => setTimeout(r, 200));

      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      const folder = await chrome.bookmarks.create({ parentId: bar.id, title: 'GitHub' });
      // 等 UI 看到这个文件夹（自动整理要读整棵树来找候选分类）
      await new Promise((r) => setTimeout(r, 900));
      const bm = await chrome.bookmarks.create({
        parentId: bar.id, title: 'E2E 撤销靶', url: 'https://github.com/e2e/undo-target',
      });
      return { folderId: folder.id, bookmarkId: bm.id, barId: bar.id };
    })()`);

    // 等自动整理把它搬进 GitHub
    const moved = await waitFor(async () => {
      const parent = await ev(`(async () => {
        const n = (await chrome.bookmarks.get(${JSON.stringify(seed.bookmarkId)}))[0];
        return n?.parentId || null;
      })()`);
      return parent === seed.folderId;
    }, 15000);
    check('本地规则把书签整理进了同名文件夹（无需 AI）', moved === true, JSON.stringify({ moved }));

    // 打开整理记录，点这条的撤销
    await openMenuItem('整理记录');
    await requireOpen('organize-log');
    const undone = await ev(`(async () => {
      const dlg = document.querySelector('[data-testid="organize-log"]');
      if (!dlg) return { ok: false, reason: 'no-dialog' };
      // 找到含"E2E 撤销靶"的那一行里的撤销按钮
      // 行是 role="listitem" 的 div（不是 li），按这个找
      const row = [...dlg.querySelectorAll('[role="listitem"]')]
        .find((el) => (el.textContent || '').includes('E2E 撤销靶'));
      if (!row) return { ok: false, reason: 'no-row', text: dlg.innerText.slice(0, 120) };
      // 撤销是纯图标按钮：靠 aria-label / title 找，不能按文字找
      const btn = [...row.querySelectorAll('button')].find((b) =>
        ((b.getAttribute('aria-label') || '') + (b.getAttribute('title') || '')).includes('撤销'),
      );
      if (!btn) return { ok: false, reason: 'no-undo-button', row: row.textContent.slice(0, 80) };
      btn.click();
      await new Promise((r) => setTimeout(r, 1500));
      return { ok: true };
    })()`);
    check('整理记录里那条有可点的「撤销」', undone.ok === true, JSON.stringify(undone));

    const restored = await waitFor(async () => {
      const parent = await ev(`(async () => {
        const n = (await chrome.bookmarks.get(${JSON.stringify(seed.bookmarkId)}))[0];
        return n?.parentId || null;
      })()`);
      return parent === seed.barId;
    }, 8000);
    check('点撤销后书签真的回到原处', restored === true, JSON.stringify({ restored, seed }));

    // 关掉对话框并清理
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);
    await ev(`(async () => {
      await chrome.bookmarks.remove(${JSON.stringify(seed.bookmarkId)}).catch(() => {});
      await chrome.bookmarks.removeTree(${JSON.stringify(seed.folderId)}).catch(() => {});
      const cfg2 = (await chrome.storage.local.get('markai.config'))['markai.config'] || {};
      await chrome.storage.local.set({ 'markai.config': { ...cfg2, autoOrganizeNew: true, autoOrganizeAi: true } });
      return true;
    })()`);
  }

  /* ══════════ 9.48 加载失败时中栏要说话 ══════════ */
  console.log('\n[9.48] 加载失败的空态');
  {
    /*
     * 回归：早先只有书签树里显示「加载失败 + 重试」，而侧边栏的树默认收起，
     * 于是加载失败时用户看到的是一个**空列表**——不知道出错，也没有重试入口，
     * 表现就是"书签全没了"。
     *
     * 这里直接把 getTree 打成抛错，确认中栏给出错误 + 重试，并且重试真的能恢复。
     */
    await ev(`(() => {
      window.__origGetTree = chrome.bookmarks.getTree;
      chrome.bookmarks.getTree = async () => { throw new Error('模拟：书签服务不可用'); };
      return true;
    })()`);

    /*
     * 触发一次刷新。页面里现成的入口是窗口 focus / visibilitychange
     * （page/main.tsx 的 onActivate 会调 loadTree）。
     * 早先我在这里写了个不存在的"刷新书签"按钮 + 一段没用的动态 import，
     * 结果根本没触发加载，测试自然看不到错误态——触发方式必须走真实路径。
     */
    await ev(`window.dispatchEvent(new Event('focus'))`);
    await waitFor(async () => await ev(`document.body.innerText.includes('书签加载失败')`), 4000);

    const failed = await ev(`(() => {
      const t = document.body.innerText;
      return {
        saysFailed: t.includes('书签加载失败'),
        hasDetail: t.includes('书签服务不可用'),
        hasRetry: !!document.querySelector('[data-testid="list-retry"]'),
      };
    })()`);
    check(
      'getTree 失败时中栏显示「加载失败」+ 原因 + 重试按钮',
      failed.saysFailed && failed.hasDetail && failed.hasRetry,
      JSON.stringify(failed),
    );

    // 恢复 API 后点重试，必须真的恢复
    await ev(`(() => { chrome.bookmarks.getTree = window.__origGetTree; return true; })()`);
    await ev(`document.querySelector('[data-testid="list-retry"]')?.click()`);
    const recovered = await waitFor(
      async () => await ev(`!document.body.innerText.includes('书签加载失败')`),
      5000,
    );
    check('点重试后恢复正常（错误提示消失）', recovered === true, JSON.stringify({ recovered }));
  }

  /* ══════════ 9.3511 搜索上限：Ctrl+A 不能说「全选了」 ══════════
   *
   * 放在套件后段：它会种 105 条书签、改搜索框与多选状态，
   * 放在中间会把后面依赖「当前高亮行」的用例带偏（实测踩过）。
   */
  /* 自带一个按键替身：本用例已从原 section 移出，不能再用那里的局部 press */
  const pressKey = async (key, opts = {}) => {
    await ev(`(() => {
      const el = document.querySelector('[data-testid="list"]') || document.body;
      el.dispatchEvent(new KeyboardEvent('keydown', {
        key: ${JSON.stringify(key)},
        bubbles: true,
        cancelable: true,
        ...${JSON.stringify(opts)},
      }));
      return true;
    })()`);
    await sleep(250);
  };

  /*
   * 浏览模式下不该弹"结果有上限"的提示（那是在制造噪音）。
   * 上面这一按就是在浏览模式下做的，此时 toast 数应为 0。
   */
  const browseToasts = await ev(`
    (() => {
      const t = [...document.querySelectorAll('[data-sonner-toast], [role="status"]')].map(e => e.textContent || '');
      return t.filter(x => x.includes('可能还有更多匹配项')).length;
    })()
  `);
  check('浏览模式 Ctrl+A 不弹"结果有上限"提示（不制造噪音）', browseToasts === 0, JSON.stringify({ browseToasts }));

  /*
   * 搜索模式下必须弹——且要说清"可能还有更多匹配项未被选中"。
   * 这条正是本次修的行为：不说明的话，用户搜出 250 条、按 Ctrl+A
   * 看到"已选 100 项"，会以为自己把全部匹配都选了。
   */
  /*
   * 先造 105 条都含同一个关键词的书签：搜索结果显示上限是 100，
   * 不到 100 条就触发不了"可能还有更多匹配项"那条提示（不能为凑测试改产品阈值）。
   */
  await ev(`(async () => {
    const bar = (await chrome.bookmarks.getTree())[0].children.find(c => c.title === '书签栏');
    const existing = await chrome.bookmarks.search('bulkcap');
    if (existing.length < 105) {
      for (let i = existing.length; i < 105; i++) {
        await chrome.bookmarks.create({ parentId: bar.id, title: 'bulkcap-' + i, url: 'https://bulkcap.example/' + i });
      }
    }
    return true;
  })()`);
  await sleep(600);
  /*
   * 必须走 value setter：直接 `el.value = ...` 再派原生 input 事件，
   * React 的受控组件不认（实测 search-count 一直是空的）。
   */
  await ev(`(() => {
    const input = document.querySelector('[data-testid="search"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'bulkcap');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await waitFor(() => ev(`(document.querySelectorAll('[data-testid="row"]').length) >= 100`), 8000);
  await sleep(400);
  const capped = await ev(`(() => {
    const c = document.querySelector('[data-testid="search-count"]');
    return c ? c.textContent : '';
  })()`);
  check('前置：搜索结果确实触达 100 条上限', /100\+/.test(capped || ''), JSON.stringify({ capped }));
  await pressKey('a', { ctrlKey: true });
  await sleep(400);
  const searchToast = await ev(`
    (() => {
      const t = [...document.querySelectorAll('[data-sonner-toast], [role="status"]')].map(e => e.textContent || '');
      return t.filter(x => x.includes('可能还有更多匹配项')).length;
    })()
  `);
  check(
    '搜索模式 Ctrl+A 提示"可能还有更多匹配项未被选中"',
    searchToast >= 1,
    JSON.stringify({ searchToast }),
  );

  /*
   * 收尾：清掉搜索与多选。否则留着的 bulkcap 搜索/100 项选中会改变
   * 后续用例的"当前高亮行"，把 Shift+Enter、F2 那些用例带偏（实测踩过）。
   */
  await ev(`(() => {
    const input = document.querySelector('[data-testid="search"]');
    if (input) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return true;
  })()`);
  await sleep(500);
  await ev(`(() => {
    const list = document.querySelector('[data-testid="list"]') || document.body;
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(300);

  /* ══════════ 9.5-pre 侧边栏自身：主界面此前零覆盖 ══════════
   *
   * 侧边栏是点扩展图标打开的那个界面，也是本扩展的主界面。e2e 此前覆盖了
   * page / popup / options，**唯独没有 sidepanel**——它要是白屏、崩在挂载、
   * 或者三栏少一栏，整套 152 项一项都抓不到，而用户点开图标就是一片空白。
   */
  console.log('\n[9.5-pre] 侧边栏挂载与三栏');
  {
    const { targetId: st } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${EXT_ID}/sidepanel.html`,
    });
    const { sessionId: ssid } = await cdp.send('Target.attachToTarget', { targetId: st, flatten: true });
    await cdp.send('Page.enable', {}, ssid);
    await cdp.send('Runtime.enable', {}, ssid);

    const spEval = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, ssid);
      return r.result?.value;
    };
    // 挂载 + 数据加载需要一点时间（loadTree / load / load 三个 store）
    await waitFor(() => spEval(`!!document.querySelector('[data-testid="tree"], [data-testid="list"], [data-testid="chat"]')`), 10000);
    await sleep(600);

    /*
     * compact 模式的布局是**树 + 列表双栏，Agent 面板为右侧抽屉**（见 workspace.tsx 头部注释），
     * 且树默认收起（"compact 才需要默认收起、用时展开"）。所以这里不能按 full 模式的
     * "三栏常驻"来断言——那会把设计当成缺陷。
     */
    const sp = await spEval(`(() => {
      const has = (sel) => !!document.querySelector(sel);
      return {
        root: !!document.getElementById('root')?.firstElementChild,
        treeNodes: document.querySelectorAll('[data-testid="tree-node"]').length,
        list: has('[data-testid="list"]'),
        chatToggle: has('[aria-label*="Agent"], [aria-label*="对话"], [title*="Agent"]'),
        rows: document.querySelectorAll('[data-testid="row"]').length,
        topbar: has('[data-testid="topbar"]'),
        errorText: (document.body.innerText.match(/ErrorBoundary|应用出错|出了点问题/g) || []).length,
      };
    })()`);
    check('侧边栏真的挂载了（不是白屏）', sp.root === true, JSON.stringify(sp));
    check('侧边栏有顶栏与书签列表（compact 双栏成立）', sp.topbar && sp.list, JSON.stringify(sp));
    check('侧边栏没有错误边界被触发', sp.errorText === 0, JSON.stringify(sp));
    check('侧边栏列出了书签（store 已加载）', sp.rows > 0, JSON.stringify(sp));

    // 侧边栏是紧凑布局：不能出现横向滚动条（Arc 风格窄工作区）
    const spOverflow = await spEval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    // 找出到底是谁溢出：宽 tab 里打开 sidepanel.html 不等于真实侧边栏宽度，
    // 但"某个元素横向超出视口"本身要能定位到具体节点，否则只能看到一个大数。
    const spWho = await spEval(`(() => {
      const vw = document.documentElement.clientWidth;
      const bad = [];
      for (const el of document.querySelectorAll('*')) {
        const r = el.getBoundingClientRect();
        if (r.width > vw + 1 || r.right > vw + 1) {
          bad.push({ tag: el.tagName.toLowerCase, cls: (el.className || '').toString().slice(0, 90), w: Math.round(r.width), right: Math.round(r.right) });
        }
      }
      return { vw, count: bad.length, first: bad.slice(0, 4) };
    })()`);
    check('侧边栏没有横向溢出（紧凑布局成立）', spOverflow <= 1, JSON.stringify({ spOverflow, spWho }));

    /*
     * 侧边栏的宽度**是用户自己拖的**（Chrome 侧边栏可拉到很窄）。
     * 宽标签页里打开 sidepanel.html 永远测不出溢出——必须把视口压到窄档位。
     * 弹窗那次就是这样漏掉的：320px 抽屉平移出去，宽视口下一样看不出来。
     */
    for (const w of [360, 300, 260]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: w,
        height: 640,
        deviceScaleFactor: 1,
        mobile: false,
      }, ssid);
      await sleep(350);
      const narrow = await spEval(`(() => {
        const vw = document.documentElement.clientWidth;
        const bad = [];
        for (const el of document.querySelectorAll('*')) {
          const r = el.getBoundingClientRect();
          // 只认真正超出视口的：收起态抽屉被 translate-x-full 移到右边是设计，
          // 容器已 overflow-hidden 剪掉，不贡献 scrollWidth
          if (r.right > vw + 1 && el.getClientRects().length > 0) {
            const p = el.parentElement;
            // 跳过被 overflow-hidden 祖先剪掉的（不可见、不产生滚动）
            let clipped = false;
            for (let a = el.parentElement; a; a = a.parentElement) {
              const st2 = getComputedStyle(a);
              if (st2.overflowX === 'hidden' || st2.overflowX === 'clip') { clipped = true; break; }
            }
            if (!clipped) bad.push({ cls: (el.className || '').toString().slice(0, 80), w: Math.round(r.width), right: Math.round(r.right) });
          }
        }
        return { vw, scrollOver: document.documentElement.scrollWidth - vw, count: bad.length, first: bad.slice(0, 3) };
      })()`);
      check(`侧边栏在 ${w}px 窄宽度下没有横向溢出`, narrow.scrollOver <= 1, JSON.stringify(narrow));
      /*
       * 溢出守卫还不够：`overflow-hidden` 的祖先会把超出的控件**剪掉**，
       * scrollWidth 不增加，但用户看到的是半个排序框（真实截图里 260px 就是这样）。
       * 这条直接量工具栏内每个可见控件是否落在侧栏内容区内。
       */
      const toolbarFit = await spEval(`(() => {
        const list = document.querySelector('[data-testid="list"]');
        if (!list) return { err: 'no-list' };
        const box = list.getBoundingClientRect();
        const sels = ['[data-testid="sort"]', '[aria-label="视图"]', '[data-testid="overview-toggle"]',
          '[aria-label="列表视图"]', '[data-testid="timeline-toggle"]', '[data-testid="more-trigger"]'];
        const bad = [];
        for (const sel of sels) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.right > box.right + 1 || r.left < box.left - 1) {
            bad.push({ sel, left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width) });
          }
        }
        return { box: { left: Math.round(box.left), right: Math.round(box.right) }, bad };
      })()`);
      check(
        `侧边栏 ${w}px 下工具栏控件都在内容区内（不被 overflow 剪掉）`,
        toolbarFit.err === undefined && toolbarFit.bad.length === 0,
        JSON.stringify(toolbarFit),
      );

      /*
       * 更要紧的是**抽屉打开时**：流式期间 compact 模式会自动打开 Agent 面板
       * （workspace.tsx: `if (streaming && mode === 'compact' && !chatOpen) setChatOpen(true)`）。
       * 面板宽度有 `maxWidth: min(100%, 560px)` 的钳制，但"钳住了"这件事必须实测——
       * 面板比侧栏还宽的话，窄侧栏下整个应用会被撑出横向滚动。
       */
      // 开关在「更多」菜单里（more-menu.tsx: 展开/收起 Agent 面板），要先开菜单再点
      const opened = await spEval(`(() => {
        const more = document.querySelector('[aria-label="更多"]');
        if (!more) return 'no-more-button';
        more.click();
        return 'more-opened';
      })()`);
      await sleep(300);
      const clicked = await spEval(`(() => {
        const items = [...document.querySelectorAll('button, [role="menuitem"]')];
        const t = items.find((b) => (b.textContent || '').includes('展开 Agent 面板'));
        if (!t) return 'no-item';
        t.click();
        return 'clicked';
      })()`);
      await sleep(500);
      const withDrawer = await spEval(`(() => {
        const vw = document.documentElement.clientWidth;
        const d = document.querySelector('[class*="absolute"][class*="right-0"][class*="z-20"]');
        const panel = document.querySelector('[data-testid="chat-panel"]');
        return {
          vw,
          scrollOver: document.documentElement.scrollWidth - vw,
          hasPanel: !!panel,
          drawerW: panel ? Math.round(panel.getBoundingClientRect().width) : null,
          drawerRight: panel ? Math.round(panel.getBoundingClientRect().right) : null,
          translated: d ? d.className.includes('translate-x-0') : null,
        };
      })()`);
      check(
        `侧边栏 ${w}px 下打开 Agent 抽屉也不横向溢出`,
        withDrawer.scrollOver <= 1,
        JSON.stringify({ opened, clicked, withDrawer }),
      );
      check(
        `侧边栏 ${w}px 下抽屉真的打开了（前置，否则下面的断言是空过）`,
        withDrawer.hasPanel === true && withDrawer.translated === true && (withDrawer.drawerW ?? 0) > 0,
        JSON.stringify({ withDrawer }),
      );
      check(
        `侧边栏 ${w}px 下抽屉宽度不超过侧栏本身`,
        (withDrawer.drawerW ?? 0) > 0 && withDrawer.drawerW <= w + 1,
        JSON.stringify({ withDrawer }),
      );
      // 收回去，下一轮窄宽度从干净状态开始
      await spEval(`(() => {
        const more = document.querySelector('[aria-label="更多"]');
        if (more) more.click();
        return true;
      })()`);
      await sleep(250);
      await spEval(`(() => {
        const items = [...document.querySelectorAll('button, [role="menuitem"]')];
        const t = items.find((b) => (b.textContent || '').includes('收起 Agent 面板'));
        if (t) t.click();
        return true;
      })()`);
      await sleep(400);
    }
      /*
       * 对话框在窄侧栏里也要完整可见。
       * 对话框是 `fixed inset-0 ... max-w-[calc(100vw-32px)]` + 各自固定宽度
       * （默认 420px、整理记录 520px）。理论上 max-width 会压过 width，
       * 但"理论上对"和"实测对"是两回事——侧栏这个窄视口此前从没测过对话框。
       */
      for (const w of [360, 300, 260]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: w, height: 640, deviceScaleFactor: 1, mobile: false,
        }, ssid);
        await sleep(300);
        // F2 打开重命名对话框（快捷键在窄宽度下同样要能用）
        const dlg = await spEval(`(() => {
          const list = document.querySelector('[data-testid="list"]') || document.body;
          list.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
          return true;
        })()`);
        await sleep(500);
        const dlgInfo = await spEval(`(() => {
          const d = document.querySelector('[role="dialog"]');
          if (!d) return { open: false };
          const r = d.getBoundingClientRect();
          const vw = document.documentElement.clientWidth;
          return {
            open: true,
            vw,
            w: Math.round(r.width),
            left: Math.round(r.left),
            right: Math.round(r.right),
            scrollOver: document.documentElement.scrollWidth - vw,
          };
        })()`);
        check(
          `侧边栏 ${w}px 下能打开对话框（快捷键没被窄布局破坏）`,
          dlgInfo.open === true,
          JSON.stringify({ dlg, dlgInfo }),
        );
        check(
          `侧边栏 ${w}px 下对话框完整可见（不超出视口）`,
          dlgInfo.open === true && dlgInfo.left >= -1 && dlgInfo.right <= w + 1 && dlgInfo.scrollOver <= 1,
          JSON.stringify(dlgInfo),
        );
        // Esc 关掉，进入下一档
        await spEval(`(() => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
          return true;
        })()`);
        await sleep(400);
      }
      /*
       * 更窄也不代表安全：宽度钳住了，**内容**可能被挤坏。
       * 整理记录对话框声明的是 w-[520px]，是内容最密的一个（撤销按钮、免打扰名单、
       * 时间线）。在 228px 实际宽度下，逐项检查有没有元素被挤出面板。
       */
      for (const w of [300, 260]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: w, height: 640, deviceScaleFactor: 1, mobile: false,
        }, ssid);
        await sleep(300);
        // 顶栏「更多」→ 整理记录
        await spEval(`(() => { const m = document.querySelector('[aria-label="更多"]'); if (m) m.click(); return true; })()`);
        await sleep(300);
        const openLog = await spEval(`(() => {
          const items = [...document.querySelectorAll('button, [role="menuitem"]')];
          const t = items.find((b) => (b.textContent || '').includes('整理记录'));
          if (!t) return 'no-item';
          t.click();
          return 'clicked';
        })()`);
        await sleep(700);
        const logInfo = await spEval(`(() => {
          const d = document.querySelector('[role="dialog"]');
          if (!d) return { open: false };
          const dr = d.getBoundingClientRect();
          const bad = [];
          for (const el of d.querySelectorAll('button, input, [role="button"]')) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            if (r.right > dr.right + 1 || r.left < dr.left - 1) {
              bad.push({ text: (el.textContent || el.getAttribute('aria-label') || '').slice(0, 24), left: Math.round(r.left), right: Math.round(r.right) });
            }
          }
          return {
            open: true,
            dialogW: Math.round(dr.width),
            panelLeft: Math.round(dr.left),
            panelRight: Math.round(dr.right),
            escapedCount: bad.length,
            escaped: bad.slice(0, 4),
            canScroll: d.scrollHeight > d.clientHeight,
          };
        })()`);
        check(
          `侧边栏 ${w}px 下整理记录对话框能打开`,
          logInfo.open === true,
          JSON.stringify({ openLog, logInfo }),
        );
        check(
          `侧边栏 ${w}px 下整理记录里的控件都没被挤出面板`,
          logInfo.open === true && logInfo.escapedCount === 0,
          JSON.stringify(logInfo),
        );
        await spEval(`(() => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
          return true;
        })()`);
        await sleep(400);
      }
      /*
       * 「更多」菜单是窄栏下最容易溢出的东西：一个下拉，十几项，
       * 其中还有「收藏后自动整理已开启」这种长文案。它一旦超出视口，
       * 右边几项就点不到——而它是待删清单/整理记录/健康检查的唯一入口。
       */
      for (const w of [360, 300, 260]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: w, height: 640, deviceScaleFactor: 1, mobile: false,
        }, ssid);
        await sleep(300);
        const menu = await spEval(`(() => {
          const m = document.querySelector('[aria-label="更多"]');
          if (!m) return { open: false };
          m.click();
          return { open: true };
        })()`);
        // 等菜单项真的出现，不要用固定 sleep：窄档位下渲染更慢，
        // 450ms 曾抓到 0 项（360px 和 260px 却正常）——那是时序抖动，不是布局问题。
        await waitFor(
          () => spEval(`[...document.querySelectorAll('button, [role="menuitem"]')].filter((b) => /整理记录/.test(b.textContent || '')).length > 0`),
          4000,
        );
        await sleep(150);
        const menuInfo = await spEval(`(() => {
          const vw = document.documentElement.clientWidth;
          const items = [...document.querySelectorAll('[role="menu"] *, [role="menuitem"], button')]
            .filter((e) => /收藏当前页面|待删除清单|整理记录|自动整理|Agent 面板|健康检查|快捷键|浅色|深色|跟随系统|设置/.test(e.textContent || ''));
          const bad = [];
          for (const el of items) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            if (r.right > vw + 1 || r.left < -1) {
              bad.push({ text: (el.textContent || '').trim().slice(0, 20), left: Math.round(r.left), right: Math.round(r.right) });
            }
          }
          return { vw, itemCount: items.length, escapedCount: bad.length, escaped: bad.slice(0, 4), scrollOver: document.documentElement.scrollWidth - vw };
        })()`);
        check(
          `侧边栏 ${w}px 下「更多」菜单完整可见（入口没被挤溢出）`,
          menu.open === true && menuInfo.itemCount > 0 && menuInfo.escapedCount === 0 && menuInfo.scrollOver <= 1,
          JSON.stringify(menuInfo),
        );
        // 菜单听的是 document 上的 mousedown（more-menu.tsx），body.click() 关不掉它——
        // 关不掉的话下一轮的点击就变成"切换关闭"，只会在中间档位偶发 0 项。
        await spEval(`(() => {
          document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          return true;
        })()`);
        await sleep(300);
      }
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, ssid);
    await sleep(200);

    await cdp.send('Target.closeTarget', { targetId: st });
    await sleep(200);
  }

  /* ══════════ 9.5-big 全部展开在大库上的行数与耗时 ══════════
   *
   * `visible` 展平没有任何行数上限：expandedIds 的 500 只限制**文件夹**数，
   * 不限制**总行数**（文件夹 + 其全部子书签）。TreeRow 虽 memo，但 memo 只在
   * 重渲染时有用，首次挂载 N 个 DOM 节点照卡。
   * 这里用真实浏览器量出行数与耗时，作为加帽优化的前后对比基线。
   */
  console.log('\n[9.5-big] 大库全部展开的行数与耗时');
  {
    const NF = 60, NB = 100; // 6000 条书签，60 个文件夹
    // 注意：内层不能用模板字面量（反引号会把外层提前终止），一律字符串拼接
    const seeded = await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find(c => c.title === '书签栏');
      const folders = [];
      for (let i = 0; i < ${NF}; i++) {
        folders.push(await chrome.bookmarks.create({ parentId: bar.id, title: 'bigf-' + i }));
      }
      for (let i = 0; i < ${NF}; i++) {
        for (let j = 0; j < ${NB}; j++) {
          await chrome.bookmarks.create({ parentId: folders[i].id, title: 'bigb-' + i + '-' + j, url: 'https://big' + i + '.test/' + j });
        }
      }
      return true;
    })()`);
    check('前置：大库种入成功', seeded === true, JSON.stringify({ seeded }));
    /*
     * 必须**重载页面**再量。
     *
     * 实测：这个主页面目标已在后台跑了很久，Chrome 节流了它的定时器，
     * 书签监听器的去抖刷新一直没跑——种入 6060 条后树上还是旧数据
     * （甚至还有 9.3511 节已经删掉的 bulkcap-104）。不重载的话量到的是陈旧行数。
     */
    await cdp.send('Page.reload', {}, sessionId);
    await waitFor(async () => (await ev(`document.querySelectorAll('[data-testid="tree-node"]').length > 0`).catch(() => false)) === true, 15000);
    await sleep(1200);
    const dbgReload = await ev(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="tree-node"]')];
      return { n: rows.length, hasBig: rows.some((r) => (r.getAttribute('title')||'').startsWith('bigf')) };
    })()`);
    check('前置：重载后树上确实有大库数据', dbgReload.hasBig === true, JSON.stringify(dbgReload));

    // 点「全部展开」，同时观察主线程长任务（>50ms 的 entry 全记下来）
    const t0 = Date.now();
    const expandClicked = await ev(`(() => {
      window.__treeLong = [];
      try {
        const ro = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) window.__treeLong.push(Math.round(e.duration));
        });
        ro.observe({ type: 'longtask', buffered: false });
        window.__treeRo = ro;
      } catch (e) {}
      const btns = [...document.querySelectorAll('button')];
      const b = btns.find((x) => (x.getAttribute('title') || x.textContent || '').includes('全部展开'));
      if (b) b.click();
      return !!b;
    })()`);
    /*
     * 等行数出现，但**别把轮询睡眠算进耗时**。
     *
     * 原来用 for + sleep(150) 轮询，行数要过好几轮才稳定，于是 elapsed 里塞进了
     * 几百毫秒的**测量伪影**（在列表那边实测：伪影让 1ms 的真实耗时显示成 1694ms）。
     * 用 waitFor 只等"到达"，耗时另算。
     */
    const tRows0 = Date.now();
    await waitFor(
      async () => (await ev(`document.querySelectorAll('[data-testid="tree-node"]').length > 0`).catch(() => false)) === true,
      15000,
    );
    const rows = await ev(`document.querySelectorAll('[data-testid="tree-node"]').length`);
    const elapsed = Date.now() - tRows0;
    await sleep(300);
    const treeLong = await ev(`(() => {
      const ro = window.__treeRo;
      if (ro) ro.disconnect();
      const long = window.__treeLong || [];
      delete window.__treeRo;
      delete window.__treeLong;
      return long;
    })()`);
    console.log(`   [DBG] 全部展开：${rows} 行，耗时 ${elapsed}ms，长任务 ${JSON.stringify(treeLong)}`);
    check('大库全部展开：把真实行数记下来（优化的对比基线）', rows > 0, JSON.stringify({ rows, elapsed, NF, NB }));
    check('大库全部展开后界面仍能响应（不被 2 万行 DOM 拖死）', rows > 0 && elapsed < 8000, JSON.stringify({ rows, elapsed }));
    check(
      '大库树展开：没有 >200ms 长任务',
      expandClicked === true && treeLong.every((d) => d <= 200),
      JSON.stringify({ rows, long: treeLong }),
    );

    // 渲染上限：必须既盖住 DOM 量，又**给出出口**（不能静默少显示一批）
    const capped = await ev(`(() => {
      const btn = document.querySelector('[data-testid="tree-show-more"]');
      return {
        hasBtn: !!btn,
        text: (btn?.textContent || '').replace(/\\s+/g, ' ').trim(),
        rows: document.querySelectorAll('[data-testid="tree-node"]').length,
      };
    })()`);
    check('大库全部展开后有「显示更多」出口（不静默少显示一批）', capped.hasBtn === true, JSON.stringify(capped));
    // 这行在 Node 代码里（不在模板字面量内），正则用单反斜杠即可
    check('「显示更多」说清还剩多少项', /还有 \d+ 项未显示/.test(capped.text), JSON.stringify(capped));
    check('渲染行数被上限盖住（不再一次性挂 6000+ 个 DOM 节点）', capped.rows <= 800, JSON.stringify(capped));

    // 点它应该继续加载
    const more = await ev(`(() => {
      const btn = document.querySelector('[data-testid="tree-show-more"]');
      if (!btn) return { ok: false };
      const before = document.querySelectorAll('[data-testid="tree-node"]').length;
      btn.click();
      return { ok: true, before };
    })()`);
    await sleep(600);
    const after = await ev(`document.querySelectorAll('[data-testid="tree-node"]').length`);
    check(
      '点「显示更多」能继续加载（出口不是死的）',
      more.ok === true && after > more.before,
      JSON.stringify({ more, after }),
    );
  }

  /* ══════════ 9.5-big2 单文件夹挂几千条书签时的列表渲染 ══════════
   *
   * 树那边 0.2.137 就加了 800 行上限，但**中栏列表**一直到 0.2.185 都是
   * `getChildren` 返回多少就渲染多少行（items.map 直接摊平）。一个文件夹里
   * 直接挂几千条书签（整理后的库完全可能这样）会一次挂几千个 DOM 节点。
   *
   * 0.2.186 起列表同样只挂前 800 行 +「显示更多」出口。这里用真实浏览器
   * 量首屏、连续滚动、全库搜索三条路径的 PerformanceObserver 长任务，防回退。
   */
  console.log('\n[9.5-big2] 单文件夹几千条书签的列表渲染');
  {
    const N = 3000;
    const seeded = await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find(c => c.title === '书签栏');
      let f = (await chrome.bookmarks.search({ title: 'biglist' }))[0];
      if (!f) f = await chrome.bookmarks.create({ parentId: bar.id, title: 'biglist' });
      for (let i = 0; i < ${N}; i++) {
        await chrome.bookmarks.create({ parentId: f.id, title: 'bl-' + i, url: 'https://bl.test/' + i });
      }
      return true;
    })()`);
    check('前置：大文件夹种入成功', seeded === true, JSON.stringify({ seeded }));

    // 选中那个文件夹并量一次渲染
    await cdp.send('Page.reload', {}, sessionId);
    await waitFor(async () => (await ev(`document.querySelectorAll('[data-testid="tree-node"]').length > 0`).catch(() => false)) === true, 15000);
    await sleep(1000);
    const t0 = Date.now();
    /*
     * 直接用**搜索**进入那个文件夹，不跟树的折叠状态较劲。
     *
     * 树默认折叠，biglist 不在可见行里；逐层点展开既慢又脆。
     * 搜索是列表的唯一入口，搜到它再点那条结果即可进入它的父目录视图。
     * 测的是**列表渲染多少行**，不是树怎么导航。
     */
    await ev(`(() => {
      const input = document.querySelector('[data-testid="search"]');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'biglist');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await waitFor(async () => (await ev(`document.querySelectorAll('[data-testid="row"]').length > 0`).catch(() => false)) === true, 8000);
    await sleep(500);
    const picked = await ev(`(() => {
      window.__listLong = [];
      try {
        const ro = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) window.__listLong.push(Math.round(e.duration));
        });
        ro.observe({ type: 'longtask', buffered: false });
        window.__listRo = ro;
      } catch (e) {}
      const rows = [...document.querySelectorAll('[data-testid="row"]')];
      const t = rows.find((r) => (r.getAttribute('title')||'').includes('biglist'));
      if (!t) return { ok: false, n: rows.length, sample: rows.slice(0,3).map(r=>r.getAttribute('title')) };
      t.click();
      return { ok: true, n: rows.length };
    })()`);
    check('前置：能通过搜索进入那个大文件夹', picked.ok === true, JSON.stringify(picked));
    await sleep(400);
    /*
     * 等行数稳定，但**别把轮询睡眠算进耗时**。
     *
     * 原来用 for + sleep(150) 轮询，行数要过好几轮才稳定，于是 elapsed 里
     * 塞进了 300–600ms 的**测量伪影**。用 waitFor 只等"到达"，耗时另算。
     */
    const tRows0 = Date.now();
    await waitFor(
      async () => (await ev(`document.querySelectorAll('[data-testid="row"]').length > 0`).catch(() => false)) === true,
      15000,
    );
    const rowsAppeared = Date.now() - tRows0;
    const rows = await ev(`document.querySelectorAll('[data-testid="row"]').length`);
    const elapsed = rowsAppeared;
    await sleep(300);
    const firstPaintLong = await ev(`(() => {
      const ro = window.__listRo;
      if (ro) ro.disconnect();
      const long = window.__listLong || [];
      delete window.__listRo;
      delete window.__listLong;
      return long;
    })()`);
    console.log(`   [DBG] 3000 行首屏长任务：${JSON.stringify(firstPaintLong)}`);
    check(
      '3000 行列表首屏：没有 >200ms 长任务',
      picked.ok === true && rows > 0 && firstPaintLong.every((d) => d <= 200),
      JSON.stringify({ rows, long: firstPaintLong }),
    );
    const listCap = await ev(`(() => {
      const btn = document.querySelector('[data-testid="list-show-more"]');
      return {
        hasBtn: !!btn,
        text: (btn?.textContent || '').replace(/\\s+/g, ' ').trim(),
        rows: document.querySelectorAll('[data-testid="row"]').length,
      };
    })()`);
    check(
      '3000 行文件夹首屏只挂 800 行，并说清还剩多少（不静默少显示）',
      listCap.hasBtn === true && listCap.rows <= 800 && /还有 2200 项未显示/.test(listCap.text),
      JSON.stringify(listCap),
    );
    const moreBefore = listCap.rows;
    await ev(`(() => {
      document.querySelector('[data-testid="list-show-more"]')?.click();
      return true;
    })()`);
    const moreGrew = await waitFor(
      async () => (await ev(`document.querySelectorAll('[data-testid="row"]').length`)) > moreBefore,
      5000,
    );
    check('点「显示更多」能继续加载（出口不是死的）', moreGrew === true, JSON.stringify({ moreBefore }));
    /*
     * 连续补满，让滚动基准覆盖真实 3000 行 DOM；
     * 首屏仍只挂 800 行，这里测的是"用户主动展开后的滚动"。
     */
    for (let i = 0; i < 5; i++) {
      const n = await ev(`document.querySelectorAll('[data-testid="row"]').length`);
      if (n >= N) break;
      await ev(`(() => {
        document.querySelector('[data-testid="list-show-more"]')?.click();
        return true;
      })()`);
      await waitFor(
        async () => (await ev(`document.querySelectorAll('[data-testid="row"]').length`)) > n,
        5000,
      );
    }
    const allRows = await ev(`document.querySelectorAll('[data-testid="row"]').length`);
    check('连续「显示更多」能读到全部 3000 行', allRows >= N, JSON.stringify({ allRows, N }));
    // 纯渲染耗时：单独再挂一次同样的行数，量 DOM 挂载本身
    // 行数是 Node 侧的变量，必须**插值**传进浏览器表达式
    /*
     * 诚实分解：整段耗时里有多少是**必须付的**（getChildren 取 3000 条）、
     * 有多少是**渲染**。
     *
     * 「切换排序」是纯渲染路径——items 重排 + 全部可见行重渲染，数据已经拿到了。
     * 渲染上限对它影响最大，所以这是最能反映收益的指标。
     */
    const folderId = await ev(`(async () => {
      const hit = (await chrome.bookmarks.search({ title: 'biglist' }))[0];
      return hit ? hit.id : null;
    })()`);
    const dataOnly = folderId
      ? await ev(`(async () => {
          const t = performance.now();
          const c = await chrome.bookmarks.getChildren(${JSON.stringify(folderId)});
          return { ms: Math.round(performance.now() - t), n: c.length };
        })()`).catch(() => null)
      : null;
    // 逐段打点：点击 → React 提交 → 布局 → 画完
    const phases = await ev(`(async () => {
      const marks = [];
      const t0 = performance.now();
      const ro = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) marks.push({ name: e.name, start: Math.round(e.startTime - t0) });
      });
      try { ro.observe({ type: 'longtask', buffered: false }); } catch (e) {}
      const inp = document.querySelector('[data-testid="sort"]');
      if (inp) inp.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterRaf = performance.now() - t0;
      return { afterRaf: Math.round(afterRaf), long: marks };
    })()`).catch(() => null);
    console.log(`   [DBG] 取数据 ${JSON.stringify(dataOnly)}ms · 整段 ${elapsed}ms · 分段 ${JSON.stringify(phases)}`);
    check(
      '大文件夹列表：把真实行数记下来（优化的对比基线）',
      allRows >= N,
      JSON.stringify({ rows: allRows, elapsed, N }),
    );

    /*
     * 滚动与搜索的 long task 证据。
     *
     * 3000 行不是只测「挂载一次多少钱」：真实使用是滚轮/触控板连续滚动，
     * 以及输入关键词后整库搜索 + 结果列表重渲染。两条路径都用
     * PerformanceObserver('longtask') 在页面主线程上量，>200ms 的长任务必须为 0。
     */
    const scrollPerf = await ev(`(async () => {
      const list = document.querySelector('[data-testid="list"]');
      if (!list) return { err: 'no-list' };
      const long = [];
      const ro = new PerformanceObserver((l) => {
        for (const e of l.getEntries()) long.push(Math.round(e.duration));
      });
      ro.observe({ type: 'longtask', buffered: false });
      const max = list.scrollHeight - list.clientHeight;
      const frames = [];
      let last = performance.now();
      for (let i = 1; i <= 20; i++) {
        list.scrollTop = Math.round((max * i) / 20);
        await new Promise((r) => requestAnimationFrame(r));
        const now = performance.now();
        frames.push(Math.round(now - last));
        last = now;
      }
      await new Promise((r) => setTimeout(r, 400));
      ro.disconnect();
      list.scrollTop = 0;
      return {
        rows: document.querySelectorAll('[data-testid="row"]').length,
        maxFrame: Math.max(...frames),
        long,
      };
    })()`).catch(() => ({ err: 'eval' }));
    console.log(
      `   [DBG] 3000 行连续滚动：最大帧间隔 ${scrollPerf.maxFrame}ms · 长任务 ${JSON.stringify(scrollPerf.long)}`,
    );
    check(
      '3000 行列表连续滚动：没有 >200ms 长任务',
      scrollPerf.err === undefined && scrollPerf.rows >= 1000 && scrollPerf.long.every((d) => d <= 200),
      JSON.stringify(scrollPerf),
    );

    const searchPerf = await ev(`(async () => {
      const input = document.querySelector('[data-testid="search"]');
      if (!input) return { err: 'no-search' };
      const long = [];
      const ro = new PerformanceObserver((l) => {
        for (const e of l.getEntries()) long.push(Math.round(e.duration));
      });
      ro.observe({ type: 'longtask', buffered: false });
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const t0 = performance.now();
      setter.call(input, 'bl-');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      let rows = 0;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 50));
        rows = document.querySelectorAll('[data-testid="row"]').length;
        if (rows > 0) break;
      }
      const settled = Math.round(performance.now() - t0);
      await new Promise((r) => setTimeout(r, 400));
      ro.disconnect();
      // 还原搜索状态，后面的用例回到普通浏览
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return { rows, settled, long };
    })()`).catch(() => ({ err: 'eval' }));
    console.log(
      `   [DBG] 全库搜索 3000 条命中：结果 ${searchPerf.rows} 行 · ${searchPerf.settled}ms · 长任务 ${JSON.stringify(searchPerf.long)}`,
    );
    check(
      '1000+ 书签全库搜索：结果有渲染且没有 >200ms 长任务',
      searchPerf.err === undefined && searchPerf.rows > 0 && searchPerf.long.every((d) => d <= 200),
      JSON.stringify(searchPerf),
    );

    check(
      '大文件夹列表仍能响应（不被几千行 DOM 拖死）',
      allRows > 0 && elapsed < 10000,
      JSON.stringify({ rows: allRows, elapsed }),
    );
  }

  /* ══════════ 9.5 无障碍：可点元素必须有可访问名称 ══════════ */
  console.log('\n[9.5] 无障碍守卫');
  {
    /*
     * 纯图标按钮如果没有 aria-label / title，屏幕阅读器只会念一个"按钮"。
     * 这条守卫扫当前页面上所有 button，把没名字的列出来——
     * 它防的是"以后再加一个图标按钮时忘了写标签"这类回归。
     */
    const a11y = await ev(`(() => {
      const bad = [];
      for (const b of document.querySelectorAll('button')) {
        const name = (b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent || '').trim();
        if (!name) {
          bad.push(b.outerHTML.slice(0, 120));
        }
      }
      return { total: document.querySelectorAll('button').length, bad };
    })()`);
    check(
      '页面上每个按钮都有可访问名称（文字 / aria-label / title）',
      a11y.total > 0 && a11y.bad.length === 0,
      `共 ${a11y.total} 个按钮，无名称 ${a11y.bad.length} 个${a11y.bad.length ? '：' + a11y.bad.slice(0, 3).join(' | ') : ''}`,
    );

    // 焦点环：键盘 Tab 到的元素必须能看出焦点在哪（不能只靠 hover）
    const focusRing = await ev(`(() => {
      const first = document.querySelector('[data-testid="search"]');
      if (!first) return { ok: false, reason: 'no-search' };
      first.focus();
      const cs = getComputedStyle(first);
      // 聚焦后 outline 或 box-shadow 至少有一个不是 none
      const hasRing = (cs.outlineStyle !== 'none' && cs.outlineWidth !== '0px') || cs.boxShadow !== 'none';
      return { ok: hasRing, outline: cs.outlineStyle, shadow: cs.boxShadow.slice(0, 40) };
    })()`);
    check('键盘聚焦时焦点可见（outline 或 ring，不依赖 hover）', focusRing.ok, JSON.stringify(focusRing));
  }

  /* ══════════ 9.6 书签精灵（常驻角色） ══════════ */
  console.log('\n[9.6] 书签精灵');
  {
    /*
     * 这一组只回答"角色真的在、不挡事、能互动"三件事。
     * 心情是否跟状态走属于业务契约，已经由单测（T29 的心情表）钉住，
     * 在 e2e 里再模拟一遍流式只会把两套东西绑在一起、一起变脆。
     */
    const pet = await ev(`(() => {
      const btn = document.querySelector('[data-testid="pet"] button');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      const svg = btn.querySelector('[data-testid="pet-avatar"]');
      return {
        state: btn.getAttribute('data-pet-state'),
        label: btn.getAttribute('aria-label') || '',
        rect: { x: r.x, y: r.y, w: r.width, h: r.height },
        hasSvg: !!svg,
        viewBox: svg ? svg.getAttribute('viewBox') : null,
      };
    })()`);
    check(
      '完整页角落常驻一只书签精灵（内联 SVG，零图片资源）',
      pet && pet.hasSvg && pet.viewBox === '0 0 100 100',
      pet ? JSON.stringify({ state: pet.state, rect: pet.rect, viewBox: pet.viewBox }) : 'pet 不存在',
    );
    check(
      '它有可访问名称（读屏能知道它是什么、什么心情）',
      /*
       * 名字可自定义（宠物工作室），所以不能钉死「书签精灵」四个字：
       * 真正要守的是「名字 + 冒号 + 当前心情」这个结构，读屏才既有身份也有状态。
       */
      Boolean(pet && /^[^：]{1,24}：.+/.test(pet.label)),
      pet ? pet.label : '',
    );

    // 不遮挡关键控件：宠物与搜索框 / 聊天输入框 / 发送按钮的矩形不能相交
    const overlap = await ev(`(() => {
      const petBtn = document.querySelector('[data-testid="pet"] button');
      if (!petBtn) return { ok: false, reason: 'no-pet' };
      const pr = petBtn.getBoundingClientRect();
      const sel = ['[data-testid="search"]', '[data-testid="chat-input"]', 'button[aria-label="发送"]'];
      const targets = sel.map((q) => document.querySelector(q)).filter(Boolean);
      const hit = targets.filter((el) => {
        const r = el.getBoundingClientRect();
        const overlapX = Math.max(0, Math.min(pr.right, r.right) - Math.max(pr.left, r.left));
        const overlapY = Math.max(0, Math.min(pr.bottom, r.bottom) - Math.max(pr.top, r.top));
        return overlapX > 0 && overlapY > 0;
      });
      return {
        ok: hit.length === 0,
        hit: hit.map((e) => e.getAttribute('data-testid') || e.getAttribute('aria-label')),
        checked: targets.length,
      };
    })()`);
    check(
      '宠物不压住搜索框 / 输入框 / 发送按钮',
      overlap.ok,
      `检查了 ${overlap.checked} 个控件${overlap.hit?.length ? '，遮挡：' + overlap.hit.join('、') : ''}`,
    );

    /*
     * 戳一下：出气泡，再戳一句要换（同一心情里轮转，不做随机）。
     *
     * 单击要等 240ms 的双击窗口关闭后才开口，旧用例只等 260ms——
     * 余量 20ms，机器一忙就会在气泡挂载前取样（实测 firstLine=null，
     * 而紧接着的第二次点击反而拿到了第一句）。这里改成轮询等气泡，
     * 仍然断言"必须出现"和"两句不同"，不放宽任何行为要求。
     */
    const poke = async () =>
      ev(`(async () => {
        const btn = document.querySelector('[data-testid="pet"] button');
        const before = document.querySelector('[data-testid="pet-bubble"]')?.textContent ?? null;
        btn.click();
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 25));
          const b = document.querySelector('[data-testid="pet-bubble"]');
          if (b && b.textContent && b.textContent !== before) return b.textContent;
        }
        return null;
      })()`);
    const firstLine = await poke();
    const secondLine = await poke();
    check(
      '戳一下它会说话（气泡走 aria-live，读屏也能听到）',
      Boolean(firstLine && firstLine.length > 0),
      JSON.stringify({ firstLine, secondLine }),
    );
    check(
      '连戳两次不会重复同一句',
      Boolean(firstLine && secondLine && firstLine !== secondLine),
      JSON.stringify({ firstLine, secondLine }),
    );

    // 双击 = 撸一把：心情切到"得意"，且这一下不是靠随机文案，而是真心情
    const doubleClick = await ev(`(async () => {
      const btn = document.querySelector('[data-testid="pet"] button');
      btn.click();
      await new Promise((r) => setTimeout(r, 120));
      btn.click();
      await new Promise((r) => setTimeout(r, 400));
      return {
        state: btn.getAttribute('data-pet-state'),
        bubble: document.querySelector('[data-testid="pet-bubble"]')?.textContent ?? null,
      };
    })()`);
    check(
      '双击会"得意"（心情真的切到 proud，不只是换了句台词）',
      doubleClick.state === 'proud' && Boolean(doubleClick.bubble),
      JSON.stringify(doubleClick),
    );
  }

  /* ══════════ 10. 健康检查（自诊断） ══════════ */
  console.log('\n[10] 健康检查');
  {
    // 设置页是独立文档：直接导航过去（e2e 到这一步已经不需要原页面状态）
    await cdp.send('Page.navigate', { url: `chrome-extension://${EXT_ID}/options.html#health` }, sessionId);
    await sleep(1200);
    // 体检是异步的：等分数真的出来再断言，别用猜出来的 sleep 时长
    await waitFor(async () => (await ev(`/健康分\\s*\\d+/.test(document.body.innerText)`).catch(() => false)) === true, 6000);
    const health = await ev(`(() => {
      const text = document.body.innerText;
      const m = /健康分\\s*(\\d+)/.exec(text);
      return {
        hasSection: text.includes('健康检查'),
        score: m ? Number(m[1]) : null,
        hasCopyReport: text.includes('复制诊断报告'),
        // 双反斜杠：模板字面量里单个 \d 会被丢掉，正则变成 /修复全部（d+）/，恒不匹配
        hasFixAll: /修复全部（\\d+）/.test(text),
      };
    })()`);
    check('设置页打开即给出健康分与结论', health.hasSection && health.score !== null, JSON.stringify(health));
    check('诊断报告可一键复制（贴出来就能定位问题）', health.hasCopyReport === true, JSON.stringify(health));

    /*
     * 修复必须**真的修好**，而不只是"没动书签"。
     * 0.2.37 的自修复是卖点，但 e2e 之前只断言了"书签数不变"——
     * 那等于只证明了它没搞坏东西，没证明它修好了东西。
     *
     * 这里种一个写错的自定义请求头，确认：检测得到 → 点修复 → storage 里真的没了。
     */
    await ev(`(async () => {
      const cfg = (await chrome.storage.local.get('markai.config'))['markai.config'] || {};
      await chrome.storage.local.set({ 'markai.config': {
        ...cfg,
        providerId: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'm',
        customHeaders: ['X-Keep: 1', '这一行没有冒号', 'X-Also: 2'].join(String.fromCharCode(10)),
      } });
      return true;
    })()`);
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(1200);
    await waitFor(async () => (await ev(`/健康分/.test(document.body.innerText)`).catch(() => false)) === true, 8000);

    const detected = await ev(`(() => {
      const t = document.body.innerText;
      return { saysBadHeaders: t.includes('自定义请求头'), hasFix: t.includes('删掉写错的行') };
    })()`);
    check('坏请求头被健康检查检测到', detected.saysBadHeaders === true, JSON.stringify(detected));

    const fixed = await ev(`(async () => {
      const btn = [...document.querySelectorAll('button')]
        .find((b) => (b.textContent || '').includes('删掉写错的行'))
        || [...document.querySelectorAll('button')].find((b) => /修复全部/.test(b.textContent || ''));
      if (!btn) return { ok: false, reason: 'no-fix-button' };
      btn.click();
      await new Promise((r) => setTimeout(r, 1500));
      const cfg = (await chrome.storage.local.get('markai.config'))['markai.config'] || {};
      return {
        ok: true,
        headers: cfg.customHeaders || '',
      };
    })()`);
    check(
      '点修复后 storage 里写错的那行真的被删掉，合法的行保留',
      fixed.ok === true &&
        !(fixed.headers || '').includes('没有冒号') &&
        (fixed.headers || '').includes('X-Keep: 1') &&
        (fixed.headers || '').includes('X-Also: 2'),
      JSON.stringify(fixed),
    );

    /*
     * 先造一个**确实可修**的问题，否则「修复全部」按钮不会出现——
     * 而 `!btn → clicked:false` 会让这条用例静默空转（它之前是靠"缺 API Key"
     * 那个点了也没用的按钮撑着的；0.2.68 去掉那个按钮后必须自己造）。
     */
    await ev(`(async () => {
      const d = await chrome.storage.local.get('markai.config');
      const cfg = d['markai.config'] || {};
      await chrome.storage.local.set({ 'markai.config': { ...cfg, customHeaders: '这一行没有冒号' } });
      return true;
    })()`);
    await ev(`(() => {
      [...document.querySelectorAll('button')]
        .find((b) => /重新检查/.test(b.textContent || ''))?.click();
      return true;
    })()`);
    await sleep(1500);

    const repaired = await ev(`(async () => {
      // 点「修复全部」：只应改动 MarkAI 自己的元数据，不碰书签
      const before = (await chrome.bookmarks.search({})).length;
      const btn = [...document.querySelectorAll('button')].find(b => /修复全部/.test(b.textContent || ''));
      if (!btn) return { ok: true, clicked: false, before };
      btn.click();
      await new Promise(r => setTimeout(r, 1200));
      const after = (await chrome.bookmarks.search({})).length;
      return { ok: true, clicked: true, before, after };
    })()`);
    /*
     * 前置必须先钉住：按钮**真的被找到并点到了**。
     *
     * 上面那段注释早就写明「!btn → clicked:false 会让这条用例静默空转」，
     * 但断言只查 `after === before`——按钮没找到时两个数必然相同，用例照样绿。
     * 一个从没执行过主体动作的测试，比没有测试更危险（它会一直报绿）。
     */
    check(
      '「修复全部」按钮确实存在并被点到（否则这条用例是空转）',
      repaired.clicked === true,
      JSON.stringify(repaired),
    );
    check(
      '一键修复不改动任何书签（只碰 MarkAI 自己的配置与记录）',
      repaired.clicked === true && repaired.after === repaired.before,
      JSON.stringify(repaired),
    );

    /*
     * 健康检查的「去配置」必须真的把人带到能填的地方，而不是一个点了没反应的按钮。
     *
     * 缺陷：旧实现 getElementById('api-key') 后 focus——但 #api-key 只在
     * provider 需要 Key 时渲染，且用户在健康检查分区时它远在视口外。
     * 现在走 markai:focus-config-field：先跳到「AI 服务」，再聚焦第一个空字段。
     */
    await ev(`(async () => {
      const d = await chrome.storage.local.get('markai.config');
      const cfg = d['markai.config'] || {};
      await chrome.storage.local.set({ 'markai.config': { ...cfg, providerId: 'deepseek', baseUrl: '', model: '', apiKey: '' } });
      return true;
    })()`);
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(1200);
    await waitFor(async () => (await ev(`/健康分/.test(document.body.innerText)`).catch(() => false)) === true, 8000);
    await waitFor(async () => (await ev(`!!document.querySelector('button') && [...document.querySelectorAll('button')].some(b => (b.textContent||'').trim() === '去配置')`).catch(() => false)) === true, 5000);
    const goto = await ev(`(async () => {
      const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '去配置');
      if (!btn) return { ok: false, reason: 'no-button' };
      btn.click();
      for (let i = 0; i < 60; i++) {
        const el = document.getElementById('base-url');
        if (el && document.activeElement === el) {
          const r = el.getBoundingClientRect();
          return {
            ok: true,
            id: el.id,
            inViewport: r.top >= 0 && r.bottom <= window.innerHeight,
            section: (document.getElementById('ai')?.getBoundingClientRect().top ?? -1),
          };
        }
        await new Promise((res) => setTimeout(res, 100));
      }
      return {
        ok: false,
        reason: 'focus did not land',
        active: document.activeElement?.id || document.activeElement?.tagName,
      };
    })()`);
    check(
      '健康检查「去配置」跳到 AI 服务并聚焦第一个空字段（且在视口内）',
      goto.ok === true && goto.id === 'base-url' && goto.inViewport === true,
      JSON.stringify(goto),
    );

    /*
     * 880px 高的视口里，整理记录的底部操作区不能被长内容推出视口。
     * 旧实现把 children 与 footer 放在同一个滚动容器里；现在 footer 固定在面板底部。
     */
    /*
     * 必须回到 page.html：整理记录是书签列表/聊天那边的对话框，
     * 设置页里根本没有这个 dialog（在设置页上测只会得到 no-dialog 的假失败）。
     */
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 430, height: 880, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp.send('Page.navigate', { url: `chrome-extension://${EXT_ID}/page.html` }, sessionId).catch(() => {});
    await sleep(1000);
    await waitFor(async () => (await ev(`!!document.querySelector('[data-testid="topbar"]')`).catch(() => false)) === true, 8000);
    const footer = await ev(`(async () => {
      // 种子一个带大量记录 + 待确认批次的整理记录，撑到需要滚动
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      const target = await chrome.bookmarks.create({ parentId: bar.id, title: 'E2E-880-footer' });
      const root = await chrome.bookmarks.create({ parentId: bar.id, title: '自动整理' });
      const batch = await chrome.bookmarks.create({ parentId: root.id, title: 'E2E-880-footer' });
      for (let i = 0; i < 12; i++) {
        const cat = await chrome.bookmarks.create({ parentId: batch.id, title: '分类 ' + i });
        for (let k = 0; k < 6; k++) {
          await chrome.bookmarks.create({ parentId: cat.id, title: 'E2E-880-' + i + '-' + k, url: 'https://e2e880.test/' + i + '/' + k });
        }
      }
      await chrome.storage.local.set({ 'markai.organize.staged': {
        batches: [{ batchId: batch.id, title: 'E2E-880-footer', targetParentId: target.id, targetTitle: 'E2E-880-footer', createdAt: Date.now() }],
        rootId: root.id,
      } });
      await chrome.storage.local.set({ 'markai.organize.log': Array.from({ length: 40 }, (_, i) => ({
        id: 'e2e880-' + i,
        at: Date.now() - i * 60000,
        title: 'E2E 记录 ' + i,
        url: 'https://e2e880.test/' + i,
        domain: 'e2e880.test',
        target: '书签栏 > E2E-880-footer',
        action: 'moved',
        detail: '移动到「分类 ' + (i % 12) + '」',
      })) });
      return { target: target.id, batch: batch.id, root: root.id };
    })()`);
    // 打开整理记录（先通过页面上的真实入口，避免只测 DOM）
    const opened = await ev(`(() => {
      document.dispatchEvent(new CustomEvent('markai:open-organize-log'));
      return true;
    })()`);
    await waitFor(async () => (await ev(`!!document.querySelector('[data-testid="organize-log"]')`).catch(() => false)) === true, 5000);
    const foot = await ev(`(() => {
      const d = document.querySelector('[data-testid="organize-log"]');
      if (!d) return { ok: false, reason: 'no-dialog' };
      const close = [...d.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '关闭');
      if (!close) return { ok: false, reason: 'no-close' };
      const r = close.getBoundingClientRect();
      const box = d.getBoundingClientRect();
      return {
        ok: true,
        vh: window.innerHeight,
        closeTop: Math.round(r.top),
        closeBottom: Math.round(r.bottom),
        panelBottom: Math.round(box.bottom),
        visible: r.top >= 0 && r.bottom <= window.innerHeight,
      };
    })()`);
    check(
      '整理记录底部操作区在 880px 高视口内始终可见（内容滚动、footer 固定）',
      opened === true && foot.ok === true && foot.visible === true,
      JSON.stringify(foot),
    );
    await ev(`(async () => {
      const bar = (await chrome.bookmarks.getTree())[0].children.find((c) => c.id === '1');
      for (const n of bar.children || []) {
        if ((n.title || '') === 'E2E-880-footer') await chrome.bookmarks.removeTree(n.id).catch(() => {});
        if ((n.title || '') === '自动整理') await chrome.bookmarks.removeTree(n.id).catch(() => {});
      }
      await chrome.storage.local.remove('markai.organize.staged');
      await chrome.storage.local.remove('markai.organize.log');
      return true;
    })()`).catch(() => {});
  }

  /* ══════════ 11. 收尾：清理数据 ══════════ */
  console.log('\n[11] 清理');
  {
    const cleaned = await ev(`(async () => {
      const all = await chrome.bookmarks.search({});
      let n = 0;
      for (const b of all) {
        if ((b.title || '').startsWith('E2E') || /alpha\.example|beta\.example/.test(b.url || '')) {
          await chrome.bookmarks.removeTree(b.id).catch(() => {});
          n++;
        }
      }
      return n;
    })()`);
    check('测试数据被清理干净', cleaned > 0, `清理 ${cleaned} 项`);
  }
}

main().catch((e) => {
  console.error('\nE2E 执行失败:', e);
  process.exit(1);
});
