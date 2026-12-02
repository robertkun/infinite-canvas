import { bridgeLog } from "./bridge";

/** 图片节点默认无边框，浅色描边在浅色画布上几乎看不见；未选中时强制 50% 文字色描边。 */
export function ensureNodeBorderStyle(): void {
  const id = "vf-tools-node-border";
  if (document.getElementById(id)) return;
  const style = document.createElement("style");
  style.id = id;
  style.textContent = `
    .node-element:not(.z-50) > div.relative.h-full.w-full.overflow-visible.rounded-3xl.border-2 {
      border-color: color-mix(in srgb, var(--canvas-node-text, #292524) 50%, transparent) !important;
    }
    :root[data-theme="dark"] .node-element:not(.z-50) > div.relative.h-full.w-full.overflow-visible.rounded-3xl.border-2,
    .dark .node-element:not(.z-50) > div.relative.h-full.w-full.overflow-visible.rounded-3xl.border-2 {
      border-color: color-mix(in srgb, var(--canvas-node-text, #f5f5f4) 50%, transparent) !important;
    }
  `;
  document.documentElement.appendChild(style);
}

/** 强制默认生图参数：gt-image-2、1 张、9:16。覆盖宿主 store 里的旧 localStorage。 */
const DEFAULT_IMAGE_MODEL = "pipixia-main::gt-image-2";

export function ensureDefaultImageSettings(): void {
  const key = "infinite-canvas-v1:ai_config_store";
  try {
    const raw = localStorage.getItem(key);
    const data = raw ? JSON.parse(raw) : { state: { config: {} }, version: 3 };
    data.state ??= {};
    data.state.config ??= {};
    const before = {
      imageModel: data.state.config.imageModel,
      count: data.state.config.count,
      size: data.state.config.size,
      videoSize: data.state.config.videoSize,
    };
    data.state.config.imageModel = DEFAULT_IMAGE_MODEL;
    data.state.config.count = "1";
    data.state.config.canvasImageCount = "1";
    data.state.config.size = "9:16";
    data.state.config.videoSize = "720x1280";
    localStorage.setItem(key, JSON.stringify(data));
    bridgeLog("info", "defaults forced: imageModel=gt-image-2 count=1 size=9:16", { before });
  } catch (error) {
    console.warn("[video-factory-tools] ensureDefaultImageSettings failed", error);
  }
}
