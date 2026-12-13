import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

/**
 * 把 tools/ 下的桥脚本同步进 public/tools/，构建时随扩展一起打包。
 *
 * 为什么要打包进扩展：MV3 无法自己拉起系统进程，唯一能操作书签的通道是本机桥；
 * 用户装完扩展后如果手里没有 `markai-bridge.mjs`，提示词里的第一条命令就没法跑。
 *
 * 为什么用复制而不是提交一份副本到 public/：两份文件迟早分叉——
 * 改了 tools/ 却忘了同步 public/，发布出去的就是旧脚本。这里每次构建前强制覆盖。
 */
async function syncBridgeScripts() {
  const from = join(process.cwd(), 'tools');
  const to = join(process.cwd(), 'public', 'tools');
  await mkdir(to, { recursive: true });
  for (const name of ['markai-bridge.mjs', 'markai.mjs', 'install-skill.mjs']) {
    await cp(join(from, name), join(to, name));
  }
}

// ── MarkAI 智能书签 Agent：WXT 配置 ──
export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  hooks: {
    'build:before': syncBridgeScripts,
  },
  manifest: {
    name: 'MarkAI',
    description: '浏览器书签管理扩展：用对话整理分类、排查重复与失效链接，删除前逐条确认。',
    // 固定扩展 ID（公钥，base64 无换行）。
    //
    // 为什么必须有：Chrome 派生的扩展 ID 默认依赖**加载目录的绝对路径**——没有 key 时
    // 它对路径做 SHA-256 取前 128 bit。而 chrome.storage.local 是**按扩展 ID 隔离**的，
    // 所以每次把新版 zip 解压到新目录加载 → 路径变 → ID 变 → API Key / 模型 / 主题 /
    // 对话记录全都读不到，用户表现为"每次更新都要重新填一遍配置"。
    //
    // 有了 key，ID 由公钥派生，恒为 ojlfhclcoecgjbgklbjcbcfbjjjlhjhd，与目录无关。
    // 公钥可以公开（它就是放进 zip 的东西），**私钥 .keys/markai.pem 已被 .gitignore
    // 排除、绝不提交**；将来若上 Chrome Web Store，商店会分配自己的 ID，届时删掉此字段。
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA3TNHgP/OL3lqvdwJtL3B0lTr5/8nXIa40wuUhuTAHCWAXU5KiPpXL+PqpYjbRLRFt2bvuHIDj2mlI+2kdIreMlfTEpAKzOiloTJ2rFf2sap+ZQth8uASTY0eX0+Ln7+wi3NHk5wI1TaFx8gFdRiXEPqSwdtkx7sWMBgtT2sdTFjrZ/BOlBDmvt+NHW+0Hb5A4j87FfJXdIYF7L2V5MpVRy0DK/DxmS3jzwxInBqbABE19l7CeeI81VBjKR+wDFQPI/516E55SjeBxpc2Tfm2ZshdGYVtaD3ax5AXE+swC2+D7doGsO2uMZOYi2eGasK6mzVgbgQ14uEfLr8t7ndSQwIDAQAB',
    // alarms：MV3 的 Service Worker 空闲约 30 秒就被回收，长轮询无法保活。
    // 没有它，对外接口在 SW 睡着后**没有任何唤醒路径**，桥上的调用只能干等到超时。
    permissions: ['bookmarks', 'storage', 'tabs', 'tabGroups', 'contextMenus', 'sidePanel', 'alarms'],
    // <all_urls>：兼容任意自定义 Base URL（OpenAI / DeepSeek / Moonshot / 本地 Ollama / 代理）
    host_permissions: ['<all_urls>'],
    action: {
      default_title: 'MarkAI 书签管理',
    },
    // 设置页打开方式由 entrypoint 的 options.html meta 标签配置（openInTab: true）
    side_panel: {
      default_path: 'sidepanel.html',
    },
    // 全局快捷键：Ctrl+Shift+M 打开侧边栏
    commands: {
      'open-markai': {
        suggested_key: { default: 'Ctrl+Shift+M', mac: 'MacCtrl+Shift+M' },
        description: '打开 MarkAI 侧边栏',
      },
    },
  },
  vite: () => ({
    plugins: [tailwindcss()],
    define: {
      // 只注入仓库内相对路径，绝不注入构建机的绝对路径。
      // 发布包由 CI runner 构建，若写成 join(process.cwd(), …)，
      // 产物里就会烙进 /home/runner/work/… 这种用户机器上不存在的路径，
      // 设置页「复制给 AI 的提示词」粘出去第一步就 ENOENT。
      // 需要绝对路径时由用户在设置页填 bridgePath（优先级更高）。
      __MARKAI_BRIDGE_PATH__: JSON.stringify('tools/markai-bridge.mjs'),
      __MARKAI_CLI_PATH__: JSON.stringify('tools/markai.mjs'),
    },
  }),
});
