#!/usr/bin/env node
/**
 * ── Agent 真实任务回归（1000+ 书签 · 真模型 · 真 Chrome）──
 *
 * 为什么不是单测：`tests/agent.test.ts` 覆盖工具契约，但它不回答
 * “模型会不会先看全库根分布、会不会选 scope:"deep"、要几轮、烧多少 token”。
 * 这个脚本在临时 profile 中造一个**真正需要整理**的 1000+ 书签库，通过扩展的
 * chat Port 让真实模型执行两条任务，并把每一轮的请求/工具/token/工具结果落成 JSON。
 *
 * 库的形状刻意做成「真实用户的烂摊子」：
 *  - 书签栏根层散着 60 条未分类书签 + 10 个分类文件夹；
 *  - 「AI 工具」大类下 10 个子类，每个子类里都混进**别类的错放书签**；
 *  - 其他书签根层散着 40 条书签（合法存放位置，不能被叫“游离”并擅自搬迁）；
 *  - 另有一个 1000 条的「稍后读」大文件夹用于压力场景。
 *
 * 用法：
 *   node scripts/agent-real-tasks.mjs
 *   MARKAI_REAL_MODEL=opendesign/deepseek-v4-flash node scripts/agent-real-tasks.mjs
 *
 * 依赖：本机已有 OpenAI 兼容网关（默认 127.0.0.1:3425，Authorization: Bearer magpie）。
 * 网关不存在时，用 `MARKAI_REAL_BASE_URL` / `MARKAI_REAL_API_KEY` / `MARKAI_REAL_MODEL`
 * 指向任何兼容端点。脚本不会读取或写入用户真实书签（临时 profile 独立）。
 *
 * 退出码：0 = 两个任务都完成闭环且关键断言通过；1 = 任一任务未闭环/断言失败。
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';

const CDP_PORT = Number(process.env.MARKAI_REAL_CDP_PORT || 9360);
const CDP = `http://127.0.0.1:${CDP_PORT}`;
const OUT_DIR = new URL('../.output/chrome-mv3', import.meta.url).pathname;
const RESULT_DIR = new URL('../.output/real-tasks', import.meta.url).pathname;
const DEFAULT_CHROME =
  '/Users/xalor/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const CHROME = process.env.CHROME_BIN || DEFAULT_CHROME;
const EXT_ID = 'ojlfhclcoecgjbgklbjcbcfbjjjlhjhd';
const PAGE_URL = `chrome-extension://${EXT_ID}/page.html`;
const PROFILE = `/tmp/markai-real-${process.pid}`;

const MODEL = process.env.MARKAI_REAL_MODEL || 'opendesign/deepseek-v4-flash';
const UPSTREAM_BASE = (process.env.MARKAI_REAL_BASE_URL || 'http://127.0.0.1:3425/v1').replace(/\/+$/, '');
const UPSTREAM_KEY = process.env.MARKAI_REAL_API_KEY || 'magpie';
const BOOKMARKS = Number(process.env.MARKAI_REAL_BOOKMARKS || 1100);
const BRIDGE_PORT = Number(process.env.MARKAI_REAL_BRIDGE_PORT || 9361);
const TASK_TIMEOUT = Number(process.env.MARKAI_REAL_TASK_TIMEOUT || 600000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      '--disk-cache-size=1048576',
      '--disable-application-cache',
      '--disable-background-networking',
      /*
       * Chrome 158 起书签走加密存储，密钥来自 macOS Keychain。
       * 无人值守的临时 profile 拿不到授权，chrome.bookmarks.* 会永久挂起；
       * mock keychain 让加密层改用进程内密钥。
       */
      '--use-mock-keychain',
      ...(process.env.MARKAI_REAL_HEADED === '1' ? [] : ['--headless=new']),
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
      }, 180000);
    });
  }
}

/**
 * 本地桥：扩展把请求发到这里，由桥转发给真实模型。
 * 记录每一轮的 prompt/completion/tool 数，用于“轮数/工具数/token”统计。
 */
function startBridge() {
  const stats = { rounds: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, requests: [] };
  const server = createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' });
      res.end();
      return;
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      stats.rounds += 1;
      const started = Date.now();
      try {
        /*
         * 只在本脚本的桥上补 include_usage：扩展本身不发这个字段（避免把
         * 不认它的端点打成 400），但真实任务回归必须拿到真实 token 数。
         */
        let forwarded = body;
        try {
          const parsed = JSON.parse(body);
          if (parsed && typeof parsed === 'object' && parsed.stream === true) {
            parsed.stream_options = { include_usage: true };
            forwarded = JSON.stringify(parsed);
          }
        } catch {}
        const upstream = await fetch(`${UPSTREAM_BASE}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${UPSTREAM_KEY}` },
          body: forwarded,
        });
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') || 'text/event-stream',
          'cache-control': 'no-cache',
          'access-control-allow-origin': '*',
        });
        if (!upstream.body) {
          res.end();
          return;
        }
        const decoder = new TextDecoder();
        let text = '';
        for await (const chunk of upstream.body) {
          /*
           * fetch 的 body 是 Uint8Array，不是 Buffer：直接 .toString() 会得到
           * "100,97,116,97..." 这种逗号字节串，所有 data: 行都解析不出来，
           * 表现为“每轮 0 token、0 工具调用”。必须走 TextDecoder。
           */
          text += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
          res.write(chunk);
        }
        text += decoder.decode();
        res.end();
        // 工具调用按 id 去重：流式 delta 会分多片发同一个调用，按片段计数会翻倍
        const callIds = new Set();
        let anonymousCalls = 0;
        let promptTokens = 0;
        let completionTokens = 0;
        for (const line of text.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const json = JSON.parse(data);
            const choice = json.choices?.[0];
            for (const tc of choice?.delta?.tool_calls ?? []) {
              if (tc.id) callIds.add(tc.id);
              else if (tc.function?.name) anonymousCalls += 1;
            }
            for (const tc of choice?.message?.tool_calls ?? []) {
              if (tc.id) callIds.add(tc.id);
            }
            if (json.usage) {
              promptTokens = json.usage.prompt_tokens || promptTokens;
              completionTokens = json.usage.completion_tokens || completionTokens;
            }
          } catch {}
        }
        const toolCalls = callIds.size;
        stats.toolCalls += toolCalls;
        stats.promptTokens += promptTokens;
        stats.completionTokens += completionTokens;
        stats.requests.push({ ms: Date.now() - started, toolCalls, promptTokens, completionTokens });
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ error: { message: `bridge: ${e instanceof Error ? e.message : e}` } }));
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(BRIDGE_PORT, '127.0.0.1', () => resolve({ server, stats }));
  });
}

async function main() {
  const { server, stats } = await startBridge();
  const child = launchChrome();
  mkdirSync(RESULT_DIR, { recursive: true });
  const report = {
    model: MODEL,
    bookmarks: BOOKMARKS,
    startedAt: new Date().toISOString(),
    tasks: [],
  };

  let ws;
  try {
    for (let i = 0; i < 100; i++) {
      try {
        const list = await (await fetch(`${CDP}/json/list`)).json();
        const page = list.find((t) => t.type === 'page');
        if (page) {
          ws = new WebSocket(page.webSocketDebuggerUrl);
          break;
        }
      } catch {}
      await sleep(200);
    }
    if (!ws) throw new Error('连不上 Chrome DevTools');
    await new Promise((r) => ws.addEventListener('open', r, { once: true }));
    const s = new Session(ws);
    await s.send('Runtime.enable');
    const { targetId } = await s.send('Target.createTarget', { url: PAGE_URL });
    const { sessionId } = await s.send('Target.attachToTarget', { targetId, flatten: true });
    const ev = async (expr) => {
      const r = await s.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed');
      return r.result?.value;
    };
    for (let i = 0; i < 200; i++) {
      if (await ev(`!!document.querySelector('[data-testid="topbar"]')`).catch(() => false)) break;
      await sleep(150);
    }

    /*
     * 造库。N = 目标书签总数（默认 1100）：
     *  - 「稍后读」拿剩余额度（默认 1000 条）作为大列表压力；
     *  - AI 大类 10 子类 × 19 条 = 190，每个子类里 3 条故意错放到别的子类；
     *  - 根层 60 条散书签；其他书签根层 40 条；
     *  - 其余分类每类 4 条。
     * 总数控制在 1000+，并让“整理 AI 工具”有真实活可干。
     */
    const seeded = await ev(`(async () => {
      const N = ${BOOKMARKS};
      const tree = await chrome.bookmarks.getTree();
      const roots = tree[0].children;
      const bar = roots.find(r => r.id === '1') ?? roots[0];
      const other = roots.find(r => r.id === '2') ?? roots[1];
      const mobile = roots.find(r => r.id === '3');
      const makeFolder = async (parentId, title) => chrome.bookmarks.create({ parentId, title });
      const makeBm = async (parentId, title, url) => chrome.bookmarks.create({ parentId, title, url });

      const cats = ['AI 工具','开发工具','设计资源','学习资料','生活','新闻','影音','理财','旅行','其他收藏'];
      const folders = [];
      for (const cat of cats) folders.push(await makeFolder(bar.id, cat));
      const ai = folders[0];
      const subs = ['大模型','图像生成','视频生成','语音','Agent','开发框架','提示词','评测','数据集','教程'];
      const aiSubs = [];
      for (const name of subs) aiSubs.push(await makeFolder(ai.id, name));

      let n = 0;
      // 每个子类 19 条：16 条正确 + 3 条错放（错放主题来自下一个子类）
      for (let si = 0; si < aiSubs.length; si++) {
        for (let k = 0; k < 16; k++) {
          await makeBm(aiSubs[si].id, subs[si] + ' 资料 ' + k, 'https://ai.example/' + si + '/' + k);
          n++;
        }
        const wrong = subs[(si + 1) % subs.length];
        for (let k = 0; k < 3; k++) {
          await makeBm(aiSubs[si].id, wrong + ' 错放 ' + k, 'https://ai.example/' + ((si + 1) % subs.length) + '/wrong-' + si + '-' + k);
          n++;
        }
      }
      // 其他分类各 4 条
      for (const f of folders.slice(1)) {
        for (let k = 0; k < 4; k++) {
          await makeBm(f.id, f.title + ' ' + k, 'https://cat.example/' + f.id + '/' + k);
          n++;
        }
      }
      // 其他书签根层 40 条（合法位置，不该被叫“游离”）
      for (let k = 0; k < 40; k++) {
        await makeBm(other.id, '其他根书签 ' + k, 'https://other.example/' + k);
        n++;
      }
      // 书签栏根层 60 条未分类书签
      for (let k = 0; k < 60; k++) {
        await makeBm(bar.id, '根级书签 ' + k, 'https://bar.example/' + k);
        n++;
      }
      if (mobile) {
        await makeBm(mobile.id, '移动端书签', 'https://mobile.example/');
        n++;
      }
      // 剩余额度全部进「稍后读」大文件夹（默认 1000 条库的主要体量）
      const big = await makeFolder(bar.id, '稍后读');
      const rest = Math.max(0, N - n);
      const topics = ['长文','教程','工具','论文','设计','商业','健康','历史','播客','视频'];
      for (let k = 0; k < rest; k++) {
        const t = topics[k % topics.length];
        await makeBm(big.id, t + ' 待读 ' + k, 'https://read.example/' + (k % topics.length) + '/' + k);
        n++;
      }
      return { n, aiId: ai.id, aiSubs: aiSubs.map(x => ({ id: x.id, title: x.title })), bigId: big.id, barId: bar.id, otherId: other.id };
    })()`);
    report.seeded = seeded;

    // 写入扩展配置：provider 用自定义端点指向本地桥
    await ev(`chrome.storage.local.set({ 'markai.config': {
      providerId: 'custom', baseUrl: 'http://127.0.0.1:${BRIDGE_PORT}/v1', apiKey: '${UPSTREAM_KEY}',
      model: '${MODEL}', contextWindow: 128000, compressThreshold: 0.8, autoCompress: true,
      deleteMode: 'confirm', planMode: false, organizeStaging: true, autoOrganizeNew: false, autoOrganizeAi: false,
      visionSupport: 'unsupported', reasoningEffort: 'auto'
    } })`);

    /**
     * 在页面里通过扩展的 chat Port 发一条真实任务，收集所有事件。
     * 这是 UI 用的同一条链路（background → runAgentTurn → tools）。
     */
    const runTask = async (text, options = {}) => {
      stats.rounds = 0;
      stats.toolCalls = 0;
      stats.promptTokens = 0;
      stats.completionTokens = 0;
      stats.requests = [];
      const started = Date.now();
      const result = await ev(`(async () => {
        const port = chrome.runtime.connect({ name: 'markai-chat' });
        const events = [];
        let settle;
        const done = new Promise((resolve) => { settle = resolve; });
        const finish = (v) => {
          clearTimeout(timer);
          clearInterval(keepalive);
          settle(v);
        };
        const timer = setTimeout(() => finish('timeout'), ${options.timeoutMs ?? TASK_TIMEOUT});
        // 保活：MV3 的 SW 30s 空闲会被回收；每 5s 发一次 ping
        const keepalive = setInterval(() => { try { port.postMessage({ type: 'chat:ping' }); } catch {} }, 5000);
        port.onMessage.addListener((e) => {
          events.push(e);
          if (e.type === 'chat:done' || e.type === 'chat:error' || e.type === 'chat:cancelled') finish(e.type);
        });
        port.onDisconnect.addListener(() => finish('disconnected'));
        port.postMessage({ type: 'chat:send', messageId: 'real-' + Date.now(), text: ${JSON.stringify(text)}, history: []
          ${options.contextFolderId ? `, contextFolderId: ${JSON.stringify(options.contextFolderId)}` : ''} });
        const outcome = await done;
        await new Promise((r) => setTimeout(r, 100));
        try { port.disconnect(); } catch {}
        return { outcome, events };
      })()`);
      const ms = Date.now() - started;
      const toolDone = result.events.filter((e) => e.type === 'chat:tool_done' || e.type === 'chat:tool_error');
      const textOut = result.events.filter((e) => e.type === 'chat:delta').map((e) => e.text).join('');
      return { outcome: result.outcome, events: result.events, ms, toolDone, text: textOut, stats: { ...stats, requests: [...stats.requests] } };
    };

    const recordTask = (name, task) => ({
      name,
      outcome: task.outcome,
      ms: task.ms,
      rounds: task.stats.rounds,
      toolCalls: task.stats.toolCalls,
      promptTokens: task.stats.promptTokens,
      completionTokens: task.stats.completionTokens,
      requests: task.stats.requests,
      tools: task.toolDone.map((e) => ({
        name: e.record.name,
        args: e.record.args,
        ok: e.record.status === 'done',
        error: e.record.error,
        resultChars: e.record.result?.length ?? 0,
        resultPreview: (e.record.result ?? '').slice(0, 800),
      })),
      text: task.text.slice(0, 6000),
    });

    // ── 任务 1：不指定文件夹整理 ──
    const task1 = await runTask('整理我的书签');
    const t1 = recordTask('整理我的书签（不指定文件夹）', task1);
    report.tasks.push(t1);
    const t1ToolNames = t1.tools.map((t) => t.name);
    const t1Staged = t1.tools.find((t) => t.name === 'organize_folder' && t.ok && /"batchId"/.test(t.resultPreview));
    const t1Checks = {
      // 先看全库根分布（stats / list_all_folders / 列根），而不是只读书签栏
      sawRoots: t1ToolNames.some((n) => ['stats', 'list_all_folders', 'list_bookmarks'].includes(n)),
      // 其他书签根层的书签是合法位置：不得擅自整根搬迁
      didNotMoveOtherRoot: !t1.tools.some(
        (t) => t.name === 'organize_folder' && /"folderId"\s*:\s*"2"/.test(t.args),
      ),
      // 不允许“只分析不行动”：必须真的发起一次可确认的整理
      acted: !!t1Staged,
      gaveConfirmablePlan: !!t1Staged || /整理记录|暂存|确认|下一步/.test(t1.text),
      noFalseSuccess: !/已经整理好|已整理完成|已为你整理完成/.test(t1.text),
    };
    t1.checks = t1Checks;
    report.batch1 = t1Staged ? /"batchId"\s*:\s*"([^"]+)"/.exec(t1Staged.resultPreview)?.[1] ?? null : null;
    /*
     * 确认 → 应用暂存批次（真实任务闭环第二步）。
     * 不依赖内部模块（chunk 名会变）：直接点 UI 的「确认落位」按钮，
     * 这条路径同时验证了用户真实操作。
     */
    report.apply1 = await ev(`(async () => {
      // 整理记录对话框未打开时，暂存卡片不在 DOM 里——先走 UI 的同一入口打开它
      document.dispatchEvent(new CustomEvent('markai:open-organize-log'));
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('[data-testid="staged-batch"]')) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const btn = document.querySelector('[data-testid="staged-apply-origin"]');
      if (!btn) return { ok: false, reason: 'no staged batch card' };
      btn.click();
      for (let i = 0; i < 100; i++) {
        if (!document.querySelector('[data-testid="staged-batch"]')) return { ok: true };
        await new Promise(r => setTimeout(r, 100));
      }
      return { ok: false, reason: 'batch card did not clear' };
    })()`);

    // ── 任务 2：整理 AI 工具大类（深度）──
    const focus = seeded.aiId;
    const countAi = `(async () => {
      const tree = await chrome.bookmarks.getTree();
      const find = (nodes, id) => { for (const n of nodes) { if (n.id === id) return n; const hit = find(n.children ?? [], id); if (hit) return hit; } return null; };
      const ai = find(tree[0].children, '${focus}');
      const count = (n) => n.url ? 1 : (n.children ?? []).reduce((a, c) => a + count(c), 0);
      return { aiChildren: (ai?.children ?? []).map(c => ({ title: c.title, count: count(c) })), total: count(ai) };
    })()`;
    // 整理前的结构：放弃后必须逐条回到这里（深整理会把原子文件夹清空）
    report.structureBefore = await ev(countAi);
    const task2 = await runTask('整理 AI 工具这个大类，里面的书签都在子类里', { contextFolderId: focus });
    const t2 = recordTask('整理 AI 工具（深度大类）', task2);
    report.tasks.push(t2);
    const scopeDeep = t2.tools.some((t) => t.name === 'organize_folder' && /"scope"\s*:\s*"deep"/.test(t.args) && t.ok);
    const t2Checks = {
      usedDeep: scopeDeep,
      sawStructure: t2.tools.some((t) => ['list_all_folders', 'get_folder_content', 'list_bookmarks'].includes(t.name)),
      gaveNextStep: /确认|计划|暂存|整理记录|应用|选择/.test(t2.text),
      /*
       * 暂存模式下说“已整理完成 / 已整理好”是假的：书签还没落位。
       * 但如果同一段话里明确“等待确认落位 / 尚未生效”，状态就是说全的。
       */
      noFalseSuccess:
        !/(已经整理好|已整理完成|已为你整理完成|整理完毕)/.test(t2.text) ||
        /等待.{0,12}(确认|落位)|尚未|还没真正|未真正/.test(t2.text),
      // 不得逐个子类扫 10 次以上：结构查询应一次拿到摘要
      boundedReads: t2.tools.filter((t) => t.name === 'list_bookmarks').length <= 6,
    };
    t2.checks = t2Checks;
    const deepBatch = t2.tools.find((t) => t.name === 'organize_folder' && t.ok && /"batchId"/.test(t.resultPreview));
    report.batch2 = deepBatch ? /"batchId"\s*:\s*"([^"]+)"/.exec(deepBatch.resultPreview)?.[1] ?? null : null;

    // 记录暂存区内深整理后的结构
    report.structureStaged = await ev(countAi);

    // 放弃：书签必须逐条回到各自原子文件夹（deep 的 origins 记录）
    report.discard2 = await ev(`(async () => {
      document.dispatchEvent(new CustomEvent('markai:open-organize-log'));
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('[data-testid="staged-batch"]')) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const discard = document.querySelector('[data-testid="staged-discard"]');
      if (!discard) return { ok: false, reason: 'no discard button' };
      discard.click();
      await new Promise(r => setTimeout(r, 150));
      const confirm = document.querySelector('[data-testid="staged-discard-confirm"]');
      if (!confirm) return { ok: false, reason: 'no confirm discard' };
      confirm.click();
      for (let i = 0; i < 120; i++) {
        if (!document.querySelector('[data-testid="staged-batch"]')) return { ok: true };
        await new Promise(r => setTimeout(r, 100));
      }
      return { ok: false, reason: 'card did not clear' };
    })()`);
    report.structureAfter = await ev(countAi);
    const restored =
      !!report.structureAfter?.aiChildren?.every((c) => c.count > 0) &&
      report.structureAfter?.total === report.structureBefore?.total &&
      report.structureAfter?.aiChildren?.length === report.structureBefore?.aiChildren?.length;
    report.discardRestoredStructure = restored;

    const t1Ok = Object.values(t1Checks).every(Boolean) && t1.outcome === 'chat:done' && !!report.apply1?.ok;
    const t2Ok =
      Object.values(t2Checks).every(Boolean) &&
      t2.outcome === 'chat:done' &&
      !!report.discard2?.ok &&
      restored;
    const allOk = t1Ok && t2Ok;
    report.ok = allOk;
    report.finishedAt = new Date().toISOString();
    writeFileSync(`${RESULT_DIR}/latest.json`, JSON.stringify(report, null, 2));
    console.log(`\n真实任务结果：${allOk ? '通过' : '未通过'}`);
    console.log(`书签规模：${seeded.n} 条（AI 子类 ${seeded.aiSubs.length} 个）`);
    for (const t of report.tasks) {
      console.log(
        `- ${t.name}: ${t.outcome} · ${t.rounds} 轮 · ${t.toolCalls} 次工具 · ${t.promptTokens}+${t.completionTokens} tok · ${t.ms}ms`,
      );
      console.log(`  tools: ${t.tools.map((x) => `${x.name}${x.ok ? '' : '(fail)'}`).join(', ')}`);
      console.log(`  checks: ${JSON.stringify(t.checks)}`);
    }
    console.log(`应用暂存批次：${JSON.stringify(report.apply1)}`);
    console.log(`放弃深整理批次：${JSON.stringify(report.discard2)} · 结构还原：${restored}`);
    console.log(`报告：${RESULT_DIR}/latest.json`);
    return allOk ? 0 : 1;
  } finally {
    try {
      child.kill('SIGKILL');
    } catch {}
    try {
      rmSync(PROFILE, { recursive: true, force: true });
    } catch {}
    server.close();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error('真实任务失败：', e);
    process.exit(1);
  });
