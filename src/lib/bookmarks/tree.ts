/** 书签树通用纯函数：跨 store、组件与规则模块共享，避免同一查找逻辑多处维护 */

type BNode = chrome.bookmarks.BookmarkTreeNode;

/** 在树中查找节点（id → 节点），找不到返回 null */
export function findNode(nodes: BNode[], id: string): BNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    if (n.children) {
      const found = findNode(n.children, id);
      if (found) return found;
    }
  }
  return null;
}

/** 根节点的显示名：优先用节点自身标题；标题为空时才按常见根 id 兜底 */
export function rootLabel(node: BNode): string {
  const title = (node.title || '').trim();
  if (title) return title;
  if (node.id === '1') return '书签栏';
  if (node.id === '2') return '其他书签';
  if (node.id === '3') return '移动设备';
  return '根目录';
}
