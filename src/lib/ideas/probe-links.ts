/**
 * ── 断链检测：只回答"哪些书签打不开" ──
 *
 * 为什么单独一个模块而不是复用 `lib/ai/tools.ts` 的 `checkOneUrl`：
 *  · 那个函数是给 Agent 工具用的，判据偏"能不能连上"；
 *  · 清理面板要做的是**删除建议**，误判一条 403 的付费墙为死链，
 *    用户就会在确认列表里看到一条好链接。所以这里把"确定死了"和
 *    "这次没测出来"分开，只有前者计入 N。
 *
 * 判据（保守优先）：
 *  · 2xx / 3xx            → ok
 *  · 404 / 410 / 其他 4xx → dead（451 法律屏蔽也算用户打不开）
 *  · 401 / 403 / 429      → unknown（付费墙 / 反爬 / 限流，不是死链）
 *  · 5xx                  → unknown（服务端临时故障，重试可能就好）
 *  · 超时 / 连接失败       → dead（域名解析不了、连接被拒，用户确实打不开）
 *
 * fetch 可注入：测试不需要真网络；并发池保证不会一次性打满几百个请求。
 */

export interface ProbeItem {
  id: string;
  url: string;
}

export interface BrokenProbeResult {
  /** 参与检测的 http(s) 链接数（非 http(s) 直接跳过，不判死） */
  total: number;
  /** 已完成的检测数（取消时小于 total） */
  checked: number;
  /** 确定打不开的数量 */
  dead: number;
  /** 死链对应的书签 id，顺序与输入一致 */
  sampleIds: string[];
  /** 这次没测出结论的数量（403 / 5xx / 限流），不计入死链 */
  unknown: number;
  /** 因为上限被截断：只检测了前 maxUrls 条 */
  truncated: boolean;
  cancelled: boolean;
}

export interface ProbeOptions {
  /** 单次检测上限：几千条书签全量探测要几分钟，面板里给出可完成的量 */
  maxUrls?: number;
  concurrency?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  fetchImpl?: typeof fetch;
}

export const PROBE_DEFAULT_MAX = 800;
export const PROBE_DEFAULT_CONCURRENCY = 8;
export const PROBE_DEFAULT_TIMEOUT_MS = 6_000;

type Verdict = 'ok' | 'dead' | 'unknown' | 'skipped';

async function probeOne(
  raw: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Verdict> {
  let url: string;
  try {
    url = new URL(raw).toString();
  } catch {
    return 'skipped';
  }
  if (!/^https?:/i.test(url)) return 'skipped';

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res = await fetchImpl(url, { method: 'HEAD', redirect: 'follow', signal: ctrl.signal });
    // 有些站点不支持 HEAD：405/501 时补一次 GET，否则会把正常页面判成死链
    if (res.status === 405 || res.status === 501) {
      res = await fetchImpl(url, { method: 'GET', redirect: 'follow', signal: ctrl.signal });
    }
    const code = res.status;
    if (code >= 200 && code < 400) return 'ok';
    if (code === 401 || code === 403 || code === 429) return 'unknown';
    if (code >= 500) return 'unknown';
    return 'dead';
  } catch {
    // 超时或连接失败：用户点开也打不开，按死链处理
    return 'dead';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function probeBrokenLinks(
  items: ProbeItem[],
  opts: ProbeOptions = {},
): Promise<BrokenProbeResult> {
  const maxUrls = Math.max(1, opts.maxUrls ?? PROBE_DEFAULT_MAX);
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? PROBE_DEFAULT_CONCURRENCY, 32));
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? PROBE_DEFAULT_TIMEOUT_MS);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;

  const httpItems = items.filter((it) => /^https?:\/\//i.test(it.url.trim()));
  const target = httpItems.slice(0, maxUrls);
  const truncated = httpItems.length > target.length;

  if (!target.length) {
    return { total: 0, checked: 0, dead: 0, sampleIds: [], unknown: 0, truncated, cancelled: false };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      total: target.length,
      checked: 0,
      dead: 0,
      sampleIds: [],
      unknown: target.length,
      truncated,
      cancelled: false,
    };
  }

  const verdicts: Verdict[] = new Array(target.length);
  let cursor = 0;
  let checked = 0;
  let cancelled = false;

  const workers = Array.from({ length: Math.min(concurrency, target.length) }, async () => {
    while (true) {
      if (opts.signal?.aborted) {
        cancelled = true;
        return;
      }
      const i = cursor++;
      if (i >= target.length) return;
      verdicts[i] = await probeOne(target[i]!.url, timeoutMs, fetchImpl, opts.signal);
      checked++;
      opts.onProgress?.(checked, target.length);
    }
  });
  await Promise.all(workers);

  const sampleIds: string[] = [];
  let dead = 0;
  let unknown = 0;
  for (let i = 0; i < target.length; i++) {
    const v = verdicts[i];
    if (v === 'dead') {
      dead++;
      sampleIds.push(target[i]!.id);
    } else if (v === 'unknown' || v === undefined) {
      unknown++;
    }
  }
  return { total: target.length, checked, dead, sampleIds, unknown, truncated, cancelled };
}
