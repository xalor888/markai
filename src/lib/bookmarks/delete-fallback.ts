/**
 * ── 删除文件夹后当前视图的回退目录计算（纯函数，可单测） ──
 *
 * 为什么要从 bookmark-dialogs.tsx 抽出来：
 * 1. 旧实现在 `await loadTree()` 之后才判断 `selectedFolderId` 是否被删——
 *    但 `loadTree()` 自己就已经把失效的 `selectedFolderId` 重置成「书签栏」了，
 *    于是删掉深层子文件夹时永远直接弹回书签栏根，而不是回到它的父文件夹；
 * 2. 批量删除旧实现在 `loadTree()` 之后还去新树里 `findNode(st.roots, p.folderId)` 找已删文件夹，
 *    结果恒为 null，父级回退逻辑形同虚设。
 *
 * 正确做法：在删除发生前把「正在查看的文件夹」以及它在旧树里的祖先链（由近到远）记下来；
 * 树刷新后，只要原查看文件夹已不在新树里，就沿祖先链找第一个仍然存活的父目录，
 * 全都不在了才兜底回第一个根文件夹。
 */

type BNode = chrome.bookmarks.BookmarkTreeNode;

function findInTree(nodes: readonly BNode[], id: string): BNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    if (n.children) {
      const hit = findInTree(n.children, id);
      if (hit) return hit;
    }
  }
  return null;
}

/** 收集节点在旧树里的祖先 id 链（从直接父级到根，不含自身） */
export function ancestorChainOf(roots: readonly BNode[], id: string | null): string[] {
  if (!id) return [];
  const chain: string[] = [];
  let cur = findInTree(roots, id);
  let depth = 0;
  while (cur?.parentId && cur.parentId !== '0' && depth++ < 64) {
    chain.push(cur.parentId);
    cur = findInTree(roots, cur.parentId);
  }
  return chain;
}

/**
 * 计算删除后应当选中的文件夹：
 * - 若删除前正在查看的文件夹在新树中仍然存在，保持不变；
 * - 若已被删除（自身或某个祖先被删），沿删除前记录的祖先链找到最近的存活父目录；
 * - 全部不可用时回退到新树的第一个根文件夹（书签栏）。
 */
export function resolveFallbackFolderAfterDelete(
  prevViewingId: string | null,
  prevAncestors: readonly string[],
  nextRoots: readonly BNode[],
): string | null {
  if (prevViewingId && findInTree(nextRoots, prevViewingId)) {
    return prevViewingId;
  }
  for (const ancId of prevAncestors) {
    const node = findInTree(nextRoots, ancId);
    if (node && !node.url) return node.id;
  }
  return nextRoots[0]?.id ?? null;
}
