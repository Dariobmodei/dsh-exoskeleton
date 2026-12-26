/**
 * 桌面端产品真相单一事实源（Single Source of Truth）：
 * 集中声明当前版本桌面工作台的真实导航结构、核心路由与已废弃 UI 黑话黑名单，
 * 由 `daemon/docs-agent-anti-drift.test.ts` 在常规测试中强校验。
 */

export const DESKTOP_PRIMARY_NAV_LABELS = Object.freeze([
  "全部项目",
  "群聊",
  "项目",
  "本机软件",
  "设置",
]);

export const DESKTOP_ADVANCED_NAV_LABEL = "全部功能";
export const DESKTOP_PAIR_ADVANCED_LABEL = "查看远程连接与中转设置";

export const DESKTOP_REQUIRED_ROUTES = Object.freeze([
  "/api/exoskeleton/agent/manifest",
  "/api/exoskeleton/undo/list",
  "/api/exoskeleton/undo/snapshot",
  "/api/exoskeleton/undo/revert",
  "/api/exoskeleton/mobile/files",
  "/api/exoskeleton/sessions/open",
  "/api/exoskeleton/sessions/open-status",
]);

export const DESKTOP_DEPRECATED_UI_TERMS = Object.freeze([
  "未启用 Git 留底",
  "自建公网中转（frp / 阿里云等）",
  "本地核心就绪 · 未连宿主",
  "2 宿主",
  "随行工作板",
  "装配模块",
  "改前轻量快照",
  "一键拍改前快照",
  "全员活跃大群",
  "折中合并",
  "打回补充实测",
  "普通文件夹普通文件夹",
  "与可可用模型",
  "门卫监听中",
  "适用：global",
]);

export const DESKTOP_DEPRECATED_DOC_PHRASES = Object.freeze([
  "当场替你办成第一件小事并在旁边亲手亮出第一张真卡片",
  "让右侧面板现场长出对应的第一张真卡片",
  "在面板现场点亮第一张真卡片",
]);
