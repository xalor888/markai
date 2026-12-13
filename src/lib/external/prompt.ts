/**
 * ── 一键 AI 提示词生成（纯函数，中英双语） ──
 *
 * 目标：让用户在 MarkAI 设置页点一下「复制给 AI 的提示词」，粘贴给任意能执行命令的
 * AI Agent（Claude Code / Codex / Cursor 等），一次粘贴即可操作书签——
 * 不再要求用户分五步手抄 token、起桥、改 MCP JSON、装 Skill。
 *
 * 硬规则：
 *  1. 绝不输出占位符（`<TOKEN>`、`<PORT>`、`/path/to/...`、「请参考文档」）；
 *  2. 真实端口、真实 token、真实运行时脚本路径全部直接写入；
 *  3. 完整列出全部 11 个工具及权限分类（只读 / 写 / 删除只提议）；
 *  4. 首行给出可后台常驻且幂等的 `--ensure` 启动 + `curl /health` 就绪确认命令；
 *  5. 末尾给出 `stats` 只读自检闭环，粘过去立刻验证链路是否通畅；
 *  6. 安全边界只字不放宽：只监听 127.0.0.1、Bearer token、删除只提议、写操作需显式开启。
 */

import { EXTERNAL_TOOLS, type ExternalApiConfig, type ExternalTool } from '@/lib/features/external';
import { MIN_TOKEN_LENGTH } from './protocol';

declare const __MARKAI_BRIDGE_PATH__: string | undefined;
declare const __MARKAI_CLI_PATH__: string | undefined;

export type PromptLang = 'zh' | 'en';

export type ToolPermission = 'read' | 'write' | 'delete-proposal';

export interface ExternalToolDoc {
  name: ExternalTool;
  permission: ToolPermission;
  zh: string;
  en: string;
  exampleArgs: string;
}

/** 全部 11 个对外工具的完整中英说明（与 EXTERNAL_TOOLS 严格一一对应） */
export const EXTERNAL_TOOL_DOCS: readonly ExternalToolDoc[] = [
  {
    name: 'list_bookmarks',
    permission: 'read',
    zh: '列出指定文件夹或根目录下的书签与文件夹（参数：folderId 可选、limit 可选）',
    en: 'List bookmarks and folders under a folder or root (args: optional folderId, limit)',
    exampleArgs: '{"limit":50}',
  },
  {
    name: 'search_bookmarks',
    permission: 'read',
    zh: '按标题/URL 搜索书签（参数：query 必填，可选 limit、semantic）',
    en: 'Search bookmarks by title/URL (args: query, optional limit, semantic)',
    exampleArgs: '{"query":"react"}',
  },
  {
    name: 'get_folder_path',
    permission: 'read',
    zh: '查询书签或文件夹的完整层级路径（参数：id）',
    en: 'Resolve the full folder path of a bookmark or folder (args: id)',
    exampleArgs: '{"id":"10"}',
  },
  {
    name: 'list_all_folders',
    permission: 'read',
    zh: '列出所有文件夹以及每个根下的书签数量',
    en: 'List all folders and bookmark counts per root',
    exampleArgs: '{}',
  },
  {
    name: 'stats',
    permission: 'read',
    zh: '获取书签库统计（总数、文件夹数、各根目录统计；用于只读自检）',
    en: 'Get bookmark library statistics (totals, folders, per-root counts; used for read-only self-check)',
    exampleArgs: '{}',
  },
  {
    name: 'create_folder',
    permission: 'write',
    zh: '新建文件夹（参数：title，可选 parentId）',
    en: 'Create a folder (args: title, optional parentId)',
    exampleArgs: '{"title":"待读"}',
  },
  {
    name: 'create_bookmark',
    permission: 'write',
    zh: '新建书签（参数：title、url，可选 parentId）',
    en: 'Create a bookmark (args: title, url, optional parentId)',
    exampleArgs: '{"title":"Example","url":"https://example.com"}',
  },
  {
    name: 'move_bookmark',
    permission: 'write',
    zh: '移动书签或文件夹到目标文件夹（参数：id、parentId）',
    en: 'Move a bookmark or folder into a target folder (args: id, parentId)',
    exampleArgs: '{"id":"100","parentId":"10"}',
  },
  {
    name: 'rename_bookmark',
    permission: 'write',
    zh: '重命名书签或文件夹（参数：id、title）',
    en: 'Rename a bookmark or folder (args: id, title)',
    exampleArgs: '{"id":"100","title":"New Title"}',
  },
  {
    name: 'update_url',
    permission: 'write',
    zh: '修改书签 URL（参数：id、url）',
    en: 'Update a bookmark URL (args: id, url)',
    exampleArgs: '{"id":"100","url":"https://example.com"}',
  },
  {
    name: 'propose_deletions',
    permission: 'delete-proposal',
    zh: '提交删除提议（参数：items: [{bookmarkId, reason}]；绝不直接删除，仅进入 MarkAI 界面待用户确认）',
    en: 'Submit deletion proposals (args: items: [{bookmarkId, reason}]; NEVER deletes directly, queues for user confirmation in MarkAI UI)',
    exampleArgs: '{"items":[{"bookmarkId":"100","reason":"duplicate"}]}',
  },
] as const;

export interface ExternalPromptOptions {
  config: ExternalApiConfig;
  /** 覆盖桥脚本的真实路径（不传则优先读 config.bridgePath，其次构建时真实路径） */
  bridgePath?: string;
  /** 覆盖 CLI 脚本的真实路径（不传则由 bridgePath 同目录推导 markai.mjs） */
  cliPath?: string;
  /** 指定语言；省略时跟随当前界面语言 */
  lang?: PromptLang;
}

/** 探测当前界面语言：优先显式 locale，其次 chrome.i18n / html[lang] / navigator.language */
export function detectUiLanguage(locale?: string): PromptLang {
  const candidates: Array<string | undefined> = [locale];
  try {
    const chromeI18n = (globalThis as { chrome?: { i18n?: { getUILanguage?: () => string } } }).chrome?.i18n;
    if (chromeI18n?.getUILanguage) candidates.push(chromeI18n.getUILanguage());
  } catch {
    // 非扩展环境忽略
  }
  try {
    const docLang = (globalThis as { document?: { documentElement?: { lang?: string } } }).document
      ?.documentElement?.lang;
    if (docLang) candidates.push(docLang);
  } catch {
    // 非 DOM 环境忽略
  }
  try {
    const navLang = (globalThis as { navigator?: { language?: string } }).navigator?.language;
    if (navLang) candidates.push(navLang);
  } catch {
    // 忽略
  }
  for (const raw of candidates) {
    const norm = raw?.trim().toLowerCase();
    if (!norm) continue;
    if (norm.startsWith('en')) return 'en';
    if (norm.startsWith('zh')) return 'zh';
  }
  return 'zh';
}

/** 根据桥路径同目录推导 CLI 路径（保留 POSIX / 或 Windows \ 分隔符） */
export function deriveCliPath(bridgePath: string): string {
  const trimmed = bridgePath.trim();
  if (/markai-bridge\.mjs$/i.test(trimmed)) {
    return trimmed.replace(/markai-bridge\.mjs$/i, 'markai.mjs');
  }
  const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
  return `${trimmed.replace(/[\\/]+$/, '')}${sep}markai.mjs`;
}

/** 获取构建时注入的真实路径（仅在 WXT/Vite 构建产物中存在） */
export function buildTimeBridgePath(): string {
  try {
    if (typeof __MARKAI_BRIDGE_PATH__ === 'string' && __MARKAI_BRIDGE_PATH__.trim()) {
      return __MARKAI_BRIDGE_PATH__.trim();
    }
  } catch {
    // 未定义全局常量时忽略
  }
  return '';
}

export function buildTimeCliPath(): string {
  try {
    if (typeof __MARKAI_CLI_PATH__ === 'string' && __MARKAI_CLI_PATH__.trim()) {
      return __MARKAI_CLI_PATH__.trim();
    }
  } catch {
    // 未定义全局常量时忽略
  }
  return '';
}

/** 解析运行时真实脚本路径（不使用任何 /path/to/... 占位符） */
export function resolveRuntimePaths(
  config: Pick<ExternalApiConfig, 'bridgePath'>,
  override?: { bridgePath?: string; cliPath?: string },
): { bridgePath: string; cliPath: string } {
  const bridgePath =
    override?.bridgePath?.trim() ||
    config.bridgePath?.trim() ||
    buildTimeBridgePath() ||
    'tools/markai-bridge.mjs';
  const cliPath =
    override?.cliPath?.trim() ||
    (override?.bridgePath?.trim() || config.bridgePath?.trim()
      ? deriveCliPath(bridgePath)
      : buildTimeCliPath() || deriveCliPath(bridgePath));
  return { bridgePath, cliPath };
}

/** 对路径做轻量 shell 引用（包含空格时自动加双引号） */
function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  return `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
}

function assertValidPromptConfig(config: ExternalApiConfig): { port: number; token: string } {
  const token = config.token?.trim() ?? '';
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`token 未生成或长度不足 ${MIN_TOKEN_LENGTH} 字符，无法生成可用提示词`);
  }
  const port = Number(config.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口不合法：${config.port}`);
  }
  return { port, token };
}

function permTag(permission: ToolPermission, lang: PromptLang): string {
  if (lang === 'en') {
    if (permission === 'read') return 'read-only';
    if (permission === 'delete-proposal') return 'delete-proposal only';
    return 'write';
  }
  if (permission === 'read') return '只读';
  if (permission === 'delete-proposal') return '删除只提议';
  return '写操作';
}

function buildZhPrompt(
  config: ExternalApiConfig,
  port: number,
  token: string,
  bridgePath: string,
  cliPath: string,
): string {
  const qBridge = shellQuote(bridgePath);
  const qCli = shellQuote(cliPath);
  const baseUrl = `http://127.0.0.1:${port}`;
  const startCmd = `node ${qBridge} --ensure --token ${token} --port ${port} && curl -sf ${baseUrl}/health`;
  const selfCheckCmd = `node ${qCli} --token ${token} --port ${port} stats`;
  /** 桥脚本可能是相对路径（用户从 MarkAI 仓库里跑），也可能是绝对路径（从 Release 下载后跑） */
  const bridgeIsAbsolute = bridgePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(bridgePath);
  const locateHint = bridgeIsAbsolute
    ? ''
    : [
        '',
        `> 说明：上面用的是相对路径 \`${bridgePath}\`。它相对于 **MarkAI 仓库根目录**；`,
        '> 如果你不在该目录，请先 `cd` 过去，或从同版本的 GitHub Release 里下载',
        '> `markai-bridge.mjs` / `markai.mjs` 放到任意目录，再把下面命令里的路径换成绝对路径。',
      ].join('\n');
  const toolLines = EXTERNAL_TOOL_DOCS.map(
    (t) => `- ${t.name} [${permTag(t.permission, 'zh')}]：${t.zh}`,
  ).join('\n');
  const writeState = config.allowWrites
    ? '当前「允许写操作」已开启（新建、移动、重命名、改 URL 与提交删除提议均已授权；删除仍强制只提议）。'
    : '当前「允许写操作」未开启（仅允许 5 个只读工具；如需修改书签，请提示我在 MarkAI 设置页「对外接口」里打开「允许写操作」）。';

  return [
    `先跑这一条命令启动 MarkAI 本机桥并确认就绪（Chrome MV3 扩展无法自动拉起系统进程，--ensure 会让桥后台常驻且可安全重复执行）：`,
    startCmd,
    locateHint,
    '',
    `你现在可以通过 MarkAI 本机桥（${baseUrl}）操作我 Chrome 里的书签。`,
    '',
    '## 调用方式',
    `- 命令行调用（推荐）：直接使用 ${qCli}，例如：`,
    `  node ${qCli} --token ${token} --port ${port} stats`,
    `  node ${qCli} --token ${token} --port ${port} folders`,
    `  node ${qCli} --token ${token} --port ${port} search "react"`,
    `  node ${qCli} --token ${token} --port ${port} list --limit 50`,
    `  node ${qCli} --token ${token} --port ${port} path 10`,
    `  node ${qCli} --token ${token} --port ${port} propose-delete 100 --reason "重复链接"`,
    `  node ${qCli} --token ${token} --port ${port} call list_bookmarks '{"limit":20}'`,
    `- 或直接 HTTP 调用：curl -sf -X POST -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '{"tool":"stats","args":{}}' ${baseUrl}/v1/call`,
    '',
    `## 可用工具清单（共 ${EXTERNAL_TOOLS.length} 个）`,
    toolLines,
    '',
    '## 安全边界（必须遵守）',
    `- 只监听本机回环地址 127.0.0.1:${port}，不对外网暴露；每次 API 调用都必须带 Authorization: Bearer ${token}。`,
    `- ${writeState}`,
    '- 删除永远只提议、不直接执行：清理书签必须调用 propose_deletions（或 CLI 的 propose-delete），提交后明确告诉我「已在 MarkAI 里生成 N 条待确认删除」，绝不要声称「已删除」。',
    '- 所有调用都会写入 MarkAI 的本地审计日志，不要做无意义的批量探测。',
    '',
    '## 依赖前提',
    `- Chrome 浏览器必须处于打开状态，且 MarkAI 扩展正在运行。`,
    `- MarkAI 设置页 → 「对外接口」开关必须为已开启（端口 ${port}，token 与本提示词一致）。`,
    '',
    '## 失败排查',
    `- 桥没启动 / 连接被拒（ECONNREFUSED 或 curl ${baseUrl}/health 失败）：重新执行第一条 --ensure 启动命令，并确认端口 ${port} 未被其他程序占用。`,
    `- HTTP 401（token 不正确）：我在设置页轮换过 token 或旧桥用了旧 token；请停止旧桥进程并提醒我重新点「复制给 AI 的提示词」。`,
    `- 调用超时（扩展未响应）：Chrome 没开、MarkAI 扩展未启用或「对外接口」开关未打开；提醒我打开 Chrome 与 MarkAI 设置页确认端口为 ${port} 且开关已开启。`,
    '- HTTP 403（写操作未允许）：这是安全默认行为，不要重试绕过，直接请我在 MarkAI 设置页开启「允许写操作」。',
    '',
    '## 开始前先做只读自检',
    '在执行任何其他任务前，请先运行下面这条只读自检命令确认已经连上我的书签库，把返回的书签总数和文件夹数告诉我，然后再按我的要求操作：',
    selfCheckCmd,
  ].join('\n');
}

function buildEnPrompt(
  config: ExternalApiConfig,
  port: number,
  token: string,
  bridgePath: string,
  cliPath: string,
): string {
  const qBridge = shellQuote(bridgePath);
  const qCli = shellQuote(cliPath);
  const baseUrl = `http://127.0.0.1:${port}`;
  const startCmd = `node ${qBridge} --ensure --token ${token} --port ${port} && curl -sf ${baseUrl}/health`;
  const selfCheckCmd = `node ${qCli} --token ${token} --port ${port} stats`;
  /** the bridge script may be relative (MarkAI repo) or absolute (downloaded from a Release) */
  const bridgeIsAbsolute = bridgePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(bridgePath);
  const locateHint = bridgeIsAbsolute
    ? ''
    : [
        '',
        `> Note: the path above (\`${bridgePath}\`) is relative to the **MarkAI repo root**.`,
        '> If you are elsewhere, cd there first, or download `markai-bridge.mjs` / `markai.mjs`',
        '> from the matching GitHub Release into any directory and use its absolute path instead.',
      ].join('\n');
  const toolLines = EXTERNAL_TOOL_DOCS.map(
    (t) => `- ${t.name} [${permTag(t.permission, 'en')}]: ${t.en}`,
  ).join('\n');
  const writeState = config.allowWrites
    ? 'Write tools are currently ENABLED (create/move/rename/update_url and propose_deletions are allowed; deletions are still proposal-only).'
    : 'Write tools are currently DISABLED (only the 5 read-only tools are allowed; if changes are needed, ask me to enable "Allow writes" in MarkAI Settings -> External API).';

  return [
    `Run this command first to start and verify the local MarkAI bridge (Chrome MV3 extensions cannot auto-spawn OS processes; --ensure runs the bridge detached in the background and is safe to re-run):`,
    startCmd,
    locateHint,
    '',
    `You can now inspect and organize my Chrome bookmarks via the local MarkAI bridge at ${baseUrl}.`,
    '',
    '## How to Call Tools',
    `- CLI (recommended): run ${qCli} directly, for example:`,
    `  node ${qCli} --token ${token} --port ${port} stats`,
    `  node ${qCli} --token ${token} --port ${port} folders`,
    `  node ${qCli} --token ${token} --port ${port} search "react"`,
    `  node ${qCli} --token ${token} --port ${port} list --limit 50`,
    `  node ${qCli} --token ${token} --port ${port} path 10`,
    `  node ${qCli} --token ${token} --port ${port} propose-delete 100 --reason "duplicate"`,
    `  node ${qCli} --token ${token} --port ${port} call list_bookmarks '{"limit":20}'`,
    `- Direct HTTP: curl -sf -X POST -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '{"tool":"stats","args":{}}' ${baseUrl}/v1/call`,
    '',
    `## Available Tools (${EXTERNAL_TOOLS.length} total)`,
    toolLines,
    '',
    '## Security Boundaries (Strictly Enforced)',
    `- Loopback only: listens exclusively on 127.0.0.1:${port} (never 0.0.0.0). Every API call requires Authorization: Bearer ${token}.`,
    `- ${writeState}`,
    '- Deletions are ALWAYS proposal-only: use propose_deletions (or CLI propose-delete) to queue items for my confirmation in the MarkAI UI. Never claim bookmarks were deleted.',
    '- Every call is recorded in MarkAI local audit logs; avoid redundant probing.',
    '',
    '## Prerequisites',
    '- Chrome must be open with the MarkAI extension running.',
    `- MarkAI Settings -> External API must be enabled on port ${port} with this matching token.`,
    '',
    '## Troubleshooting',
    `- Bridge not running / connection refused (ECONNREFUSED or curl ${baseUrl}/health fails): re-run the first --ensure command and make sure port ${port} is free.`,
    '- HTTP 401 (invalid token): the token was rotated or an older bridge process is running with a stale token; stop the old bridge and ask me to copy a fresh prompt.',
    `- Request timeout (extension did not reply): Chrome is closed, MarkAI is inactive, or the External API toggle is off; ask me to verify MarkAI is open and enabled on port ${port}.`,
    '- HTTP 403 (writes forbidden): expected read-only protection; do not try to bypass it—ask me to turn on "Allow writes" in MarkAI Settings.',
    '',
    '## Read-Only Self-Check Before Proceeding',
    'Before doing anything else, run this read-only self-check to confirm connectivity and report the bookmark/folder counts to me first:',
    selfCheckCmd,
  ].join('\n');
}

/** 生成一段可直接粘贴给任意 AI Agent 的自然语言提示词（中英双语，零占位符） */
export function buildAgentPrompt(options: ExternalPromptOptions): string {
  const { port, token } = assertValidPromptConfig(options.config);
  const { bridgePath, cliPath } = resolveRuntimePaths(options.config, {
    bridgePath: options.bridgePath,
    cliPath: options.cliPath,
  });
  const lang = options.lang ?? detectUiLanguage();
  return lang === 'en'
    ? buildEnPrompt(options.config, port, token, bridgePath, cliPath)
    : buildZhPrompt(options.config, port, token, bridgePath, cliPath);
}

/** 脱敏展示用：把真实 token 替换成前 6 位 + 省略，便于日志/文档展示 */
export function redactPromptToken(prompt: string, token: string): string {
  if (!token || token.length < 10) return prompt;
  const masked = `${token.slice(0, 6)}…${token.slice(-4)}`;
  return prompt.split(token).join(masked);
}
