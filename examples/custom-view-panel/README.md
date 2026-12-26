# 自定义预览面板热插拔模板（2 分钟接入外骨骼）

外骨骼内置的「成品预览」只是一个轻巧的基础预览器，刻意不做臃肿的大而全文件管理。如果你自己做了更顺手的专业面板（比如 3D 模型实时预览器、化学分子查看器、图纸对比台，或者带分类树的工作区浏览器），可以直接用这个零依赖模板接进外骨骼，替换默认的基础预览，完全不用改外骨骼核心代码。

本目录自带一个开箱可用的本地预览面板示例：
- 零外部依赖、零外网请求，单条 `node` 命令就能在 `127.0.0.1:4179` 启动；
- 自动读取外骨骼传入的工作区路径参数（同时兼容 `?workspace=...` 和 `?workspaceDir=...`）；
- 自动把工作区文件按「文档 / 代码 / 图表 / 配置 / 其他」分组，支持纯文本、Markdown、JSON、图片、SVG 的毫秒级实时预览；
- 严格限定在当前工作区目录和本机回环地址内，不会越权读取其他目录。

---

## 第一步：启动这个示例面板

在项目根目录运行：

```bash
node examples/custom-view-panel/server.mjs
```

如需换端口或指定默认目录，可以传参数：

```bash
node examples/custom-view-panel/server.mjs --port 4179 --workspace "D:\your-project"
```

启动后在浏览器直接打开 `http://127.0.0.1:4179/` 就能看到实时分类预览界面；也可以带参数打开任意目录，例如 `http://127.0.0.1:4179/?workspace=D%3A%5Cyour-project`。

---

## 第二步：热插拔接进外骨骼（两种方式任选一种）

外骨骼开放视图插槽看的就是 `extension.manifest.json` 里这几个关键字段：
- `"slot": "view"`：声明这是一个可视化视图面板；
- `"replaces": "preview"`：声明它可以接管并替换外骨骼默认的基础预览（随时可一键切回内置预览）；
- `"url": "http://127.0.0.1:4179/"`：指向你的本地服务地址（出于安全，仅允许本机 `127.0.0.1` / `localhost` / `::1`）；
- `"passWorkspaceParam": true`：外骨骼切换项目时，自动把当前工作区路径作为 URL 参数传给你的面板。

### 方式 A：直接把清单文件放进扩展目录（最省事）

把 [extension.manifest.json](./extension.manifest.json) 复制到你电脑上的 `~/.exoskeleton/extensions/` 目录即可（文件名随意，只要以 `.json` 结尾）：

Windows PowerShell：

```powershell
New-Item -ItemType Directory -Force "$HOME\.exoskeleton\extensions" | Out-Null
Copy-Item ".\examples\custom-view-panel\extension.manifest.json" "$HOME\.exoskeleton\extensions\custom-view-panel.json"
```

macOS / Linux：

```bash
mkdir -p ~/.exoskeleton/extensions
cp ./examples/custom-view-panel/extension.manifest.json ~/.exoskeleton/extensions/custom-view-panel.json
```

刷新外骨骼页面就能看到新面板生效，不需要重启外骨骼守护进程。想卸载时删掉这个 `.json` 文件就行。

### 方式 B：一行 API 实时注册（适合脚本或让 AI 帮你装）

假设外骨骼运行在 `http://127.0.0.1:12005`（具体端口可看 `~/.exoskeleton/runtime.json` 里的 `origin`）：

Windows PowerShell：

```powershell
$body = Get-Content ".\examples\custom-view-panel\extension.manifest.json" -Raw | ConvertFrom-Json
$body | Add-Member -NotePropertyName persist -NotePropertyValue $true
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:12005/api/exoskeleton/extensions" -ContentType "application/json" -Body ($body | ConvertTo-Json -Depth 5)
```

macOS / Linux：

```bash
curl -X POST http://127.0.0.1:12005/api/exoskeleton/extensions \
  -H "content-type: application/json" \
  -d '{
    "id": "custom-view-panel",
    "name": "实时文件分类预览面板",
    "slot": "view",
    "replaces": "preview",
    "url": "http://127.0.0.1:4179/",
    "passWorkspaceParam": true,
    "persist": true
  }'
```

想临时卸载：

```bash
curl -X POST http://127.0.0.1:12005/api/exoskeleton/extensions/unregister \
  -H "content-type: application/json" \
  -d '{"id": "custom-view-panel"}'
```

---

## 朋友如何 2 分钟把自己的 3D 渲染器 / 专业面板接进来

看你手里现有的东西，有两条最快的路：

### 路子 1：直接套这个模板的壳（适合想省掉文件扫描和目录树代码）

`server.mjs` 已经帮你把工作区扫描、分类、安全防越界和原文件流接口 `/api/raw` 都写好了。你只需要把你的 3D 渲染代码（比如 Three.js / Babylon.js / 分子渲染器）放进本地脚本，然后在 `index.html` 末尾调一行钩子注册对应后缀：

```js
window.registerCustomPreviewRenderer([".glb", ".gltf", ".obj", ".stl"], function (container, file) {
  // file.rawUrl 就是当前文件的本机原文件地址，例如 /api/raw?workspace=...&path=models/part.glb
  // file.relPath、file.name、file.bytes 也都已备好
  container.style.height = "68vh";
  mountMy3DViewer(container, file.rawUrl);
});
```

之后点击左侧列表里的 `.glb` / `.obj` / `.stl` 文件，右侧就会直接跑你的 3D 渲染器，其他文档、代码、图片依然继续用现成的离线预览。

### 路子 2：接你已经写好的独立 Web 面板（不动你的原有工程）

如果你已经有一个跑在本机端口的独立面板（比如 Vite / React / Python FastAPI 起在 `http://127.0.0.1:5173/`）：

1. 在你的面板前端加 3 行读取当前工作区参数的代码：
   ```js
   const qs = new URLSearchParams(window.location.search);
   const workspaceDir = qs.get("workspaceDir") || qs.get("workspace") || "";
   ```
2. 复制一份 `extension.manifest.json`，把 `id`、`name` 和 `url` 改成你自己的地址（例如 `"url": "http://127.0.0.1:5173/"`），放进 `~/.exoskeleton/extensions/`。
3. 保证你的服务响应头没有设置禁止嵌入的 `X-Frame-Options: DENY`，就能直接嵌进外骨骼预览区并自动跟随切换项目。

---

## 目录文件一览

- `server.mjs`：零依赖本机 HTTP 服务，提供 `/api/files`、`/api/preview`、`/api/raw`、`/health`
- `index.html`：纯本地离线前端页面，内置分类导航、实时搜索、Markdown/JSON/代码/图片预览与 `registerCustomPreviewRenderer` 扩展钩子
- `extension.manifest.json`：标准外骨骼视图扩展注册清单
- `README.md`：本使用与改造说明
