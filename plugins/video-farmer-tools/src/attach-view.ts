import type { CanvasNodeContext, PluginCanvas } from "@infinite-canvas/plugin-sdk";

/**
 * 往画布里补写结果只需要节点本身 + 画布读写，不需要完整的节点上下文。
 * 刷新后自动接回结果时工具栏没被点过、拿不到 ctx，所以统一用这个更窄的视图。
 */
export type CanvasView = Pick<
  CanvasNodeContext,
  "node" | "transact" | "getNodes" | "getNode" | "getDownstream" | "updateMetadata"
>;

/** 用画布实例 + 节点 id 拼出 CanvasView；节点已经不在了就返回 null。 */
export function viewForNode(canvas: PluginCanvas, nodeId: string): CanvasView | null {
  const readNodes = (): readonly any[] => {
    try {
      return canvas.getNodes();
    } catch {
      return [];
    }
  };
  const node = readNodes().find((item) => item.id === nodeId);
  if (!node) return null;
  return {
    node,
    transact: (ops, options) => canvas.transact(ops, options),
    getNodes: readNodes,
    getNode: (id: string) => readNodes().find((item) => item.id === id) ?? null,
    getDownstream: () => {
      let links: readonly any[] = [];
      try {
        links = canvas.getConnections();
      } catch {
        return [];
      }
      const ids = new Set(links.filter((link) => link.fromNodeId === nodeId).map((link) => link.toNodeId));
      return readNodes().filter((item) => ids.has(item.id));
    },
    updateMetadata: ((patch: Record<string, unknown>) =>
      canvas.transact([{ type: "update_node", id: nodeId, metadata: patch } as any])) as CanvasView["updateMetadata"],
  };
}
