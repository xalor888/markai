/**
 * ── 本机桥的端到端测试 ──
 *
 * 桥是"外部 Agent 与扩展之间唯一的真实链路"，所以必须验证三件真实发生的事：
 *  1. 没有 token 的请求被 401 拒绝（不是"看起来拒绝"）；
 *  2. 一次调用真的走完「HTTP → 队列 → 扩展领取 → 回结果」整条路；
 *  3. MCP stdio 的 initialize / tools/list / tools/call 都能返回合法 JSON-RPC。
 *
 * 用真子进程 + 真 HTTP，不用 mock：桥的价值就在"跨进程"这件事上。
 *
 * 运行：node tests/bridge.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, '..', 'tools', 'markai-bridge.mjs');
const TOKEN = 'b'.repeat(48);
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
function ok(name, fn) {
  return Promise.resolve(fn()).then(
    () => {
      passed++;
      console.log(`  ✔ ${name}`);
    },
    (e) => {
      console.error(`  ✘ ${name}`);
      throw e;
    },
  );
}

function startBridge(extraArgs = []) {
  const child = spawn(process.execPath, [BRIDGE, '--token', TOKEN, '--port', String(PORT), ...extraArgs], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  createInterface({ input: child.stdout }).on('line', (l) => lines.push(l));
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += String(d);
  });
  return { child, lines, getStderr: () => stderr };
}

async function waitFor(fn, timeoutMs = 5_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      // 还没起来
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('等待超时');
}

/** 模拟扩展：领一个请求，回一个结果 */
async function extensionPoll() {
  const res = await fetch(`${BASE}/next`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (res.status === 204) return null;
  return res.json();
}

async function extensionResult(id, okFlag, result) {
  const res = await fetch(`${BASE}/v1/result`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id, ok: okFlag, result, error: okFlag ? undefined : result }),
  });
  return res.json();
}

const bridge = startBridge();

try {
  await waitFor(async () => (await fetch(`${BASE}/health`)).ok);

  console.log('\n[B1] HTTP 鉴权');
  await ok('健康检查不需要 token', async () => {
    const res = await fetch(`${BASE}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
  });

  await ok('没有 token 的调用被 401 拒绝', async () => {
    const res = await fetch(`${BASE}/v1/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'stats', args: {} }),
    });
    assert.equal(res.status, 401);
  });

  await ok('错误 token 被 401 拒绝', async () => {
    const res = await fetch(`${BASE}/v1/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${'c'.repeat(48)}` },
      body: JSON.stringify({ tool: 'stats', args: {} }),
    });
    assert.equal(res.status, 401);
  });

  await ok('工具清单需要 token，且列出 11 个工具', async () => {
    const denied = await fetch(`${BASE}/v1/tools`);
    assert.equal(denied.status, 401);
    const res = await fetch(`${BASE}/v1/tools`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const body = await res.json();
    assert.equal(body.tools.length, 11);
    assert.equal(body.tools.find((t) => t.name === 'stats').readOnly, true);
    assert.equal(body.tools.find((t) => t.name === 'create_folder').readOnly, false);
  });

  console.log('\n[B2] 完整调用链路');
  await ok('未知工具在桥侧就被拒绝（不打扰扩展）', async () => {
    const res = await fetch(`${BASE}/v1/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ tool: 'rm_rf', args: {} }),
    });
    assert.equal(res.status, 400);
  });

  await ok('调用经队列到"扩展"，结果原路返回', async () => {
    const callPromise = fetch(`${BASE}/v1/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ tool: 'search_bookmarks', args: { query: 'react' } }),
    }).then((r) => r.json());

    const job = await waitFor(extensionPoll);
    assert.equal(job.tool, 'search_bookmarks');
    assert.deepEqual(job.args, { query: 'react' });

    const settled = await extensionResult(job.id, true, JSON.stringify({ matched: 3 }));
    assert.equal(settled.ok, true);

    const response = await callPromise;
    assert.equal(response.ok, true);
    assert.equal(JSON.parse(response.result).matched, 3);
  });

  await ok('扩展报错时，调用方拿到 ok:false 与错误文案', async () => {
    const callPromise = fetch(`${BASE}/v1/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ tool: 'stats', args: {} }),
    }).then((r) => r.json());

    const job = await waitFor(extensionPoll);
    await extensionResult(job.id, false, '书签读取失败');
    const response = await callPromise;
    assert.equal(response.ok, false);
    assert.match(response.error, /书签读取失败/);
  });

  await ok('重复回结果被识别为"没有等待中的调用"', async () => {
    const res = await fetch(`${BASE}/v1/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ id: 'not-a-real-id', ok: true }),
    });
    assert.equal(res.status, 404);
  });

  console.log('\n[B3] MCP over stdio');
  /*
   * 复用同一个桥进程：这是真实的部署形态——一个桥同时对外提供 HTTP 与 MCP stdio，
   * 两条入口共用同一条队列。再起一个进程抢同一个端口只会测到"端口冲突"。
   */
  {
    const rpc = (msg) => {
      bridge.child.stdin.write(`${JSON.stringify(msg)}\n`);
      return waitFor(async () => {
        const found = bridge.lines.find((l) => {
          try {
            return JSON.parse(l).id === msg.id;
          } catch {
            return false;
          }
        });
        return found ? JSON.parse(found) : null;
      });
    };

    await ok('initialize 返回协议版本与服务器名', async () => {
      const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
      assert.equal(res.result.protocolVersion, '2024-11-05');
      assert.equal(res.result.serverInfo.name, 'markai');
    });

    await ok('tools/list 返回带 inputSchema 的工具', async () => {
      const res = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      assert.equal(res.result.tools.length, 11);
      const stats = res.result.tools.find((t) => t.name === 'stats');
      assert.equal(stats.inputSchema.type, 'object');
      assert.equal(stats.annotations.readOnlyHint, true);
    });

    await ok('tools/call 走同一条队列，并回 MCP content', async () => {
      const call = rpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_bookmarks', arguments: { limit: 2 } },
      });
      const job = await waitFor(extensionPoll);
      assert.equal(job.client, 'mcp');
      await extensionResult(job.id, true, JSON.stringify({ items: 2 }));
      const res = await call;
      assert.equal(res.result.content[0].type, 'text');
      assert.equal(JSON.parse(res.result.content[0].text).items, 2);
    });

    await ok('未知方法返回 -32601', async () => {
      const res = await rpc({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
      assert.equal(res.error.code, -32601);
    });
  }

  console.log('\n[B4] --ensure 后台常驻与运行时路径响应头');
  {
    const runEnsure = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [BRIDGE, '--ensure', ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => (stdout += String(d)));
        child.stderr.on('data', (d) => (stderr += String(d)));
        child.on('exit', (code) => resolve({ code, stdout, stderr }));
      });

    await ok('已鉴权接口返回真实桥/CLI 路径头，未鉴权 /health 不暴露路径', async () => {
      const h = await fetch(`${BASE}/health`);
      assert.equal(h.headers.get('x-markai-bridge-path'), null);
      const t = await fetch(`${BASE}/v1/tools`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(t.headers.get('x-markai-bridge-path'), BRIDGE);
      assert.equal(t.headers.get('x-markai-cli-path'), join(HERE, '..', 'tools', 'markai.mjs'));
    });

    await ok('--ensure 对同 token 已运行的桥幂等返回 already_running', async () => {
      const r = await runEnsure(['--token', TOKEN, '--port', String(PORT)]);
      assert.equal(r.code, 0, r.stderr);
      const info = JSON.parse(r.stdout.trim());
      assert.equal(info.status, 'already_running');
      assert.equal(info.bridgePath, BRIDGE);
    });

    await ok('--ensure 对端口上不同 token 的旧桥拒绝并非零退出', async () => {
      const r = await runEnsure(['--token', 'd'.repeat(48), '--port', String(PORT)]);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /token 不匹配/);
    });

    await ok('--ensure 在空闲端口后台拉起桥并等待 /health 就绪', async () => {
      const bgPort = 8798;
      let bgPid = 0;
      try {
        const r = await runEnsure(['--token', TOKEN, '--port', String(bgPort)]);
        assert.equal(r.code, 0, r.stderr);
        const info = JSON.parse(r.stdout.trim());
        assert.equal(info.status, 'started');
        bgPid = Number(info.pid);
        assert.ok(bgPid > 0);
        const health = await fetch(`http://127.0.0.1:${bgPort}/health`);
        assert.equal(health.status, 200);
        const body = await health.json();
        assert.equal(body.ok, true);
      } finally {
        if (bgPid > 0) {
          try {
            process.kill(bgPid, 'SIGTERM');
          } catch {
            // 已退出则忽略
          }
        }
      }
    });
  }

  console.log('\n[B7] 并发长轮询');
  await ok('两条并发 /next 都能领到请求（waiter 不能是单槽）', async () => {
    // 真实场景：options 页与 Service Worker 各起一条循环，或 Chrome 重启后
    // 旧连接未断开。此前 waiter 只存最后一个，先挂起的那条永远等不到 finish，
    // 请求卡在 inbox 里 —— /health 的 pending/queued 一直涨，调用超时。
    // 顺序必须是「先挂 A → 再开 B → 再发调用」：
    // 这样 A 已经被 B 覆盖过，随后入队的请求只有真正排队唤醒才推得出去。
    // 若先发调用再挂 B，A 早就在入队那一刻被唤醒了，测不出覆盖。
    const hangA = fetch(`${BASE}/next`, { headers: { Authorization: `Bearer ${TOKEN}` } }).then((r) =>
      r.status === 204 ? null : r.json(),
    );
    await new Promise((r) => setTimeout(r, 100));
    const hangB = fetch(`${BASE}/next`, { headers: { Authorization: `Bearer ${TOKEN}` } }).then((r) =>
      r.status === 204 ? null : r.json(),
    );
    await new Promise((r) => setTimeout(r, 100));

    // 此时 A 挂起、B 也挂起；单槽实现里 A 已被丢弃
    const calls = [1, 2].map(() =>
      fetch(`${BASE}/v1/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ tool: 'stats', args: {} }),
      }),
    );

    // 关键断言：两条挂起的长轮询都要**很快**拿到活。
    // 单槽实现下 A 会被 B 覆盖，只能等到 25s 的 HOLD 超时才变 204；
    // 用 5s 的 race 把它抓成"超时"而不是傻等 25 秒。
    const timeout = Symbol('timeout');
    const withDeadline = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r(timeout), 5_000))]);
    const gotA = await withDeadline(hangA);
    const gotB = await withDeadline(hangB);
    assert.notEqual(gotA, timeout, '先挂起的 /next 在 5s 内没领到请求：waiter 是单槽，被后到的覆盖了');
    assert.notEqual(gotB, timeout, '第二条挂起的 /next 在 5s 内没领到请求');
    assert.ok(gotA, '第一条 /next 返回了 204（没有活）');
    assert.ok(gotB, '第二条 /next 返回了 204（没有活）');
    assert.notEqual(gotA.id, gotB.id);

    for (const got of [gotA, gotB]) {
      await extensionResult(got.id, true, { ok: true });
    }
    for (const c of calls) assert.equal((await c).status, 200);
  });

  console.log(`\n✓ bridge：${passed} 项全部通过`);
} finally {
  bridge.child.kill('SIGTERM');
}
