/**
 * 画布内的确认框。宿主没提供对话框能力，用原生 DOM 画一个。
 *
 * 只服务「取消 / 重新生成」这种一次性选择：重新生成要花几分钟和一次视频理解的钱，
 * 所以默认焦点落在「取消」上，回车不会误触发重跑。
 */
export type ConfirmChoice = "cancel" | "regenerate";

export function confirmRegenerate(input: { title: string; lines: string[] }): Promise<ConfirmChoice> {
  return new Promise<ConfirmChoice>((resolve) => {
    let done = false;
    const overlay = document.createElement("div");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.45);font:13px/1.5 system-ui,sans-serif";

    const card = document.createElement("div");
    card.style.cssText =
      "width:min(440px,100%);max-height:80vh;overflow:auto;border-radius:14px;background:#1c1917;color:#f5f5f4;box-shadow:0 20px 60px rgba(0,0,0,.45);padding:18px 20px";

    const title = document.createElement("div");
    title.textContent = input.title;
    title.style.cssText = "font-size:15px;font-weight:600;margin-bottom:10px";
    card.appendChild(title);

    for (const line of input.lines) {
      if (!line) continue;
      const p = document.createElement("p");
      p.textContent = line;
      p.style.cssText = "margin:0 0 8px;color:#d6d3d1";
      card.appendChild(p);
    }

    const row = document.createElement("div");
    row.style.cssText = "display:flex;justify-content:flex-end;gap:10px;margin-top:16px";

    const finish = (choice: ConfirmChoice) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(choice);
    };

    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      finish("cancel");
    }

    const makeButton = (label: string, style: string, onClick: () => void) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.style.cssText = `padding:7px 16px;border-radius:9px;font:inherit;cursor:pointer;${style}`;
      button.onclick = onClick;
      return button;
    };

    const cancelBtn = makeButton(
      "取消",
      "border:1px solid #57534e;background:transparent;color:#e7e5e4",
      () => finish("cancel"),
    );
    const confirmBtn = makeButton(
      "重新生成",
      "border:0;background:#f59e0b;color:#1c1917;font-weight:600",
      () => finish("regenerate"),
    );
    row.append(cancelBtn, confirmBtn);

    // 点遮罩等于取消；点「重新生成」必须真的点到按钮上
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay) finish("cancel");
    });

    card.appendChild(row);
    overlay.appendChild(card);
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(overlay);
    cancelBtn.focus();
  });
}
