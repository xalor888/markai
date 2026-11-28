/**
 * ── 聊天图片输入 的测试 ──
 *
 * 图片这一层最容易出的问题不是"显示不出来"，而是**悄悄发错**：
 *  · 图片只进了界面、没进请求体 → 模型答非所问，用户以为它"看不懂图"；
 *  · 图片被塞进 assistant/tool 消息 → OpenAI 兼容网关直接 400；
 *  · 历史每轮重发旧图 → 视觉 token 随轮数叠加，几轮就超窗口；
 *  · 没有文字时拼出空 content → 端点报"content 不能为空"。
 *
 * 运行：npx tsx tests/image-input.test.ts
 */
import assert from 'node:assert/strict';
import {
  CHAT_IMAGE_MAX_COUNT,
  IMAGE_ONLY_PROMPT,
  buildUserContent,
  contentImageCount,
  contentText,
  degradeImagesForRetry,
  imagePlaceholder,
  imagesOf,
  isImageOnlyContent,
  isVisionUnsupportedError,
  resolveVisionSupport,
  stripImagesFromContent,
  type ChatImage,
} from '../src/lib/ai/image-input';
import { normalizeVisionSupport } from '../src/lib/ai/types';
import { setActiveCatalog } from '../src/lib/models/runtime';
import { IMAGE_TOKEN_ESTIMATE, estimateRequestTokens } from '../src/lib/ai/agent';
import { dataUrlByteLength, fitWithin } from '../src/lib/ui/image-upload';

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

const img = (id: string, name = `${id}.png`): ChatImage => ({
  id,
  dataUrl: 'data:image/webp;base64,AAAA',
  name,
  width: 800,
  height: 600,
});

console.log('\n[P1] 内容拼装');

ok('没有图片时保持纯字符串（兼容旧端点与旧调用方）', () => {
  assert.equal(buildUserContent('你好'), '你好');
  assert.equal(buildUserContent('你好', []), '你好');
});

ok('有图片时是数组，文本在前、图片在后', () => {
  const content = buildUserContent('看看这张图', [img('a'), img('b')]);
  assert.ok(Array.isArray(content));
  assert.equal(content.length, 3);
  assert.deepEqual(content[0], { type: 'text', text: '看看这张图' });
  assert.equal(content[1]!.type, 'image_url');
  assert.equal(content[2]!.type, 'image_url');
  for (const part of content.slice(1)) {
    assert.ok(part.type === 'image_url' && part.image_url.url.startsWith('data:image/'));
    assert.equal(part.type === 'image_url' ? part.image_url.detail : '', 'auto');
  }
});

ok('只有图片没有文字时补一句明确任务，不产出空 content', () => {
  const content = buildUserContent('', [img('a')]);
  assert.ok(Array.isArray(content));
  assert.equal(content[0]!.type, 'text');
  assert.ok(content[0]!.type === 'text' && content[0]!.text.trim().length > 0);
  assert.equal(content.filter((p) => p.type === 'text').length, 1);
});

ok(`一轮最多 ${CHAT_IMAGE_MAX_COUNT} 张（常量被 UI 与提示共用）`, () => {
  assert.equal(CHAT_IMAGE_MAX_COUNT, 3);
});

console.log('\n[P2] 历史与重试');

ok('历史占位只保留文件名，不带 data URL', () => {
  const note = imagePlaceholder([img('a', '截图 1.png'), img('b', '截图 2.png')]);
  assert.match(note, /截图 1\.png/);
  assert.match(note, /截图 2\.png/);
  assert.doesNotMatch(note, /data:image/);
});

ok('imagesOf 容忍旧数据（缺失 / 半截对象 / 空 url）', () => {
  assert.deepEqual(imagesOf({}), []);
  assert.deepEqual(imagesOf({ images: [] }), []);
  assert.deepEqual(
    imagesOf({ images: [img('ok'), { id: 'bad', dataUrl: '' } as ChatImage] }).map((i) => i.id),
    ['ok'],
  );
});

console.log('\n[P3] token 估算');

ok('图片按固定值计入，不按 base64 长度（否则一张图就撑爆预算）', () => {
  const huge = { ...img('a'), dataUrl: `data:image/webp;base64,${'A'.repeat(200_000)}` };
  const withImage = estimateRequestTokens([
    { role: 'system', content: 'sys' },
    { role: 'user', content: buildUserContent('看图', [huge]) },
  ]);
  const textOnly = estimateRequestTokens([
    { role: 'system', content: 'sys' },
    { role: 'user', content: '看图' },
  ]);
  const delta = withImage - textOnly;
  assert.ok(delta >= IMAGE_TOKEN_ESTIMATE, `差值 ${delta} 应至少包含一次图片估值`);
  // 若按字符串长度估算，这个差值会是 5 万+；断言它远低于此
  assert.ok(delta < IMAGE_TOKEN_ESTIMATE + 100, `差值 ${delta} 不应随 base64 长度膨胀`);
});

ok('多张图片按张数线性计入', () => {
  const one = estimateRequestTokens([{ role: 'user', content: buildUserContent('x', [img('a')]) }]);
  const three = estimateRequestTokens([
    { role: 'user', content: buildUserContent('x', [img('a'), img('b'), img('c')]) },
  ]);
  assert.ok(three - one >= IMAGE_TOKEN_ESTIMATE * 2 - 50);
});

console.log('\n[P4] 压缩辅助');

ok('fitWithin 等比缩到长边内，不放大', () => {
  assert.deepEqual(fitWithin(2048, 1024, 1024), { width: 1024, height: 512 });
  assert.deepEqual(fitWithin(500, 300, 1024), { width: 500, height: 300 });
  assert.deepEqual(fitWithin(0, 0, 1024), { width: 1, height: 1 });
});

ok('dataUrlByteLength 按 base64 实际字节算（含填充）', () => {
  assert.equal(dataUrlByteLength('data:image/png;base64,AAAA'), 3);
  assert.equal(dataUrlByteLength('data:image/png;base64,AAA='), 2);
  assert.equal(dataUrlByteLength('data:image/png;base64,AA=='), 1);
  assert.equal(dataUrlByteLength('not-a-data-url'), 0);
});

console.log('\n[P5] 非视觉模型降级');

ok('只有 400 + 图片相关文案才判定为「模型不支持视觉」', () => {
  assert.equal(isVisionUnsupportedError(400, 'image_url is not supported by this model'), true);
  assert.equal(isVisionUnsupportedError(400, 'invalid content type: expected string'), true);
  assert.equal(isVisionUnsupportedError(400, 'multimodal input not supported'), true);
  assert.equal(isVisionUnsupportedError(400, 'content parts are not allowed'), true);
  // 状态码不对就不该去图重发：401 是 key、422 是语义、5xx 是服务端
  for (const status of [401, 403, 422, 429, 500, 503, undefined]) {
    assert.equal(isVisionUnsupportedError(status, 'image_url is not supported'), false, `status ${status}`);
  }
  // 400 但和图片无关：参数错、模型名错，去图解决不了
  assert.equal(isVisionUnsupportedError(400, 'model gpt-x does not exist'), false);
});

ok('contentText / contentImageCount 对三种形态都稳定', () => {
  assert.equal(contentText(null), '');
  assert.equal(contentText(undefined), '');
  assert.equal(contentText('纯文本'), '纯文本');
  assert.equal(contentText(buildUserContent('看图', [img('a')])), '看图');
  assert.equal(contentImageCount('纯文本'), 0);
  assert.equal(contentImageCount(null), 0);
  assert.equal(contentImageCount(buildUserContent('看图', [img('a'), img('b')])), 2);
});

ok('纯图消息被识别为「只有图片」（自动补的那句提示不算文字）', () => {
  const content = buildUserContent('', [img('a')]);
  assert.equal(contentText(content), IMAGE_ONLY_PROMPT);
  assert.equal(isImageOnlyContent(content), true);
  assert.equal(isImageOnlyContent(buildUserContent('帮我找类似的', [img('a')])), false);
  assert.equal(isImageOnlyContent('只有文字'), false);
});

ok('去图只留文字；纯图消息不留那句「请看这张图片」', () => {
  assert.deepEqual(stripImagesFromContent(buildUserContent('看图', [img('a')])), '看图');
  assert.equal(stripImagesFromContent(buildUserContent('', [img('a')])), null);
  assert.equal(stripImagesFromContent('纯文本'), '纯文本');
  assert.equal(stripImagesFromContent(null), null);
});

ok('没有图片的消息不触发降级（返回 null，不盲目重发）', () => {
  assert.equal(degradeImagesForRetry([{ role: 'user', content: '你好' }]), null);
  assert.equal(
    degradeImagesForRetry([
      { role: 'system', content: 'sys' },
      { role: 'user', content: '你好' },
    ]),
    null,
  );
});

ok('降级保留文字、去掉图片，并且不动非 user 消息', () => {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'assistant', content: '上一轮回答' },
    { role: 'user', content: buildUserContent('这张图里是什么', [img('a'), img('b')]) },
  ];
  const out = degradeImagesForRetry(messages);
  assert.ok(out);
  assert.equal(out.length, 3);
  assert.equal(out[0]!.content, 'sys');
  assert.equal(out[1]!.content, '上一轮回答');
  assert.equal(out[2]!.content, '这张图里是什么');
  assert.equal(contentImageCount(out[2]!.content), 0);
  // 原始数组不能被就地改写：调用方还要用它再试一次
  assert.equal(contentImageCount(messages[2]!.content), 2);
});

ok('历史里的纯图消息降级成占位文本，不产出空 content', () => {
  const out = degradeImagesForRetry([
    { role: 'user', content: buildUserContent('', [img('a')]) },
    { role: 'assistant', content: '看到了' },
    { role: 'user', content: buildUserContent('继续', [img('b')]) },
  ]);
  assert.ok(out);
  assert.equal(out[0]!.content, '[图片已省略]');
  assert.equal(out[2]!.content, '继续');
});

/* ── 视觉能力：用户声明 > 模型目录 > 未知 ── */

ok('非法/缺省的视觉配置一律回落 auto', () => {
  assert.equal(normalizeVisionSupport(undefined), 'auto');
  assert.equal(normalizeVisionSupport('yes'), 'auto');
  assert.equal(normalizeVisionSupport('supported'), 'supported');
  assert.equal(normalizeVisionSupport('unsupported'), 'unsupported');
});

ok('用户显式声明优先于模型目录', () => {
  setActiveCatalog({
    fetchedAt: 1,
    source: 'remote',
    providers: [
      {
        id: 'p',
        name: 'P',
        models: [
          {
            id: 'vision-model',
            providerId: 'p',
            name: 'V',
            description: null,
            contextLimit: 128000,
            outputLimit: null,
            reasoning: { supported: false, kind: null, efforts: [], field: null },
            toolCall: true,
            attachment: true,
            cost: null,
            updatedAt: null,
          },
        ],
      },
    ],
  });
  // 目录说支持，用户说不支持 → 听用户的（他可能知道网关关了多模态）
  assert.equal(resolveVisionSupport('unsupported', 'vision-model'), 'unsupported');
  // 目录说支持，用户没声明 → 按目录
  assert.equal(resolveVisionSupport('auto', 'vision-model'), 'supported');
  // 用户说支持，目录里根本没有这个模型 → 听用户的
  assert.equal(resolveVisionSupport('supported', 'unknown-model'), 'supported');
});

ok('目录查不到模型时返回 unknown，仍然带图去试（不臆断为不支持）', () => {
  setActiveCatalog(null);
  assert.equal(resolveVisionSupport(undefined, 'any-model'), 'unknown');
  assert.equal(resolveVisionSupport('auto', 'any-model'), 'unknown');
});

ok('目录说模型没有 attachment 时才判为不支持', () => {
  setActiveCatalog({
    fetchedAt: 1,
    source: 'remote',
    providers: [
      {
        id: 'p',
        name: 'P',
        models: [
          {
            id: 'text-only',
            providerId: 'p',
            name: 'T',
            description: null,
            contextLimit: 128000,
            outputLimit: null,
            reasoning: { supported: false, kind: null, efforts: [], field: null },
            toolCall: true,
            attachment: false,
            cost: null,
            updatedAt: null,
          },
        ],
      },
    ],
  });
  assert.equal(resolveVisionSupport('auto', 'text-only'), 'unsupported');
  // 大小写不敏感（用户手填模型名时很常见）
  assert.equal(resolveVisionSupport('auto', 'TEXT-ONLY'), 'unsupported');
  setActiveCatalog(null);
});

console.log(`\n✓ image-input 测试通过：${passed} 项`);
