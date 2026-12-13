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
import { readExternalConfig, startExternalRuntime, stopExternalRuntime } from './runtime';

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
  void readExternalConfig().then((config) => {
    if (config?.enabled && config.token) startExternalRuntime(config);
  });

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
        stopExternalRuntime();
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
      void readExternalConfig().then((config) => {
        if (config) startExternalRuntime(config);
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
  stopExternalRuntime();
}
