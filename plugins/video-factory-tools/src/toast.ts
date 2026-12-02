/** 画布内可见反馈。宿主没注入 sonner 时退化成固定横幅（深度拆解要跑几分钟，静默等于没反应）。 */
export function toast(message: string, kind: "info" | "success" | "error" | "warning" = "info"): void {
  const runtime = (globalThis as any).InfiniteCanvasRuntime || {};
  const sonner = runtime.toast || runtime.sonner;
  if (sonner?.[kind]) sonner[kind](message);
  else if (sonner?.message) sonner.message(message);
  else if (typeof sonner === "function") sonner(message);

  try {
    let host = document.getElementById("vf-tools-toast");
    if (!host) {
      host = document.createElement("div");
      host.id = "vf-tools-toast";
      host.style.cssText =
        "position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483646;display:flex;flex-direction:column;gap:8px;pointer-events:none;max-width:min(520px,92vw)";
      document.body.appendChild(host);
    }
    const el = document.createElement("div");
    const background = kind === "error" ? "#7f1d1d" : kind === "success" ? "#14532d" : "#1c1917";
    el.style.cssText = `pointer-events:auto;padding:10px 14px;border-radius:10px;background:${background};color:#fff;font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.28)`;
    el.textContent = String(message || "");
    host.appendChild(el);
    setTimeout(() => el.remove(), kind === "error" ? 8000 : 4500);
  } catch {
    console.log(`[video-factory-tools] ${message}`);
  }
}
