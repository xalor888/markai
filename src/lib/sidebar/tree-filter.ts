/**
 * ── 书签树可见节点展平、过滤与渲染上限计算（纯函数，可单测） ──
 *
 * 为什么要从 bookmark-tree.tsx 抽出来：
 * 1. 旧的树内过滤在走根文件夹时先判 `selfMatch || chainMatched`，不命中就直接 `continue`——
 *    三个根文件夹标题是「书签栏 / 其他书签 / 移动设备」，搜任何普通书签词都会在根层被整棵剪掉，
 *    表现为「一搜索左侧树就显示匹配 0 项」；且未匹配 URL。
 * 2. 「在树中显示」与键盘 End/PageDown 跳到 800 行（TREE_RENDER_LIMIT）之后时，
 *    需要先算清最小可见上限，否则目标节点根本没挂进 DOM，scrollIntoView 会静默失效。
 */

type BNode = chrome.bookmarks.BookmarkTreeNode;

export interface VisibleTreeNode {
  node: BNode;
  depth: number;
}

/** 节点自身是否命中搜索词（标题或 URL，大小写不敏感） */
function nodeMatches(node: BNode, q: string): boolean {
  if ((node.title || '').toLowerCase().includes(q)) return true;
  if (node.url && node.url.toLowerCase().includes(q)) return true;
  return false;
}

/**
 * 展平当前树中应当显示的节点列表：
 * - 非过滤模式：按 `expandedIds` 展开（Set O(1) 查找）；
 * - 过滤模式：
 *   - 匹配节点的全部祖先链自动保留并展开，非匹配分支剪枝；
 *   - 若文件夹自身命中，保留其全部子孙（搜文件夹名能直接看到里面的内容）。
 */
export function flattenVisibleTree(
  roots: readonly BNode[],
  expandedIds: ReadonlySet<string> | readonly string[],
  filter: string,
): VisibleTreeNode[] {
  const q = filter.trim().toLowerCase();
  const out: VisibleTreeNode[] = [];

  if (!q) {
    const expanded = expandedIds instanceof Set ? expandedIds : new Set(expandedIds);
    const walk = (nodes: readonly BNode[], depth: number) => {
      for (const n of nodes) {
        out.push({ node: n, depth });
        if (!n.url && expanded.has(n.id) && n.children?.length) {
          walk(n.children, depth + 1);
        }
      }
    };
    walk(roots, 0);
    return out;
  }

  /**
   * 过滤模式需要后序判定「子树里有没有命中」：
   * 返回本节点或其子孙是否命中；命中时才把自身与命中的子孙推入 `out`。
   */
  const walkFiltered = (nodes: readonly BNode[], depth: number, ancestorMatched: boolean): boolean => {
    let anyMatched = false;
    for (const n of nodes) {
      const selfMatch = ancestorMatched || nodeMatches(n, q);
      if (n.url) {
        if (selfMatch) {
          out.push({ node: n, depth });
          anyMatched = true;
        }
        continue;
      }
      // 文件夹：先记下位置，若自身或任意子孙命中再保留；否则回滚不留空祖先
      const insertAt = out.length;
      out.push({ node: n, depth });
      const childMatched = n.children?.length
        ? walkFiltered(n.children, depth + 1, selfMatch)
        : false;
      if (selfMatch || childMatched) {
        anyMatched = true;
      } else {
        out.length = insertAt;
      }
    }
    return anyMatched;
  };

  walkFiltered(roots, 0, false);
  return out;
}

/**
 * 保证渲染上限至少覆盖 `targetId` 所在行（按 `step` 向上取整），
 * 让「在树中显示」或键盘 End/PageDown 在首帧就能找到真实 DOM 节点。
 */
export function resolveTreeRenderLimit(
  visible: readonly VisibleTreeNode[],
  baseLimit: number,
  step: number,
  targetIds: readonly (string | null | undefined)[],
): number {
  let needed = baseLimit;
  for (const id of targetIds) {
    if (!id) continue;
    const idx = visible.findIndex((v) => v.node.id === id);
    if (idx >= needed) {
      const blocks = Math.ceil((idx + 1) / step);
      needed = Math.max(needed, blocks * step);
    }
  }
  return needed;
}
