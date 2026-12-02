import type { PluginMenu } from "@infinite-canvas/plugin-sdk";
import { bindImageRecovery } from "./image-recovery";

// 生图任务完成但节点仍 loading 时补写结果：宿主靠菜单扩展把画布实例交给插件。
export const imageTaskRecoveryMenu: PluginMenu = {
  id: "video-factory-tools:image-task-recovery",
  locations: ["canvas.extensions", "canvas.toolbar"],
  transform({ canvas, items }) {
    try {
      bindImageRecovery(canvas);
    } catch {
      /* 画布实例不可用时下次菜单打开再试 */
    }
    return items;
  },
};
