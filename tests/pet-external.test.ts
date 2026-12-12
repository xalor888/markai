/**
 * ── 宠物精简边界 + 对外接口的测试 ──
 *
 * 覆盖两条线：
 *  · 宠物：移除「制作宠物」后，设置收口到少量开关/尺寸，旧版遗留 design 字段静默忽略不崩；
 *  · 对外接口：安全边界是"拒绝"而不是"报错"，工具清单只含书签工具，不留宠物半截接口。
 *
 * 运行：npx tsx tests/pet-external.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PET_DEFAULT_SETTINGS,
  PET_SIZES,
  PET_STORAGE_KEY,
  pickPetSettings,
  usePetStore,
} from '../src/stores/petStore';
import { EXPRESSIONS } from '../src/lib/pet/mood';
import { PET_BODY_PATH, PET_MOUTHS, PET_PALETTES } from '../src/lib/pet/geometry';
import {
  MAX_ARGS_BYTES,
  MIN_TOKEN_LENGTH,
  authorize,
  byteLength,
  generateToken,
  isExternalTool,
  isReadTool,
  normalizeRequest,
  safeEqual,
  toolManifest,
} from '../src/lib/external/protocol';
import { EXTERNAL_API_DEFAULT, EXTERNAL_TOOLS, type ExternalApiConfig } from '../src/lib/features/external';
import {
  EXTERNAL_TOOL_DOCS,
  buildAgentPrompt,
  deriveCliPath,
  detectUiLanguage,
  redactPromptToken,
} from '../src/lib/external/prompt';
import { enqueueExternalDeletions } from '../src/lib/external/runtime';
import type { DeletionProposal } from '../src/lib/ai/types';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel: string) => readFileSync(resolve(ROOT, 'src', rel), 'utf8');

let passed = 0;
function ok(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    console.error(`  ✘ ${name}`);
    throw e;
  }
}
async function okA(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    console.error(`  ✘ ${name}`);
    throw e;
  }
}

/* ── 最小 storage 替身：只实现被用到的 get/set ── */
const storage: Record<string, unknown> = {};
(globalThis as Record<string, unknown>).chrome = {
  storage: {
    local: {
      get: async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) if (k in storage) out[k] = storage[k];
        return out;
      },
      set: async (obj: Record<string, unknown>) => {
        Object.assign(storage, obj);
      },
      remove: async (key: string) => {
        delete storage[key];
      },
    },
  },
};

const CONFIG: ExternalApiConfig = {
  enabled: true,
  port: 8787,
  token: 'a'.repeat(MIN_TOKEN_LENGTH),
  allowWrites: false,
};

const req = (tool: string, args: Record<string, unknown> = {}) => ({ id: 'r1', tool, args });

async function main() {
  console.log('\n[P1] 宠物设置与制作功能移除守卫');
  {
    ok('空值与非法输入返回空补丁，默认配置不含 design 字段', () => {
      assert.deepEqual(pickPetSettings(null), {});
      assert.deepEqual(pickPetSettings('nope'), {});
      assert.deepEqual(pickPetSettings({}), {});
      assert.equal('design' in PET_DEFAULT_SETTINGS, false);
      assert.deepEqual(Object.keys(PET_DEFAULT_SETTINGS).sort(), ['chatter', 'enabled', 'follow', 'size']);
    });

    ok('非法尺寸与非布尔值被过滤，合法值保留', () => {
      const a = pickPetSettings({ size: 999, enabled: 'yes', follow: 1, chatter: false });
      assert.equal(a.size, undefined);
      assert.equal(a.enabled, undefined);
      assert.equal(a.follow, undefined);
      assert.equal(a.chatter, false);
      const b = pickPetSettings({ size: 72, enabled: false, follow: false, chatter: true });
      assert.deepEqual(b, { size: 72, enabled: false, follow: false, chatter: true });
    });

    await okA('旧版 storage 含遗留 design 字段时 load 静默忽略且不崩溃', async () => {
      storage[PET_STORAGE_KEY] = {
        enabled: true,
        size: 48,
        follow: false,
        chatter: true,
        design: { species: 'ghost', palette: 'plum', accessory: 'crown', name: '旧名' },
      };
      await usePetStore.getState().load();
      assert.equal(usePetStore.getState().size, 48);
      assert.equal(usePetStore.getState().follow, false);
      assert.equal('design' in usePetStore.getState(), false);
    });

    await okA('update 只落盘精简后的 4 个字段，不写回 design', async () => {
      await usePetStore.getState().update({ size: 56, follow: true, enabled: true, chatter: true });
      const saved = storage[PET_STORAGE_KEY] as Record<string, unknown>;
      assert.deepEqual(Object.keys(saved).sort(), ['chatter', 'enabled', 'follow', 'size']);
    });

    ok('顶栏更多菜单与工作区不再包含「制作宠物」入口与 PetStudio', () => {
      const menu = readSrc('components/workspace/more-menu.tsx');
      const ws = readSrc('components/workspace/workspace.tsx');
      assert.doesNotMatch(menu, /制作宠物|pet-studio-entry|onPetStudio/);
      assert.doesNotMatch(ws, /PetStudio|openPetStudio|petStudioStore/);
    });

    ok('设置页宠物分区收口到少量开关与尺寸，不再出现「制作宠物」按钮', () => {
      const settings = readSrc('components/options/pet-settings.tsx');
      assert.doesNotMatch(settings, /制作宠物|openPetStudio|pet-settings-studio/);
      assert.match(settings, /显示宠物/);
      assert.match(settings, /眼珠跟随指针/);
      assert.match(settings, /PET_SIZES/);
    });

    ok('制作宠物相关组件、store 与造型库文件均已移除', () => {
      assert.equal(existsSync(resolve(ROOT, 'src/components/pet/pet-studio.tsx')), false);
      assert.equal(existsSync(resolve(ROOT, 'src/stores/petStudioStore.ts')), false);
      assert.equal(existsSync(resolve(ROOT, 'src/lib/pet/design.ts')), false);
    });
  }

  console.log('\n[P2] 宠物内联 SVG 几何与对外接口边界');
  {
    ok('身体路径为闭合内联 SVG 路径', () => {
      assert.ok(PET_BODY_PATH.length > 40, '身体路径过短');
      assert.match(PET_BODY_PATH, /^M /, '身体路径必须以 M 开头');
      assert.match(PET_BODY_PATH, /Z$/, '身体路径必须闭合');
    });

    ok('每种真实状态的嘴形都有路径定义，尺寸档位非空', () => {
      assert.deepEqual(PET_SIZES, [48, 56, 72]);
      for (const expr of Object.values(EXPRESSIONS)) {
        assert.ok(PET_MOUTHS[expr.mouth].length > 0, `缺少嘴形路径：${expr.mouth}`);
      }
    });

    ok('深浅两套配色板完整且区分底色', () => {
      for (const p of [PET_PALETTES.light, PET_PALETTES.dark]) {
        assert.match(p.bodyTop, /^#[0-9a-f]{6}$/i);
        assert.match(p.bodyBottom, /^#[0-9a-f]{6}$/i);
        assert.match(p.eye, /^#[0-9a-f]{6}$/i);
      }
      assert.notEqual(PET_PALETTES.light.bodyTop, PET_PALETTES.dark.bodyTop);
    });

    ok('对外接口仅暴露书签工具，不包含宠物造型读写半截接口', () => {
      const names = toolManifest().map((t) => t.name);
      assert.equal(names.some((n) => /pet/i.test(n)), false, '对外接口不该包含宠物工具');
      assert.equal(authorize(CONFIG, CONFIG.token, req('get_pet_design')).code, 'bad_request');
      assert.equal(authorize(CONFIG, CONFIG.token, req('set_pet_design')).code, 'bad_request');
    });
  }

  console.log('\n[E1] 对外接口：token 与鉴权');
  {
    ok('safeEqual：相等为真，长度/内容不同为假', () => {
      assert.equal(safeEqual('abcdef', 'abcdef'), true);
      assert.equal(safeEqual('abcdef', 'abcdeg'), false);
      assert.equal(safeEqual('abc', 'abcd'), false);
      assert.equal(safeEqual('', ''), true);
    });

    ok('generateToken 足够长且每次不同', () => {
      const a = generateToken();
      const b = generateToken();
      assert.equal(a.length, 48);
      assert.match(a, /^[0-9a-f]+$/);
      assert.notEqual(a, b);
    });

    ok('未启用时一律拒绝，且不透露工具是否存在', () => {
      const v = authorize({ ...CONFIG, enabled: false }, CONFIG.token, req('list_bookmarks'));
      assert.equal(v.ok, false);
      assert.equal(v.code, 'forbidden');
    });

    ok('token 缺失/过短/错误都被拒绝', () => {
      assert.equal(authorize(CONFIG, null, req('stats')).code, 'unauthorized');
      assert.equal(authorize(CONFIG, 'x', req('stats')).code, 'unauthorized');
      assert.equal(authorize({ ...CONFIG, token: 'short' }, 'short', req('stats')).code, 'forbidden');
    });

    ok('正确 token + 只读工具通过', () => {
      assert.equal(authorize(CONFIG, CONFIG.token, req('list_bookmarks')).ok, true);
    });

    ok('未知工具被拒绝', () => {
      assert.equal(authorize(CONFIG, CONFIG.token, req('rm_rf')).code, 'bad_request');
    });

    ok('未允许写操作时，写工具被拒绝', () => {
      for (const tool of ['create_folder', 'move_bookmark', 'rename_bookmark', 'propose_deletions']) {
        const v = authorize(CONFIG, CONFIG.token, req(tool));
        assert.equal(v.ok, false, `${tool} 不该通过`);
        assert.equal(v.code, 'forbidden');
      }
    });

    ok('允许写操作后，写工具通过；删除提议也只是"工具"', () => {
      const writable = { ...CONFIG, allowWrites: true };
      assert.equal(authorize(writable, CONFIG.token, req('create_folder')).ok, true);
      assert.equal(authorize(writable, CONFIG.token, req('propose_deletions')).ok, true);
    });

    ok('args 不是对象/过大都被拒绝', () => {
      const bad = { id: 'x', tool: 'stats', args: [] as unknown as Record<string, unknown> };
      assert.equal(authorize(CONFIG, CONFIG.token, bad).code, 'bad_request');
      const huge = { id: 'x', tool: 'stats', args: { blob: 'x'.repeat(MAX_ARGS_BYTES) } };
      assert.equal(authorize(CONFIG, CONFIG.token, huge).code, 'bad_request');
    });

    ok('读工具集合与工具清单一致', () => {
      const manifest = toolManifest();
      assert.equal(manifest.length, 11);
      for (const t of manifest) assert.equal(t.readOnly, isReadTool(t.name));
      assert.equal(isExternalTool('stats'), true);
      assert.equal(isExternalTool('drop_database'), false);
    });
  }

  console.log('\n[E2] 对外接口：请求外壳与字节估算');
  {
    ok('缺少 id/tool 的请求被拒绝', () => {
      assert.equal(normalizeRequest({ tool: 'stats' }), null);
      assert.equal(normalizeRequest({ id: 'x' }), null);
      assert.equal(normalizeRequest(null), null);
    });

    ok('合法请求被规范化，缺省 args 变成空对象', () => {
      const r = normalizeRequest({ id: ' a ', tool: ' stats ', client: 'codex' });
      assert.deepEqual(r, { id: 'a', tool: 'stats', args: {}, client: 'codex' });
    });

    ok('args 是数组时退化成空对象（不把数组当对象传下去）', () => {
      const r = normalizeRequest({ id: 'a', tool: 'stats', args: [1, 2] });
      assert.deepEqual(r?.args, {});
    });

    ok('byteLength：ASCII / 中文 / 代理对各按正确字节数计', () => {
      assert.equal(byteLength('abc'), 3);
      assert.equal(byteLength('中'), 3);
      assert.equal(byteLength('😀'), 4);
    });
  }

  console.log('\n[E3] 外部删除提议：合并进待确认队列');
  {
    const mk = (bookmarkId: string, status: DeletionProposal['status'] = 'pending'): DeletionProposal => ({
      id: `p-${bookmarkId}`,
      bookmarkId,
      title: `t-${bookmarkId}`,
      reason: '外部提议',
      status,
      createdAt: 1,
    });

    await okA('首次提议写入，返回新增条数', async () => {
      storage['markai.ai'] = { conversations: [], activeId: null, pendingDeletions: [] };
      const n = await enqueueExternalDeletions([mk('1'), mk('2')]);
      assert.equal(n, 2);
      const saved = storage['markai.ai'] as { pendingDeletions: DeletionProposal[] };
      assert.equal(saved.pendingDeletions.length, 2);
    });

    await okA('重复提议不重复入列', async () => {
      const n = await enqueueExternalDeletions([mk('1')]);
      assert.equal(n, 0);
      const saved = storage['markai.ai'] as { pendingDeletions: DeletionProposal[] };
      assert.equal(saved.pendingDeletions.length, 2);
    });

    await okA('已执行/已放弃的项不被外部提议复活', async () => {
      storage['markai.ai'] = {
        conversations: [],
        activeId: null,
        pendingDeletions: [mk('9', 'executed')],
      };
      const n = await enqueueExternalDeletions([mk('9')]);
      assert.equal(n, 0);
      const saved = storage['markai.ai'] as { pendingDeletions: DeletionProposal[] };
      assert.equal(saved.pendingDeletions[0]?.status, 'executed');
    });

    await okA('空数组不写 storage', async () => {
      const before = JSON.stringify(storage['markai.ai']);
      assert.equal(await enqueueExternalDeletions([]), 0);
      assert.equal(JSON.stringify(storage['markai.ai']), before);
    });
  }

  console.log('\n[E4] 一键 AI 提示词：真实端口/token/全 11 工具/零占位符/自检/中英双语');
  {
    const realToken = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a59687';
    const realPort = 9123;
    const realBridge = '/Users/alice/markai/tools/markai-bridge.mjs';
    const realCli = '/Users/alice/markai/tools/markai.mjs';
    const cfg: ExternalApiConfig = {
      enabled: true,
      port: realPort,
      token: realToken,
      allowWrites: false,
      bridgePath: realBridge,
    };

    const PLACEHOLDER_RE = /<TOKEN>|<PORT>|\/path\/to\/|<[A-Za-z_\u4e00-\u9fff-]+>|请参考文档|see\s+docs|refer\s+to\s+doc/i;

    ok('工具说明与 EXTERNAL_TOOLS 11 个工具严格一一对应', () => {
      assert.equal(EXTERNAL_TOOL_DOCS.length, 11);
      assert.deepEqual(
        EXTERNAL_TOOL_DOCS.map((d) => d.name),
        [...EXTERNAL_TOOLS],
      );
      assert.equal(
        EXTERNAL_TOOL_DOCS.find((d) => d.name === 'propose_deletions')?.permission,
        'delete-proposal',
      );
    });

    ok('中文提示词：含真实端口、真实 token、真实路径、全 11 工具、只读自检，零占位符', () => {
      const zh = buildAgentPrompt({ config: cfg, lang: 'zh' });
      assert.ok(zh.includes(String(realPort)), '缺少真实端口');
      assert.ok(zh.includes(realToken), '缺少真实 token');
      assert.ok(zh.includes(realBridge), '缺少真实桥路径');
      assert.ok(zh.includes(realCli), '缺少真实 CLI 路径');
      for (const tool of EXTERNAL_TOOLS) {
        assert.ok(zh.includes(tool), `中文提示词缺少工具：${tool}`);
      }
      assert.doesNotMatch(zh, PLACEHOLDER_RE, '中文提示词存在占位符或引导查文档的残留');
      // 首行启动 + /health 就绪确认
      const firstLines = zh.split('\n').slice(0, 3).join('\n');
      assert.ok(firstLines.includes('--ensure'), '开头应使用 --ensure 启动命令');
      assert.ok(firstLines.includes(`/health`), '开头应包含 /health 就绪确认');
      // 权限分类 + 安全边界 + 前提 + 排查
      assert.ok(zh.includes('127.0.0.1:9123'));
      assert.ok(zh.includes('只读') && zh.includes('写操作') && zh.includes('删除只提议'));
      assert.ok(zh.includes('401') && zh.includes('超时'));
      // 末尾只读自检（stats）
      const tail = zh.split('\n').slice(-5).join('\n');
      assert.ok(tail.includes(`${realCli} --token ${realToken} --port ${realPort} stats`), '末尾应包含 stats 只读自检');
    });

    ok('英文提示词：含真实端口、真实 token、真实路径、全 11 工具、只读自检，零占位符', () => {
      const en = buildAgentPrompt({ config: { ...cfg, allowWrites: true }, lang: 'en' });
      assert.ok(en.includes(String(realPort)), 'missing real port');
      assert.ok(en.includes(realToken), 'missing real token');
      assert.ok(en.includes(realBridge), 'missing real bridge path');
      assert.ok(en.includes(realCli), 'missing real CLI path');
      for (const tool of EXTERNAL_TOOLS) {
        assert.ok(en.includes(tool), `English prompt missing tool: ${tool}`);
      }
      assert.doesNotMatch(en, PLACEHOLDER_RE, 'English prompt contains placeholder residue');
      const firstLines = en.split('\n').slice(0, 3).join('\n');
      assert.ok(firstLines.includes('--ensure'), 'top command must include --ensure');
      assert.ok(firstLines.includes('/health'), 'top command must verify /health');
      assert.ok(en.includes('read-only') && en.includes('write') && en.includes('delete-proposal only'));
      assert.ok(en.includes('Write tools are currently ENABLED'));
      assert.ok(en.includes('127.0.0.1:9123') && en.includes('401') && en.includes('timeout'));
      const tail = en.split('\n').slice(-5).join('\n');
      assert.ok(tail.includes(`${realCli} --token ${realToken} --port ${realPort} stats`), 'tail must include stats self-check');
    });

    ok('包含空格的真实路径自动安全加引号，且推导 CLI 路径正确', () => {
      const spaced = '/Users/alice/My Projects/markai/tools/markai-bridge.mjs';
      assert.equal(deriveCliPath(spaced), '/Users/alice/My Projects/markai/tools/markai.mjs');
      const zh = buildAgentPrompt({ config: { ...cfg, bridgePath: spaced }, lang: 'zh' });
      assert.ok(zh.includes(`node "${spaced}" --ensure`));
      assert.ok(zh.includes(`node "/Users/alice/My Projects/markai/tools/markai.mjs"`));
    });

    ok('缺少或过短 token 时拒绝生成（绝不回退成 <TOKEN> 占位符）', () => {
      assert.throws(() => buildAgentPrompt({ config: { ...cfg, token: '' }, lang: 'zh' }));
      assert.throws(() => buildAgentPrompt({ config: { ...cfg, token: 'short' }, lang: 'en' }));
    });

    ok('语言探测跟随界面语言，脱敏工具不泄露完整 token', () => {
      assert.equal(detectUiLanguage('zh-CN'), 'zh');
      assert.equal(detectUiLanguage('zh-TW'), 'zh');
      assert.equal(detectUiLanguage('en-US'), 'en');
      assert.equal(detectUiLanguage('en'), 'en');
      const zh = buildAgentPrompt({ config: cfg, lang: 'zh' });
      const redacted = redactPromptToken(zh, realToken);
      assert.equal(redacted.includes(realToken), false);
      assert.ok(redacted.includes(`${realToken.slice(0, 6)}…${realToken.slice(-4)}`));
    });
  }

  console.log(`\n✓ pet-external：${passed} 项全部通过`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
