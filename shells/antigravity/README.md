# 外骨骼（Exoskeleton）Antigravity 原生薄壳插件

本目录是外骨骼独立中枢在 Antigravity（反重力）中的官方标准原生插件薄壳，遵循 Antigravity Plugin 与 MCP Apps（SEP-1865）规范。

## 包含组件

- `plugin.json`：官方白名单插件清单，免配置自动启用。
- `assets/logo.svg`：单色高对比线性图标。
- `mcp_config.json`：注册轻量本地 MCP Server（`exoskeleton-shell_bridge`）。
- `server/mcp-server.mjs`：纯 Node ESM 零依赖薄桥，优先探测并复用 `~/.exoskeleton/runtime.json` 指向的单实例本地中枢；离线时自动静默拉起 `daemon/server.mjs`，并在启动/退出时自动完成宿主注册与注销。
- `ui/bridge.bundle.js`（源码在 `ui-src/bridge.js`）：基于 `@modelcontextprotocol/ext-apps` 打包的极薄 SEP-1865 通信桥；面板 HTML 由运行中的本地中枢通过 `/api/exoskeleton/ui/shell-html?host=antigravity` 实时下发并注入此桥接脚本，中枢离线时自动降级为内置轻量重连壳，不再维护静态全量 HTML 副本。
- `skills/exoskeleton/SKILL.md`：反重力会话直连手机、我的记忆与预览的使用指引。

## 本地重建 UI（开发用）

```powershell
cd ui-src
npm install
node build.mjs
```

## 运行隔离集成测试

```powershell
node test/mcp-server.test.mjs
```
