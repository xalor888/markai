/**
 * 对外接口注册。
 *
 * 两个入口共用这份代码，但职责不同：
 *  · **background**：读配置 → 启动/停止轮询循环；配置变了自动重启；
 *  · **UI 页面**：什么都不启动，只保证模块可加载（功能开关据此显示"可用"）。
 *
 * 为什么必须区分：轮询循环每个上下文各跑一份的话，桥上的同一个请求会被
 * 侧边栏、完整页、设置页同时领走——虽然有 id 去重，但会白跑工具、还会互相
 * 抢 `/v1/result`。只让 Service Worker 跑是唯一正确的拓扑。
 */
import { EXTERNAL_STORAGE_KEY, type ExternalApiConfig } from '@/lib/features/external';
import { readExternalConfig } from './store';

/**
 * ── 为什么需要这个闹钟 ──
 *
 * MV3 的 Service Worker 有**硬性寿命**：空闲约 30 秒就会被回收，长轮询
 * 只能把在途的那一次请求延到结束，并不等于保活（Chrome 仍会在请求间隙回收）。
 * 一旦 SW 被回收，它内存里的轮询循环就没了，而**没有任何事件能把它叫回来**：
 * 桥上的 /v1/call 会一直排到 150 秒超时，用户看到的就是「桥活着、扩展也启用着，
 * 但每条命令都超时」。
 *
 * 唯一可靠的唤醒通道是 `chrome.alarms`：它由浏览器自己调度，到点会真的启动 SW
 * 并派发 onAlarm。周期用 Chrome 允许的最小值 0.5 分钟（Chrome 120+ 支持；
 * 更早的版本会被自动抬到 1 分钟，不会出错）。
 *
 * 代价是「桥上有活 → 扩展来领」的额外延迟最坏约 30 秒；对 CLI/MCP 这种
 * 一次一条的用法可以接受，而 150 秒超时被彻底消除。
 */
export const EXTERNAL_WAKE_ALARM = 'markai-external-wake';
/** Chrome 允许的最小闹钟周期（分钟） */
const WAKE_PERIOD_MINUTES = 0.5;

/**
 * 让闹钟的存在与「对外接口是否启用」保持一致。
 *
 * 只在必要时创建：已存在且周期正确就复用。反复 create 会把下一次触发时间
 * 一直往后推，闹钟等于永远不响（真实的坑）。
 */
export async function syncWakeAlarm(config: ExternalApiConfig | null): Promise<void> {
  try {
    if (!config?.enabled || !config.token) {
      await chrome.alarms.clear(EXTERNAL_WAKE_ALARM);
      return;
    }
    const existing = await chrome.alarms.get(EXTERNAL_WAKE_ALARM);
    if (existing && existing.periodInMinutes === WAKE_PERIOD_MINUTES) return;
    await chrome.alarms.create(EXTERNAL_WAKE_ALARM, { periodInMinutes: WAKE_PERIOD_MINUTES });
  } catch {
    // 没有 alarms 权限或测试环境：退化成「只在 SW 活着时轮询」，不影响其它功能
  }
}

/** 当前是否在 MV3 的 Service Worker 里（只有它该跑轮询） */
export function isServiceWorkerContext(): boolean {
  const g = globalThis as {
    ServiceWorkerGlobalScope?: { prototype: unknown };
    self?: unknown;
    document?: unknown;
  };
  const ctor = g.ServiceWorkerGlobalScope;
  if (!ctor) return false;
  // 有 document 就是普通页面，即使全局上有 ServiceWorkerGlobalScope 构造器
  if (g.document) return false;
  return g.self instanceof (ctor as unknown as new () => unknown);
}

/**
 * storage 监听是否已注册。
 * 每个 SW 生命周期内只注册一次；SW 被回收后重新加载，这个变量也随之重置，
 * 于是会重新注册 —— 这正是我们要的（监听 + 启动循环都要在每次 SW 启动时发生）。
 */
let storageListenerInstalled = false;

export function installExternalApi(): void {
  if (!isServiceWorkerContext()) return;

  /*
   * 这里**不能**用「装过一次就永久 no-op」的标记来控制是否启动轮询循环。
   *
   * MV3 的 Service Worker 会被 Chrome 随时回收；醒来后本函数会再跑一遍，
   * 但内存里的循环已经随旧 SW 消失了。若这里早退，循环就再也不会启动——
   * 表现为扩展「已启用」、桥也活着，却一条连接都不发（真实踩过：
   * 桥重启后 stats 永远超时，/health 的 pending 只增不减）。
   *
   * startExternalRuntime 自己是幂等的（先 stop 再起），
   * 所以每次 SW 启动都调用它是安全的。
   */
  /*
   * 只在 Service Worker 内才动态加载执行器 runtime。
   * UI 页面（设置页/侧栏/完整页）也会跑 installFeatures，但它们在上面
   * isServiceWorkerContext() 就已早退；若顶层静态 import runtime，打包器会把
   * 36 个工具执行器与 zod 一并塞进所有页面的预加载共享 chunk。
   * 预先发起 import 让 SW 冷启动少等一拍，监听器本身仍在顶层同步注册。
   */
  const runtimeModule = import('./runtime');

  void Promise.all([readExternalConfig(), runtimeModule]).then(([config, { startExternalRuntime }]) => {
    if (config?.enabled && config.token) startExternalRuntime(config);
    void syncWakeAlarm(config ?? null);
  });

  /*
   * 闹钟监听必须**同步注册在 SW 顶层**：Chrome 在 SW 启动后立即派发 onAlarm，
   * 若注册发生在某个 await 之后，事件可能早于监听器注册就被丢掉（那就等于没醒）。
   */
  try {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name !== EXTERNAL_WAKE_ALARM) return;
      void Promise.all([readExternalConfig(), runtimeModule]).then(([config, { startExternalRuntime }]) => {
        if (!config?.enabled || !config.token) {
          void syncWakeAlarm(null);
          return;
        }
        // 闹钟只负责把 SW 叫醒；轮询循环自身幂等，重复启动只会换掉旧的。
        startExternalRuntime(config);
        void syncWakeAlarm(config);
      });
    });
  } catch {
    // 没有 alarms 权限（或测试环境）就退化成「只在 SW 活着时轮询」，其它功能照常
  }

  /*
   * storage 监听只需要注册一次：addListener 是持久化的，
   * 它不会因为 SW 睡眠而丢失。用一个只在这个作用域内为真的标记避免重复注册
   * （重复注册不会报错，但会让同一个变更触发多次重启）。
   */
  if (storageListenerInstalled) return;
  storageListenerInstalled = true;

  // 设置页改了开关/端口/token：重启循环。不重启的话用户会看到"已启用"但请求永远不来。
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[EXTERNAL_STORAGE_KEY]) return;
      const prev = changes[EXTERNAL_STORAGE_KEY].oldValue as Partial<ExternalApiConfig> | undefined;
      const next = changes[EXTERNAL_STORAGE_KEY].newValue as Partial<ExternalApiConfig> | undefined;
      if (!next?.enabled || !next.token) {
        void runtimeModule.then((m) => m.stopExternalRuntime());
        void syncWakeAlarm(null);
        return;
      }
      // 仅 bridgePath 元数据更新时不必重启轮询循环
      if (
        prev &&
        prev.enabled === next.enabled &&
        prev.port === next.port &&
        prev.token === next.token &&
        prev.allowWrites === next.allowWrites
      ) {
        return;
      }
      void Promise.all([readExternalConfig(), runtimeModule]).then(([config, { startExternalRuntime }]) => {
        if (config) startExternalRuntime(config);
        void syncWakeAlarm(config ?? null);
      });
    });
  } catch {
    // 没有 storage 事件（测试环境）就只依赖启动时读一次
  }
}

/**
 * 仅供测试：复位 storage 监听标记，让下一次 installExternalApi 重新注册。
 * （循环本身由 stopExternalRuntime 停掉。）
 */
export function resetExternalInstallForTest(): void {
  void import('./runtime').then((m) => m.stopExternalRuntime());
}
