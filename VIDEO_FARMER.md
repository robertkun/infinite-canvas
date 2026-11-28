# infinite-canvas × video-farmer

本目录是 [basketikun/infinite-canvas](https://github.com/basketikun/infinite-canvas)（MIT）的本地副本。下载页「无限画布」会打开本机 CLI 工作台（默认 `http://127.0.0.1:17371`）。

## 启动

任务台点击「无限画布」时会自动预热；也可手动：

```bash
npx -y @basketikun/infinite-canvas@latest serve --port 17371 \
  --data-dir "$HOME/.infinite-canvas/workspace/video-farmer"
```

或从本目录源码：

```bash
cd tools/infinite-canvas
pnpm install --frozen-lockfile
pnpm dev -- --port 17371
```

纯 Web / Docker（需 Docker Desktop，端口 3000）：

```bash
docker compose up -d
```

## 接皮皮虾 AI 模型

打开画布 → 右上角设置 → 新增渠道：

- Base URL：皮皮虾 OpenAI 兼容网关（与 video-farmer 复刻页相同）
- API Key：皮皮虾密钥
- 再为生图 / 视频 / 文本模型建分组并拉取模型

密钥与画布数据保存在本机工作区（CLI）或浏览器（纯 Web），不会经 video-farmer 转发。

## 桥接媒体

点击「无限画布」时，任务台会：

1. 把当前视频拷到 `~/.infinite-canvas/workspace/video-farmer/imports/<任务名>/`
2. 调用 infinite-canvas API **新建画布**，并自动挂上该视频节点（`metadata.vfSourcePath` 记本地路径；**不**自动跑深度拆解）
3. 直接打开 `/canvas/<id>` 进入该画布

## 视频工具栏（皮皮虾对齐）

插件：`plugins/video-farmer-tools`（工作区路径 `~/.infinite-canvas/workspace/video-farmer/plugins/video-farmer-tools/`）。

选中视频节点后工具栏提供 11 项，全部在画布内出结果节点：

| 工具 | 行为 |
|------|------|
| 高清 / 去字幕 / 转绘 / 片段重绘 | 经任务台桥接皮皮虾 API，完成后挂新视频节点 |
| 深度拆解 | 手动触发；挂「全片拆解」文本节点，并生成「角色与场景」分组（人物/场景/道具 + 视频关键帧参考图） |
| 提取音频 / 动作提取 | 本地 ffmpeg / 白模；挂音频或视频节点 |
| 选帧 | 截当前帧 → 图片节点 |
| 下载 / 全屏 / 资产 | 浏览器本地下载、全屏播放、存资产 |

桥接 API（任务台 `http://127.0.0.1:2022/console`）：

- `POST /api/canvas/video-tools/jobs` — 提交异步任务
- `GET /api/canvas/video-tools/jobs/{id}` — 轮询状态
- `GET /api/canvas/video-tools/result-file?path=` — 拉取结果文件
- `POST /api/canvas/video-tools/upload` — 无 `vfSourcePath` 时上传临时素材
- `GET /api/canvas/video-tools/presets` — 转绘风格预设

### 安装 / 更新插件

插件用 pnpm 构建，入口是 `dist/client.js`（`src/` 是唯一源码，**不要再手写根目录 `client.js`**）。任务台的 `scripts/setup_infinite_canvas.py` 会自动构建并安装：

```bash
python3 scripts/setup_infinite_canvas.py
```

手动安装：

```bash
SRC=tools/infinite-canvas/plugins/video-farmer-tools
DEST="$HOME/.infinite-canvas/workspace/video-farmer/plugins/video-farmer-tools"
cd "$SRC" && pnpm install && pnpm build
mkdir -p "$DEST/dist"
cp -R "$SRC/dist/." "$DEST/dist/"
rm -f "$DEST/client.js"
cp "$SRC/plugin.json" "$SRC/icon.svg" "$SRC/GUIDE.md" "$DEST/"
printf '%s\n' '{"name":"canvas-plugin-video-farmer-tools","version":"1.0.0","description":"视频工厂工具栏","author":"video-farmer"}' > "$DEST/package.json"
curl -s -X PUT "http://127.0.0.1:17371/api/plugins/video-farmer-tools/enabled" \
  -H 'Content-Type: application/json' -d '{"enabled":true}'
```

刷新画布页面后生效。付费项仅在点击后提交，密钥沿用 `audionotes.env` / 皮皮虾配置。
