import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpWebServerAdapter } from "./server.mjs";
import { mountExtensionSlotRoutes } from "./extension-slots.mjs";
import { mountProjectResumeRoutes } from "./project-resume.mjs";
import { dispatchBlindReview, isReviewComparePending, mountReviewAndGuardRoutes } from "./review-and-guard.mjs";
import { startCustomViewServer } from "../examples/custom-view-panel/server.mjs";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeJsonHelpers() {
  const sendJson = (res: any, status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader?.("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify(body));
  };
  const readJsonBody = async (req: any) => {
    if (req.body && typeof req.body === "object") return req.body;
    return {};
  };
  return { sendJson, readJsonBody };
}

async function callAdapter(webServer: ReturnType<typeof createHttpWebServerAdapter>, method: string, url: string, body?: unknown) {
  const chunks: Buffer[] = [];
  let status = 200;
  const req: any = {
    method,
    url,
    headers: { host: "127.0.0.1", "content-type": "application/json" },
    socket: { remoteAddress: "127.0.0.1" },
    ...(body !== undefined ? { body } : {}),
  };
  const res: any = {
    statusCode: 200,
    writableEnded: false,
    headersSent: false,
    setHeader() {},
    write(c: unknown) {
      if (c !== undefined) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c), "utf8"));
    },
    end(c: unknown) {
      if (c !== undefined) this.write(c);
      status = this.statusCode || 200;
      this.writableEnded = true;
      this.headersSent = true;
    },
  };
  await webServer.dispatch(req, res);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return { status, data: raw ? JSON.parse(raw) : {} };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()!(); } catch {}
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

describe("Heterogeneous Concurrent Blind Review Dispatch Engine", () => {
  it("dispatches truly concurrently with identical blind-isolated prompts and stays silent when heterogeneous models agree", async () => {
    const receivedPrompts: string[] = [];
    const receivedModes: string[] = [];
    let activeCount = 0;
    let maxInFlight = 0;

    const result = await dispatchBlindReview(
      {
        topic: "宣讲海报发布前核查",
        prompt: "请核对活动时间与地点是否一致，并给出独立立场。",
        content: "招生宣讲会将于 12月25日 14:00 在 报告厅A 举行。",
        fields: ["时间", "地点"],
        targets: [
          { hostId: "antigravity", model: "gemini-2.5-pro", mode: "new", reviewerId: "rev-gemini" },
          { hostId: "dsh", model: "deepseek-r1", mode: "new", reviewerId: "rev-deepseek" },
        ],
        timeoutMs: 5000,
      },
      {
        dispatchToHost: async (payload) => {
          activeCount += 1;
          maxInFlight = Math.max(maxInFlight, activeCount);
          receivedPrompts.push(payload.message);
          receivedModes.push(payload.mode);
          await new Promise((r) => setTimeout(r, 60));
          activeCount -= 1;
          return {
            ok: true,
            targetHostId: payload.hostId,
            targetSessionId: `sess-${payload.reviewerId}`,
            model: payload.model,
            reply: JSON.stringify({
              verdict: "approve",
              summary: "材料中的时间与地点表述清晰一致。",
              claims: [
                { field: "时间", value: "12月25日 14:00", citation: "正文第1句" },
                { field: "地点", value: "报告厅A", citation: "正文第1句" },
              ],
              missingMaterials: [],
            }),
          };
        },
      },
    );

    expect(result.ok).toBe(true);
    // True concurrency proof: both targets ran simultaneously
    expect(maxInFlight).toBe(2);
    // Physical blind isolation proof: both targets got the exact same prompt with zero cross-leakage
    expect(receivedPrompts).toHaveLength(2);
    expect(receivedPrompts[0]).toBe(receivedPrompts[1]);
    expect(receivedPrompts[0]).not.toContain("rev-gemini");
    expect(receivedPrompts[0]).not.toContain("rev-deepseek");
    expect(receivedPrompts[0]).not.toContain("deepseek-r1");
    expect(receivedModes).toEqual(["new", "new"]);
    expect(result.dispatch?.blindIsolated).toBe(true);
    expect(result.dispatch?.parallel).toBe(true);
    expect(result.dispatch?.promptSha256).toMatch(/^[0-9a-f]{64}$/);

    // Heterogeneous consensus -> human restraint (silent, does not bother home screen)
    expect(result.independentMultiModel).toBe(true);
    expect(result.sameModelMultiPass).toBe(false);
    expect(result.conflicts).toHaveLength(0);
    expect(result.agreements.map((a: any) => a.field)).toEqual(expect.arrayContaining(["时间", "地点", "verdict"]));
    expect(result.needsHumanDecision).toBe(false);
    expect(result.silentForHuman).toBe(true);
  });

  it("surfaces genuine conflicts between heterogeneous models and triggers needsHumanDecision=true without vote auto-deciding", async () => {
    const result = await dispatchBlindReview(
      {
        topic: "宣讲海报与报名表时间核对",
        prompt: "对比海报和报名表中的时间与地点字段。",
        content: "海报写 12月25日 14:00 报告厅A；报名表写 12月26日 14:00 报告厅A。",
        targets: [
          { hostId: "antigravity", model: "gemini-2.5-pro", reviewerId: "rev-a" },
          { hostId: "dsh", model: "deepseek-r1", reviewerId: "rev-b" },
        ],
      },
      {
        dispatchToHost: async (payload) => {
          if (payload.reviewerId === "rev-a") {
            return {
              ok: true,
              model: "gemini-2.5-pro",
              reply: "以下是独立审阅结论：\n```json\n" + JSON.stringify({
                verdict: "approve",
                summary: "以海报为准，时间为 12月25日 14:00。",
                claims: [
                  { field: "时间", value: "12月25日 14:00", citation: "海报第1句" },
                  { field: "地点", value: "报告厅A", citation: "海报第1句" },
                ],
              }) + "\n```",
            };
          }
          return {
            ok: true,
            model: "deepseek-r1",
            reply: JSON.stringify({
              verdict: "revise",
              summary: "报名表写 12月26日，存在时间冲突，建议修订。",
              claims: [
                { field: "时间", value: "12月26日 14:00", citation: "报名表第1句" },
                { field: "地点", value: "报告厅A", citation: "报名表第1句" },
              ],
            }),
          };
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(result.independentMultiModel).toBe(true);
    expect(result.needsHumanDecision).toBe(true);
    expect(result.silentForHuman).toBe(false);
    expect(result.compare?.decisionReason).toBe("conflicts_detected");
    expect(result.compare?.autoDecidedByVote).toBe(false);
    expect(result.agreements.map((a: any) => a.field)).toEqual(["地点"]);
    const timeConflict = result.conflicts.find((c: any) => c.field === "时间");
    expect(timeConflict).toBeTruthy();
    expect(timeConflict.positions).toHaveLength(2);
    expect(result.honestyNotice).toContain("不以多数投票代人定案");
  });

  it("detects same-model double-pass anti-echo degradation and refuses to masquerade as independent multi-model review", async () => {
    const result = await dispatchBlindReview(
      {
        topic: "接口改动自查",
        prompt: "检查返回字段是否兼容。",
        targets: [
          { hostId: "dsh", model: "deepseek-chat", reviewerId: "pass-1" },
          { hostId: "dsh", model: "deepseek-chat", reviewerId: "pass-2" },
        ],
      },
      {
        dispatchToHost: async (payload) => ({
          ok: true,
          model: "deepseek-chat",
          reply: JSON.stringify({
            verdict: "approve",
            summary: "字段完全向后兼容。",
            claims: [{ field: "兼容性", value: "向后兼容", citation: "api.md:12" }],
          }),
        }),
      },
    );

    expect(result.ok).toBe(true);
    expect(result.sameModelMultiPass).toBe(true);
    expect(result.independentMultiModel).toBe(false);
    expect(result.antiEchoDegraded).toBe(true);
    expect(result.honestyNotice).toContain("同一模型");
    expect(result.honestyNotice).toContain("不能冒充不同模型的独立复核");
    // Consistent same-model pass stays silent unless requireIndependentModels is explicitly enforced
    expect(result.needsHumanDecision).toBe(false);

    const strictResult = await dispatchBlindReview(
      {
        topic: "强要求异构模型核查",
        prompt: "必须两个不同模型复核。",
        requireIndependentModels: true,
        targets: [
          { hostId: "dsh", model: "deepseek-chat", reviewerId: "pass-1" },
          { hostId: "dsh", model: "deepseek-chat", reviewerId: "pass-2" },
        ],
      },
      {
        dispatchToHost: async () => ({
          ok: true,
          model: "deepseek-chat",
          reply: JSON.stringify({ verdict: "approve", summary: "通过", claims: [{ field: "结论", value: "通过" }] }),
        }),
      },
    );
    expect(strictResult.needsHumanDecision).toBe(true);
    expect(strictResult.compare?.decisionReason).toBe("independent_models_required");
  });

  it("isolates per-target timeout without crashing other reviewers and flags insufficient effective reviewers for human decision", async () => {
    let abortObserved = false;

    const twoWayTimeout = await dispatchBlindReview(
      {
        topic: "上线前安全核查",
        prompt: "核对是否存在越权路径。",
        timeoutMs: 80,
        targets: [
          { hostId: "codex", model: "gpt-5", reviewerId: "rev-slow" },
          { hostId: "dsh", model: "deepseek-r1", reviewerId: "rev-fast" },
        ],
      },
      {
        dispatchToHost: async (payload, ctx) => {
          if (payload.reviewerId === "rev-slow") {
            return await new Promise((resolveSlow) => {
              ctx.signal?.addEventListener("abort", () => { abortObserved = true; });
              const t = setTimeout(() => resolveSlow({ ok: true, reply: "too late" }), 400);
              t.unref?.();
            });
          }
          await new Promise((r) => setTimeout(r, 15));
          return {
            ok: true,
            model: "deepseek-r1",
            reply: JSON.stringify({
              verdict: "approve",
              summary: "所有接口均有本机回环校验。",
              claims: [{ field: "回环限制", value: "已开启", citation: "server.mjs:363" }],
            }),
          };
        },
      },
    );

    expect(twoWayTimeout.ok).toBe(true);
    expect(abortObserved).toBe(true);
    expect(twoWayTimeout.dispatch?.completedCount).toBe(1);
    expect(twoWayTimeout.dispatch?.incompleteCount).toBe(1);
    expect(twoWayTimeout.incompleteReviewers).toHaveLength(1);
    expect(twoWayTimeout.incompleteReviewers[0]).toMatchObject({
      reviewerId: "rev-slow",
      hostId: "codex",
      model: "gpt-5",
      status: "timeout",
      reason: "timeout",
    });
    expect(twoWayTimeout.incompleteReviewers[0].error).toContain("超时");
    // Only 1 effective reviewer completed out of 2 -> insufficient reviewers -> must ask human
    expect(twoWayTimeout.insufficientReviewers).toBe(true);
    expect(twoWayTimeout.needsHumanDecision).toBe(true);
    expect(twoWayTimeout.compare?.decisionReason).toBe("insufficient_effective_reviewers");
    expect(twoWayTimeout.honestyNotice).toContain("不补造多方一致");

    // 3-way dispatch: 1 times out, remaining 2 heterogeneous models agree -> completes cleanly and stays silent
    const threeWayResilient = await dispatchBlindReview(
      {
        topic: "三方容错一致核查",
        prompt: "检查版本号是否统一为 0.7.0。",
        timeoutMs: 80,
        targets: [
          { hostId: "codex", model: "gpt-5", reviewerId: "rev-timeout" },
          { hostId: "antigravity", model: "gemini-2.5-pro", reviewerId: "rev-g" },
          { hostId: "dsh", model: "deepseek-r1", reviewerId: "rev-d" },
        ],
      },
      {
        dispatchToHost: async (payload) => {
          if (payload.reviewerId === "rev-timeout") {
            return await new Promise((resolveSlow) => {
              const t = setTimeout(() => resolveSlow({ ok: true, reply: "late" }), 400);
              t.unref?.();
            });
          }
          return {
            ok: true,
            model: payload.model,
            reply: JSON.stringify({
              verdict: "approve",
              summary: "版本统一为 0.7.0。",
              claims: [{ field: "版本号", value: "0.7.0", citation: "package.json:3" }],
            }),
          };
        },
      },
    );

    expect(threeWayResilient.ok).toBe(true);
    expect(threeWayResilient.dispatch?.completedCount).toBe(2);
    expect(threeWayResilient.incompleteReviewers).toHaveLength(1);
    expect(threeWayResilient.independentMultiModel).toBe(true);
    expect(threeWayResilient.insufficientReviewers).toBe(false);
    expect(threeWayResilient.needsHumanDecision).toBe(false);

    // Queued-only host response without live reply is honestly marked unavailable
    const queuedHost = await dispatchBlindReview(
      {
        topic: "仅排队宿主诚实降级",
        prompt: "核查草稿",
        targets: [
          { hostId: "antigravity", model: "gemini-pro", reviewerId: "rev-queued" },
          { hostId: "dsh", model: "deepseek-r1", reviewerId: "rev-live" },
        ],
      },
      {
        dispatchToHost: async (payload) => {
          if (payload.reviewerId === "rev-queued") {
            return {
              ok: true,
              deliveryStatus: "queued_for_hook_inject",
              targetHostId: "antigravity",
              message: "已排队等待下一轮 Hook 注入",
            };
          }
          return {
            ok: true,
            model: "deepseek-r1",
            reply: JSON.stringify({ verdict: "approve", summary: "通过", claims: [{ field: "状态", value: "就绪" }] }),
          };
        },
      },
    );
    expect(queuedHost.ok).toBe(true);
    expect(queuedHost.incompleteReviewers).toHaveLength(1);
    expect(queuedHost.incompleteReviewers[0]).toMatchObject({
      reviewerId: "rev-queued",
      status: "unavailable",
      reason: "queued_without_reply",
    });
    expect(queuedHost.needsHumanDecision).toBe(true);
  });

  it("supports external organ extension reviewers alongside host models and safely scopes artifactPaths inside workspaceDir", async () => {
    const ws = makeTemp("exo-review-ws-");
    writeFileSync(join(ws, "draft.md"), "# 试验记录\n收率：86%\n温度：60°C\n", "utf8");

    const promptsSeen: string[] = [];
    const organCalls: any[] = [];

    const result = await dispatchBlindReview(
      {
        topic: "实验记录与规则核查器双盲复核",
        prompt: "请核对试验记录中的收率与温度。",
        workspaceDir: ws,
        artifactPaths: ["draft.md", "../forbidden-outside.txt"],
        targets: [
          { hostId: "dsh", model: "deepseek-r1", reviewerId: "rev-dsh" },
          { organId: "chem-rule-verifier", action: "verify_yield", reviewerId: "rev-organ" },
        ],
      },
      {
        dispatchToHost: async (payload) => {
          promptsSeen.push(payload.message);
          return {
            ok: true,
            model: "deepseek-r1",
            reply: JSON.stringify({
              verdict: "approve",
              summary: "试验记录完整，收率 86%，温度 60°C。",
              claims: [
                { field: "收率", value: "86%", citation: "draft.md:2" },
                { field: "温度", value: "60°C", citation: "draft.md:3" },
              ],
            }),
          };
        },
        invokeOrgan: async (payload) => {
          organCalls.push(payload);
          promptsSeen.push(payload.args.prompt);
          return {
            ok: true,
            via: "extension_slot",
            organId: payload.organId,
            data: {
              model: "chem-rule-verifier-v2",
              verdict: "approve",
              summary: "结构化解析确认收率 86%，温度 60°C，符合范围。",
              claims: [
                { field: "收率", value: "86%", citation: "draft.md:2" },
                { field: "温度", value: "60°C", citation: "draft.md:3" },
              ],
            },
          };
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(organCalls).toHaveLength(1);
    expect(organCalls[0].organId).toBe("chem-rule-verifier");
    expect(organCalls[0].action).toBe("verify_yield");
    expect(organCalls[0].args.blindReview).toBe(true);
    // Identical blind prompt delivered to both host and external organ
    expect(promptsSeen).toHaveLength(2);
    expect(promptsSeen[0]).toBe(promptsSeen[1]);
    expect(promptsSeen[0]).toContain("收率：86%");
    expect(result.dispatch?.includedArtifacts.map((a: any) => a.path)).toEqual(["draft.md"]);
    expect(result.dispatch?.skippedArtifacts.some((s: any) => s.path.includes("forbidden-outside.txt"))).toBe(true);
    expect(result.independentMultiModel).toBe(true);
    expect(result.needsHumanDecision).toBe(false);
  });

  it("mounts POST /api/exoskeleton/review/dispatch, persists to review-compares.json, and emits lifecycle events", async () => {
    const exoHome = makeTemp("exo-review-home-");
    const ws = makeTemp("exo-review-proj-");
    const webServer = createHttpWebServerAdapter();
    const { sendJson, readJsonBody } = makeJsonHelpers();
    const events: Array<{ name: string; payload: any }> = [];

    const mounted = mountReviewAndGuardRoutes(webServer, {
      exoHome,
      readJsonBody,
      sendJson,
      emitEvent: (name: string, payload: any) => { events.push({ name, payload }); },
      dispatchToHost: async (payload: any) => ({
        ok: true,
        model: payload.model,
        reply: JSON.stringify({
          verdict: payload.model === "gemini-2.5-pro" ? "approve" : "revise",
          summary: `${payload.model} 独立结论`,
          claims: [{ field: "发布状态", value: payload.model === "gemini-2.5-pro" ? "可发布" : "需补测试", citation: "checklist.md:1" }],
        }),
      }),
    });
    cleanups.push(() => mounted.dispose());

    // Invalid input (< 2 targets) returns HTTP 400
    const badRes = await callAdapter(webServer, "POST", "/api/exoskeleton/review/dispatch", {
      topic: "少于两路目标",
      prompt: "检查",
      targets: [{ hostId: "dsh", model: "deepseek-r1" }],
    });
    expect(badRes.status).toBe(400);
    expect(badRes.data.ok).toBe(false);

    // Valid heterogeneous dispatch returns HTTP 200 and writes review-compares.json
    const okRes = await callAdapter(webServer, "POST", "/api/exoskeleton/review/dispatch", {
      topic: "v0.8 发版门禁复核",
      prompt: "确认是否满足发版条件",
      workspaceDir: ws,
      targets: [
        { hostId: "antigravity", model: "gemini-2.5-pro", reviewerId: "rev-g" },
        { hostId: "dsh", model: "deepseek-r1", reviewerId: "rev-d" },
      ],
    });
    expect(okRes.status).toBe(200);
    expect(okRes.data.ok).toBe(true);
    expect(okRes.data.needsHumanDecision).toBe(true);
    expect(okRes.data.conflicts.some((c: any) => c.field === "发布状态")).toBe(true);

    const diskFile = join(exoHome, "tape", "review-compares.json");
    expect(existsSync(diskFile)).toBe(true);
    const saved = JSON.parse(readFileSync(diskFile, "utf8"));
    expect(saved.items.some((it: any) => it.compareId === okRes.data.compareId)).toBe(true);

    const listRes = await callAdapter(webServer, "GET", `/api/exoskeleton/review/compare?workspaceDir=${encodeURIComponent(ws)}`);
    expect(listRes.status).toBe(200);
    expect(listRes.data.items.some((it: any) => it.compareId === okRes.data.compareId)).toBe(true);
    expect(events.map((e) => e.name)).toEqual(expect.arrayContaining(["review.compared", "review.dispatched"]));
  });
});

describe("Open View Slot Reference Template (examples/custom-view-panel)", () => {
  it("scans and classifies workspace files, serves offline previews, blocks path traversal, and validates extension.manifest.json", async () => {
    const ws = makeTemp("exo-view-panel-ws-");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "assets"), { recursive: true });
    mkdirSync(join(ws, "models"), { recursive: true });
    writeFileSync(join(ws, "README.md"), "# 项目说明\n\n这是离线 **Markdown** 预览测试。\n", "utf8");
    writeFileSync(join(ws, "src", "main.ts"), "export const answer = 42;\n", "utf8");
    writeFileSync(join(ws, "config.json"), JSON.stringify({ name: "demo", version: 1 }, null, 2), "utf8");
    writeFileSync(join(ws, "assets", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6" fill="#2563eb"/></svg>', "utf8");
    writeFileSync(join(ws, "models", "sample.glb"), Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00]));
    writeFileSync(join(ws, "misc.unknownext"), "plain fallback note\n", "utf8");

    const panel = await startCustomViewServer({ host: "127.0.0.1", port: 0, defaultWorkspace: ws });
    cleanups.push(() => panel.close());

    // Health + offline HTML (no external CDN URLs)
    const health = await (await fetch(`${panel.origin}/health`)).json();
    expect(health.ok).toBe(true);
    expect(health.id).toBe("custom-view-panel");

    const html = await (await fetch(`${panel.origin}/`)).text();
    expect(html).toContain("registerCustomPreviewRenderer");
    expect(html).not.toMatch(/https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.googleapis)/i);

    // Supports both ?workspace=... and ?workspaceDir=...
    const filesViaWorkspace = await (await fetch(`${panel.origin}/api/files?workspace=${encodeURIComponent(ws)}`)).json();
    const filesViaWorkspaceDir = await (await fetch(`${panel.origin}/api/files?workspaceDir=${encodeURIComponent(ws)}`)).json();
    expect(filesViaWorkspace.ok).toBe(true);
    expect(filesViaWorkspace.totalFiles).toBe(6);
    expect(filesViaWorkspaceDir.totalFiles).toBe(6);

    const catCount = Object.fromEntries(filesViaWorkspace.categories.map((c: any) => [c.id, c.count]));
    expect(catCount).toEqual({ docs: 1, code: 1, media: 2, config: 1, other: 1 });

    // Instant preview for Markdown, JSON, SVG, and 3D model
    const mdPreview = await (await fetch(`${panel.origin}/api/preview?workspace=${encodeURIComponent(ws)}&path=README.md`)).json();
    expect(mdPreview.ok).toBe(true);
    expect(mdPreview.previewKind).toBe("markdown");
    expect(mdPreview.content).toContain("项目说明");

    const jsonPreview = await (await fetch(`${panel.origin}/api/preview?workspace=${encodeURIComponent(ws)}&path=config.json`)).json();
    expect(jsonPreview.ok).toBe(true);
    expect(jsonPreview.previewKind).toBe("json");
    expect(jsonPreview.jsonValid).toBe(true);
    expect(jsonPreview.jsonKeyCount).toBe(2);

    const glbPreview = await (await fetch(`${panel.origin}/api/preview?workspace=${encodeURIComponent(ws)}&path=models/sample.glb`)).json();
    expect(glbPreview.ok).toBe(true);
    expect(glbPreview.previewKind).toBe("3d");
    expect(glbPreview.rawUrl).toContain("/api/raw");

    const rawSvgRes = await fetch(`${panel.origin}/api/raw?workspace=${encodeURIComponent(ws)}&path=assets/logo.svg`);
    expect(rawSvgRes.status).toBe(200);
    expect(rawSvgRes.headers.get("content-type")).toContain("image/svg+xml");

    // Path traversal is strictly blocked
    const escapeRes = await fetch(`${panel.origin}/api/preview?workspace=${encodeURIComponent(ws)}&path=../../package.json`);
    expect(escapeRes.status).toBe(403);

    // extension.manifest.json registers cleanly into Exoskeleton's extension-slots registry
    const manifestPath = join(process.cwd(), "examples", "custom-view-panel", "extension.manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const exoHome = makeTemp("exo-ext-slot-");
    const webServer = createHttpWebServerAdapter();
    const { sendJson, readJsonBody } = makeJsonHelpers();
    const slots = mountExtensionSlotRoutes(webServer, {
      exoHome,
      getOrigin: () => "http://127.0.0.1:12005",
      readJsonBody,
      sendJson,
    });
    cleanups.push(() => slots.dispose());

    const reg = slots.registerExtension({ ...manifest, persist: true });
    expect(reg.ok).toBe(true);
    expect(reg.extension?.id).toBe("custom-view-panel");
    expect(reg.extension?.slot).toBe("view");
    expect(reg.extension?.replaces).toBe("preview");
    expect(reg.extension?.url).toBe("http://127.0.0.1:4179/");
    expect(reg.extension?.passWorkspaceParam).toBe(true);
    expect(existsSync(join(exoHome, "extensions", "custom-view-panel.json"))).toBe(true);
  });

  it("escalates opposing top-level approve vs reject verdicts as a genuine conflict even when claims[] are omitted", async () => {
    const out = await dispatchBlindReview(
      {
        topic: "顶层结论对立分歧测试",
        prompt: "判断是否可以放行。",
        targets: [
          { hostId: "antigravity", model: "model-alpha", reviewerId: "rev-a" },
          { hostId: "dsh", model: "model-beta", reviewerId: "rev-b" },
        ],
      },
      {
        dispatchToHost: async (payload: any) => ({
          ok: true,
          model: payload.model,
          reply: JSON.stringify(
            payload.reviewerId === "rev-a"
              ? { verdict: "approve", summary: "建议放行" }
              : { verdict: "reject", summary: "存在隐患，反对放行" },
          ),
        }),
      },
    );
    expect(out.ok).toBe(true);
    expect(out.compare?.independentMultiModel).toBe(true);
    expect(out.compare?.conflicts.some((c: any) => c.field === "verdict")).toBe(true);
    expect(out.needsHumanDecision).toBe(true);
    expect(out.compare?.decisionReason).toBe("conflicts_detected");
  });

  it("persists POST /api/exoskeleton/review-compares/:compareId/resolve across reload, zeroes overview pending count, and archives legacy timed-out incompleteReviewers records", async () => {
    const exoHome = makeTemp("exo-review-resolve-home-");
    const ws = makeTemp("exo-review-resolve-ws-");
    const otherWs = makeTemp("exo-review-resolve-other-");

    // Pre-seed a legacy timed-out incompleteReviewers record without workspaceDir on disk
    const tapeDir = join(exoHome, "tape");
    mkdirSync(tapeDir, { recursive: true });
    const legacyId = "RC-legacy-timeout-01";
    writeFileSync(
      join(tapeDir, "review-compares.json"),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        items: [
          {
            compareId: legacyId,
            topic: "历史超时盲审任务",
            createdAt: "2026-01-01T00:00:00.000Z",
            independentMultiModel: false,
            sameModelMultiPass: false,
            completedCount: 1,
            insufficientReviewers: true,
            incompleteReviewers: [
              { reviewerId: "rev-codex", model: "gpt-5", hostId: "codex", status: "timeout", error: "单路盲审超时" },
            ],
            agreements: [],
            conflicts: [],
            needsHumanDecision: true,
            decisionReason: "insufficient_effective_reviewers",
            honestyNotice: "有 1 位复核者未响应或未完成，当前仅剩 1 方有效返回，不补造多方一致。",
            reviews: [
              { reviewerId: "rev-dsh", model: "deepseek-r1", hostId: "dsh", status: "completed", verdict: "approve", summary: "已返回检查意见", claims: [] },
              { reviewerId: "rev-codex", model: "gpt-5", hostId: "codex", status: "timeout", error: "单路盲审超时", summary: "", claims: [] },
            ],
          },
        ],
      }, null, 2),
      "utf8",
    );

    const webServer1 = createHttpWebServerAdapter();
    const { sendJson, readJsonBody } = makeJsonHelpers();
    const events: Array<{ name: string; payload: any }> = [];
    const timelineCalls: Array<{ compareId: string; choice: string; note: string }> = [];

    const mounted1 = mountReviewAndGuardRoutes(webServer1, {
      exoHome,
      readJsonBody,
      sendJson,
      emitEvent: (name: string, payload: any) => { events.push({ name, payload }); },
      onReviewResolved: (record: any, resolution: any) => {
        timelineCalls.push({ compareId: record.compareId, choice: resolution.choice, note: resolution.note });
      },
    });
    const resume1 = mountProjectResumeRoutes(webServer1, {
      exoHome,
      readJsonBody,
      sendJson,
      getAllStateSnapshots: () => [{ workspaceDir: ws, state: { questions: [], blueprint: { nodes: [] }, tickets: { columns: {} } } }],
      getReviewCompares: (wsDir: string) => mounted1.listCompares(wsDir)?.items || [],
    });

    // Record a fresh dual-model genuine conflict in ws
    const cmpRes = await callAdapter(webServer1, "POST", "/api/exoskeleton/review/compare", {
      topic: "数据库迁移方案双模型复核",
      workspaceDir: ws,
      reviews: [
        { reviewerId: "rev-a", hostId: "antigravity", model: "gemini-2.5-pro", claims: [{ field: "锁表策略", value: "在线影子表迁移", citation: "db.sql:12" }] },
        { reviewerId: "rev-b", hostId: "dsh", model: "deepseek-r1", claims: [{ field: "锁表策略", value: "停机窗口直接变更", citation: "ops.md:8" }] },
      ],
    });
    expect(cmpRes.status).toBe(200);
    const conflictId = cmpRes.data.compare.compareId as string;
    expect(cmpRes.data.compare.needsHumanDecision).toBe(true);
    expect(isReviewComparePending(cmpRes.data.compare)).toBe(true);

    // Before resolution: overview reports 2 pending review items (fresh conflict + legacy timeout)
    const ovBefore = resume1.buildWorkspacesOverview();
    expect(ovBefore.needHumanCount).toBe(2);

    // Validation: invalid choice -> 400, unknown compareId -> 404, wrong method -> 405, wrong workspace -> 409
    const invalidChoiceRes = await callAdapter(webServer1, "POST", `/api/exoskeleton/review-compares/${encodeURIComponent(conflictId)}/resolve`, {
      choice: "auto_vote",
      workspaceDir: ws,
    });
    expect(invalidChoiceRes.status).toBe(400);

    const notFoundRes = await callAdapter(webServer1, "POST", "/api/exoskeleton/review-compares/RC-does-not-exist/resolve", {
      choice: "dismiss",
      workspaceDir: ws,
    });
    expect(notFoundRes.status).toBe(404);

    const wrongMethodRes = await callAdapter(webServer1, "GET", `/api/exoskeleton/review-compares/${encodeURIComponent(conflictId)}/resolve`);
    expect(wrongMethodRes.status).toBe(405);

    const wrongWsRes = await callAdapter(webServer1, "POST", `/api/exoskeleton/review-compares/${encodeURIComponent(conflictId)}/resolve`, {
      choice: "adopt_a",
      workspaceDir: otherWs,
    });
    expect(wrongWsRes.status).toBe(409);

    // 1) Resolve fresh dual-model conflict with adopt_a + note
    const resConflict = await callAdapter(webServer1, "POST", `/api/exoskeleton/review-compares/${encodeURIComponent(conflictId)}/resolve`, {
      choice: "adopt_a",
      workspaceDir: ws,
      note: "采用影子表方案避免业务中断",
    });
    expect(resConflict.status).toBe(200);
    expect(resConflict.data.ok).toBe(true);
    expect(resConflict.data.compare.needsHumanDecision).toBe(false);
    expect(resConflict.data.compare.resolution).toMatchObject({
      choice: "adopt_a",
      note: "采用影子表方案避免业务中断",
    });
    expect(typeof resConflict.data.compare.resolution.resolvedAt).toBe("string");
    expect(isReviewComparePending(resConflict.data.compare)).toBe(false);
    expect(timelineCalls).toHaveLength(1);
    expect(events.some((e) => e.name === "review.resolved" && e.payload.compareId === conflictId)).toBe(true);

    // Overview count drops from 2 -> 1 (only legacy timeout left)
    expect(resume1.buildWorkspacesOverview().needHumanCount).toBe(1);

    // 2) Archive legacy timed-out incompleteReviewers record with dismiss (even when workspaceDir is passed)
    const resLegacy = await callAdapter(webServer1, "POST", `/api/exoskeleton/review-compares/${encodeURIComponent(legacyId)}/resolve`, {
      choice: "dismiss",
      workspaceDir: ws,
      note: "历史超时记录已人工确认归档",
    });
    expect(resLegacy.status).toBe(200);
    expect(resLegacy.data.ok).toBe(true);
    expect(resLegacy.data.compare.needsHumanDecision).toBe(false);
    expect(resLegacy.data.compare.resolution.choice).toBe("dismiss");

    // Global pending count is now strictly 0
    expect(resume1.buildWorkspacesOverview().needHumanCount).toBe(0);

    // Dispose old instance to simulate full daemon restart and verify persisted state never resurrects
    resume1.dispose();
    mounted1.dispose();

    const webServer2 = createHttpWebServerAdapter();
    const mounted2 = mountReviewAndGuardRoutes(webServer2, { exoHome, readJsonBody, sendJson });
    const resume2 = mountProjectResumeRoutes(webServer2, {
      exoHome,
      readJsonBody,
      sendJson,
      getAllStateSnapshots: () => [{ workspaceDir: ws, state: { questions: [], blueprint: { nodes: [] }, tickets: { columns: {} } } }],
      getReviewCompares: (wsDir: string) => mounted2.listCompares(wsDir)?.items || [],
    });
    cleanups.push(() => { resume2.dispose(); mounted2.dispose(); });

    const reloaded = mounted2.listCompares(ws).items;
    const reloadedConflict = reloaded.find((it: any) => it.compareId === conflictId);
    const reloadedLegacy = reloaded.find((it: any) => it.compareId === legacyId);
    expect(reloadedConflict?.needsHumanDecision).toBe(false);
    expect(reloadedConflict?.resolution?.choice).toBe("adopt_a");
    expect(reloadedLegacy?.needsHumanDecision).toBe(false);
    expect(reloadedLegacy?.resolution?.choice).toBe("dismiss");
    expect(resume2.buildWorkspacesOverview().needHumanCount).toBe(0);

    // Also verify accept_partial and retry choices work cleanly
    const cmp2 = mounted2.recordReviewCompare({
      topic: "同模型复查测试",
      workspaceDir: ws,
      requireIndependentModels: true,
      reviews: [
        { reviewerId: "p1", model: "deepseek-chat", summary: "通过", claims: [{ field: "结论", value: "通过" }] },
        { reviewerId: "p2", model: "deepseek-chat", summary: "通过", claims: [{ field: "结论", value: "通过" }] },
      ],
    });
    expect(cmp2.ok).toBe(true);
    const id2 = cmp2.compare!.compareId;
    const partialRes = await callAdapter(webServer2, "POST", `/api/exoskeleton/review-compares/${encodeURIComponent(id2)}/resolve`, {
      choice: "accept_partial",
      workspaceDir: ws,
    });
    expect(partialRes.status).toBe(200);
    expect(partialRes.data.compare.needsHumanDecision).toBe(false);
    expect(partialRes.data.compare.resolution.choice).toBe("accept_partial");

    const retryRes = await callAdapter(webServer2, "POST", `/api/exoskeleton/review-compares/${encodeURIComponent(id2)}/resolve`, {
      choice: "retry",
      workspaceDir: ws,
      note: "准备换异构模型重跑",
    });
    expect(retryRes.status).toBe(200);
    expect(retryRes.data.compare.needsHumanDecision).toBe(false);
    expect(retryRes.data.compare.resolution.choice).toBe("retry");
    expect(resume2.buildWorkspacesOverview().needHumanCount).toBe(0);
  });

  it("attaches sandbox preview bindings, source session drill-down metadata, diff/metrics, and persists merge_compromise / request_more_evidence resolutions", async () => {
    const exoHome = makeTemp("exo-review-sandbox-home-");
    const ws = makeTemp("exo-review-sandbox-ws-");
    const webServer = createHttpWebServerAdapter();
    const { sendJson, readJsonBody } = makeJsonHelpers();

    const mounted = mountReviewAndGuardRoutes(webServer, {
      exoHome,
      readJsonBody,
      sendJson,
      getWorkspacePreviews: () => [
        { versionId: "pv-a", url: "/api/workbench-v2/preview/pv-a", hostId: "codex" },
        { versionId: "pv-b", url: "http://127.0.0.1:18956/preview/pv-b", hostId: "antigravity" },
      ],
    });
    cleanups.push(() => mounted.dispose());

    // 1. Record comparison with opinions[] alias, explicit previewVersionId + fallback URL completion + unsafe URL rejection
    const cmpRes = await callAdapter(webServer, "POST", "/api/exoskeleton/review/compare", {
      topic: "双方案沙盒并排演示与原会话直钻测试",
      workspaceDir: ws,
      affectedFiles: ["daemon/cockpit-styles.mjs", "daemon/standalone-ui.mjs"],
      opinions: [
        {
          reviewerId: "rev-codex",
          hostId: "codex",
          sourceHostId: "codex",
          sourceSessionId: "codex-sess-01",
          model: "gpt-5",
          verdict: "approve",
          summary: "方案 A：紧凑顶栏 + 暖纸白卡片",
          previewVersionId: "pv-a",
          affectedFiles: ["daemon/cockpit-styles.mjs"],
          diffPreview: "+ --exo-bg: #F7F7F5;\n- --exo-bg: #0f1115;",
          metrics: [
            { label: "首屏耗时", value: "120ms", tone: "ok" },
            { label: "改动文件", value: "2 个", tone: "info" },
          ],
          claims: [{ field: "视觉方案", value: "方案 A 暖纸白", citation: "cockpit-styles.mjs:12" }],
        },
        {
          reviewerId: "rev-agy",
          hostId: "antigravity",
          sourceHostId: "antigravity",
          sourceSessionId: "agy-conv-99",
          model: "gemini-2.5-pro",
          verdict: "revise",
          summary: "方案 B：加大留白并折叠次要控件",
          previewUrl: "javascript:alert(1)", // unsafe URL must be stripped and replaced via workspace binding
          affectedFiles: ["daemon/standalone-ui.mjs"],
          diffPreview: "+ .rail-collapsed { width: 48px; }",
          metrics: [{ label: "信息密度", value: "适中", tone: "ok" }],
          claims: [{ field: "视觉方案", value: "方案 B 宽留白", citation: "standalone-ui.mjs:88" }],
        },
      ],
    });
    expect(cmpRes.status).toBe(200);
    const compare = cmpRes.data.compare;
    expect(compare.needsHumanDecision).toBe(true);
    expect(compare.hasSideBySidePreview).toBe(true);
    expect(compare.previewBindings).toHaveLength(2);
    expect(compare.affectedFiles).toEqual(["daemon/cockpit-styles.mjs", "daemon/standalone-ui.mjs"]);
    expect(compare.opinions).toBeUndefined();
    expect(compare.reviews).toHaveLength(2);

    const opA = compare.reviews[0];
    const opB = compare.reviews[1];
    expect(opA.previewVersionId).toBe("pv-a");
    expect(opA.previewUrl).toBe("/api/workbench-v2/preview/pv-a");
    expect(opA.sourceHostId).toBe("codex");
    expect(opA.sourceSessionId).toBe("codex-sess-01");
    expect(opA.diffPreview).toContain("#F7F7F5");
    expect(opA.metrics).toEqual([
      { label: "首屏耗时", value: "120ms", tone: "ok" },
      { label: "改动文件", value: "2 个", tone: "info" },
    ]);

    expect(opB.previewVersionId).toBe("pv-b");
    expect(opB.previewUrl).toBe("http://127.0.0.1:18956/preview/pv-b");
    expect(opB.sourceHostId).toBe("antigravity");
    expect(opB.sourceSessionId).toBe("agy-conv-99");

    // Conflict positions also expose drill-down & preview links directly
    const visualConflict = compare.conflicts.find((c: any) => c.field === "视觉方案");
    expect(visualConflict.positions[0]).toMatchObject({
      sourceHostId: "codex",
      sourceSessionId: "codex-sess-01",
      previewVersionId: "pv-a",
      previewUrl: "/api/workbench-v2/preview/pv-a",
    });
    expect(visualConflict.positions[1]).toMatchObject({
      sourceHostId: "antigravity",
      sourceSessionId: "agy-conv-99",
      previewVersionId: "pv-b",
    });

    // 2. Resolve with merge_compromise and verify persistence across reload
    const mergeRes = await callAdapter(
      webServer,
      "POST",
      `/api/exoskeleton/review-compares/${encodeURIComponent(compare.compareId)}/resolve`,
      {
        choice: "merge_compromise",
        workspaceDir: ws,
        note: "采用方案 A 暖纸白配色 + 方案 B 48px 可折叠侧栏",
      },
    );
    expect(mergeRes.status).toBe(200);
    expect(mergeRes.data.ok).toBe(true);
    expect(mergeRes.data.compare.needsHumanDecision).toBe(false);
    expect(mergeRes.data.compare.resolution.choice).toBe("merge_compromise");
    expect(isReviewComparePending(mergeRes.data.compare)).toBe(false);

    // 3. Record a second compare with caller previewBindings and resolve via request_more_evidence
    const cmp2Res = await callAdapter(webServer, "POST", "/api/exoskeleton/review/compare", {
      topic: "性能实测数据核对",
      workspaceDir: ws,
      previewBindings: {
        "rev-1": { previewVersionId: "pv-1", previewUrl: "/preview/1" },
        "rev-2": { previewVersionId: "pv-2", previewUrl: "/preview/2" },
      },
      reviews: [
        { reviewerId: "rev-1", hostId: "codex", model: "gpt-5", verdict: "approve", summary: "吞吐提升 20%" },
        { reviewerId: "rev-2", hostId: "dsh", model: "deepseek-r1", verdict: "concern", summary: "缺少冷启动基准数据" },
      ],
    });
    expect(cmp2Res.status).toBe(200);
    expect(cmp2Res.data.compare.hasSideBySidePreview).toBe(true);

    const evidenceRes = await callAdapter(
      webServer,
      "POST",
      `/api/exoskeleton/review-compares/${encodeURIComponent(cmp2Res.data.compare.compareId)}/resolve`,
      {
        choice: "request_more_evidence",
        workspaceDir: ws,
        note: "请补充 3 次冷启动耗时实测后再复核",
      },
    );
    expect(evidenceRes.status).toBe(200);
    expect(evidenceRes.data.compare.needsHumanDecision).toBe(false);
    expect(evidenceRes.data.compare.resolution.choice).toBe("request_more_evidence");

    // Reload from disk and verify both new choices survived atomically
    const webServerReload = createHttpWebServerAdapter();
    const mountedReload = mountReviewAndGuardRoutes(webServerReload, { exoHome, readJsonBody, sendJson });
    cleanups.push(() => mountedReload.dispose());
    const reloaded = mountedReload.listCompares(ws).items;
    expect(reloaded.find((x: any) => x.compareId === compare.compareId)?.resolution?.choice).toBe("merge_compromise");
    expect(reloaded.find((x: any) => x.compareId === cmp2Res.data.compare.compareId)?.resolution?.choice).toBe("request_more_evidence");

    // 4. Object-form metrics & previewVersionId-only auto URL normalization (/api/workbench-v2/preview?workspaceDir=...&versionId=...)
    const cmpObjMetrics = await callAdapter(webServerReload, "POST", "/api/exoskeleton/review/compare", {
      topic: "对象 metrics 透传与预览地址自动规范化",
      workspaceDir: ws,
      reviews: [
        {
          reviewerId: "rev-obj-a",
          hostId: "codex",
          model: "gpt-5",
          verdict: "approve",
          summary: "方案 A",
          previewVersionId: "ver-alpha",
          metrics: { 首屏耗时: "85ms", 改动文件数: 3 },
        },
        {
          reviewerId: "rev-obj-b",
          hostId: "antigravity",
          model: "gemini-2.5-pro",
          verdict: "revise",
          summary: "方案 B",
          previewVersionId: "ver-beta",
          previewUrl: "/api/workbench-v2/preview/content?versionId=ver-beta",
          metrics: [{ label: "内存占用", value: "42MB", tone: "ok" }],
        },
      ],
    });
    expect(cmpObjMetrics.status).toBe(200);
    const cObj = cmpObjMetrics.data.compare;
    expect(cObj.hasSideBySidePreview).toBe(true);
    expect(cObj.opinions).toBeUndefined();
    expect(cObj.reviews[0].metrics).toEqual([
      { label: "首屏耗时", value: "85ms", tone: "neutral" },
      { label: "改动文件数", value: "3", tone: "neutral" },
    ]);
    expect(cObj.reviews[1].metrics).toEqual([{ label: "内存占用", value: "42MB", tone: "ok" }]);
    const expectedUrlA = `/api/workbench-v2/preview?workspaceDir=${encodeURIComponent(ws)}&versionId=ver-alpha`;
    const expectedUrlB = `/api/workbench-v2/preview?workspaceDir=${encodeURIComponent(ws)}&versionId=ver-beta`;
    expect(cObj.reviews[0].previewUrl).toBe(expectedUrlA);
    expect(cObj.reviews[1].previewUrl).toBe(expectedUrlB);

    // 5. project_resume compacts verifiedTickets (recent 5 + totalVerifiedTicketsCount), summarizes reviewConflicts, and stays < 10KB
    const manyDone = Array.from({ length: 18 }, (_, i) => ({
      ticketId: `T-${String(i + 1).padStart(3, "0")}`,
      title: `已验收工单 #${i + 1}：长标题说明用于验证恢复摘要体积控制`,
      deliveryVersion: `v${i + 1}`,
      lastVerification: { verdict: "pass", actor: "qa-bot", testedVersion: `v${i + 1}`, reviewPath: "docs/report.md" },
    }));
    const resumeServer = createHttpWebServerAdapter();
    const resumeMounted = mountProjectResumeRoutes(resumeServer, {
      exoHome,
      readJsonBody,
      sendJson,
      resolveWorkspace: async () => ({
        ok: true,
        workspaceDir: ws,
        kernel: {
          getState: () => ({
            blueprint: { title: "大型研发工程", overview: "推进核心架构升级", nodes: [{ id: "n1" }], scratchpad: [] },
            tickets: { columns: { done: manyDone, inProgress: [], inReview: [], backlog: [] } },
            questions: [],
            previews: { versions: [] },
            timelineTail: [],
          }),
        },
      }),
      getReviewCompares: () => mountedReload.listCompares(ws).items,
    });
    cleanups.push(() => resumeMounted.dispose());
    const resumed = await resumeMounted.buildProjectResume(ws);
    expect(resumed.ok).toBe(true);
    expect(resumed.totalVerifiedTicketsCount).toBe(18);
    expect(resumed.availableDeliverables.totalVerifiedTicketsCount).toBe(18);
    expect(resumed.availableDeliverables.verifiedTickets).toHaveLength(5);
    expect(resumed.availableDeliverables.verifiedTickets[4].ticketId).toBe("T-018");
    const keysOrder = Object.keys(resumed);
    expect(keysOrder.indexOf("nextSuggestedActions")).toBeLessThan(keysOrder.indexOf("availableDeliverables"));
    expect(Buffer.byteLength(JSON.stringify(resumed), "utf8")).toBeLessThan(10 * 1024);
    expect(resumed.reviewConflicts[0]?.reviews).toBeUndefined();
    expect(resumed.reviewConflicts[0]?.compareId).toBeTruthy();
  });
});
