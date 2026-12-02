# 视频工厂工具

选中视频节点后，工具栏提供与皮皮虾 canvas-v2 对齐的操作。深度拆解等任务由本机任务台（`127.0.0.1:2022`）执行，结果写回画布节点。

需要任务台已启动，并配置皮皮虾密钥（`scripts/audionotes.env`）。

## 排错日志

出现「插件操作未完成…」时：

1. **浏览器控制台**（画布页按 F12 / ⌥⌘I → Console）：搜 `[plugins]` 或 `[video-factory-tools]`（插件目录名保留原样），真实原因多在这里（含 `cause`）。
2. **任务台终端**：跑 `python3 scripts/task_console.py` 的窗口，看 `[全片拆解]` / 关键帧相关行。
3. 无限画布本身几乎不落盘日志；CLI 输出在启动 `infinite-canvas serve` 的那个终端。
