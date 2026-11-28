import { BRIDGE } from "./bridge";

/** 在画布 iframe 里切画布走的是宿主路由，外层页面跨源看不到；
 *  插件把「当前停在哪个画布」回报任务台，刷新时才能回到同一张。 */
function reportSeenCanvas(): void {
  const href = String(globalThis.location?.href || "");
  if (!/\/canvas\/[^/?#]+/.test(href)) return;
  void fetch(`${BRIDGE}/api/canvas/seen`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: href }),
    keepalive: true,
  }).catch(() => {});
}

/** 路由是 hash / history 两种都可能，轮询 href 最省事。 */
export function watchCanvasRoute(): () => void {
  let last = "";
  const check = () => {
    const href = String(globalThis.location?.href || "");
    if (!href || href === last) return;
    last = href;
    reportSeenCanvas();
  };
  check();
  const timer = window.setInterval(check, 1000);
  return () => window.clearInterval(timer);
}
