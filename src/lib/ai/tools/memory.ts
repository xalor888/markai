/** 长期记忆工具：记住、查询与遗忘记忆条目 */

import { addMemoryItem, deleteMemoryItem, getMemories, searchMemories } from '../memory';
import { z } from 'zod';

import type { ToolOutput } from './context';

const rememberSchema = z.object({
  content: z.string().min(1, '记忆内容不能为空'),
  category: z.enum(['preference', 'rule', 'habit', 'custom']).optional(),
});

export async function rememberTool(args: unknown): Promise<ToolOutput> {
  const { content, category } = rememberSchema.parse(args);
  const item = await addMemoryItem(content, category ?? 'preference');
  return {
    result: JSON.stringify({
      success: true,
      message: `已成功记录到长期记忆库`,
      item: {
        id: item.id,
        content: item.content,
        category: item.category,
      },
    }),
  };
}

const recallMemoriesSchema = z.object({
  query: z.string().optional(),
});

export async function recallMemoriesTool(args: unknown): Promise<ToolOutput> {
  const { query } = recallMemoriesSchema.parse(args);
  const all = await getMemories();
  const matched = query ? searchMemories(query, all) : all;
  return {
    result: JSON.stringify({
      total: matched.length,
      memories: matched.map((m) => ({
        id: m.id,
        category: m.category,
        content: m.content,
        enabled: m.enabled,
      })),
    }),
  };
}

const forgetMemorySchema = z.object({
  id: z.string().optional(),
  query: z.string().optional(),
});

export async function forgetMemoryTool(args: unknown): Promise<ToolOutput> {
  const { id, query } = forgetMemorySchema.parse(args);
  const all = await getMemories();
  let targetId: string | undefined = id;
  // query 命中多条时，必须把"还有几条"如实回给模型——否则它只会删第一条，
  // 然后向用户报告"已忘掉"，而其余几条仍在生效（用户下次收藏同站点书签时又会照旧）。
  const matched = !id && query ? searchMemories(query, all) : [];
  if (!targetId && query) {
    targetId = matched[0]?.id;
  }

  if (!targetId) {
    return {
      result: JSON.stringify({
        success: false,
        message: '未找到匹配的记忆项（请提供具体 id 或更准确的 query）',
      }),
    };
  }

  const target = all.find((m) => m.id === targetId);
  const ok = await deleteMemoryItem(targetId);
  const remaining = matched.filter((m) => m.id !== targetId);
  return {
    result: JSON.stringify({
      success: ok,
      deleted: target?.content ?? targetId,
      ...(remaining.length > 0
        ? {
            remainingCount: remaining.length,
            remainingIds: remaining.map((m) => m.id),
            remaining: remaining.map((m) => m.content),
            /*
             * 这句话是给**模型**看的：它得知道只删了一条，剩下几条还在。
             * 没有它时，用户说「把所有关于 GitHub 的记忆都忘掉」，
             * 模型删一条就汇报"已忘掉"——而其余几条下次照样生效。
             */
            note: `query「${query}」匹配到 ${matched.length} 条记忆，本次只删除了第 1 条，还有 ${remaining.length} 条仍然有效。请逐条调用 forget_memory（用上面给出的 remainingIds）把它们也删掉，或先向用户说明还有几条、问清楚是否全删。`,
          }
        : {}),
      message: ok
        ? `已从长期记忆库删除：「${target?.content ?? targetId}」${remaining.length > 0 ? `（另有 ${remaining.length} 条相似记忆仍有效）` : ''}`
        : `删除失败，记忆项不存在`,
    }),
  };
}
