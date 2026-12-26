/** A room record lives inside its own immutable ticket event.
 * Never follow a path or copy a host envelope, attachment, transport token or worker packet here.
 */
import { redactRoomPaths } from "./room-public.mjs";
type RecordKind = "dispatch" | "submit" | "review";
type RecordRef = { version?: string; previewVersionId?: string; verificationId?: string };
type Line = string | string[] | undefined;
const id = (value?: string) => typeof value === "string" && /^[\w.-]{1,120}$/.test(value) ? value : undefined;
const plain = (v: unknown): string => typeof v === "string" ? v.trim() : "";
function publicText(body: string) {
  // Keep ordinary project-relative references. Withhold local absolute paths and embedded credentials.
  return redactRoomPaths(body.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ""))
    .replace(/\b(?:https?|wss?):\/\/[^/\s@]+:[^/\s@]+@/gi, "〔连接信息已省略〕")
    .replace(/\b(?:authorization\s*:\s*(?:bearer|basic)\s+|(?:api[_-]?key|password|access[_-]?token|refresh[_-]?token|private[_-]?key)\s*[:=]\s*)[^\s,，。;]+/gi, "〔凭据已省略〕");
}
function snapshot(type: RecordKind, sections: [string, Line][], refs: RecordRef = {}) {
  const utf16Limit = 88000;
  let body = "";
  for (const [name, value] of sections) {
    const text = Array.isArray(value) ? value.map(plain).filter(Boolean).map(s => "• " + s).join("\n") : plain(value);
    if (!text) continue;
    body += (body ? "\n\n" : "") + name + "\n" + text;
    if (body.length > utf16Limit) break;
  }
  const excerpted = body.length > utf16Limit;
  const clean = publicText(body.slice(0, utf16Limit).replace(/[\ud800-\udbff]$/, ""));
  return { roomRecord: {
    schema: "exo.room-record.v1", type, text: clean, ...(excerpted ? { excerpted: true } : {}),
    ...(id(refs.version) ? { version: refs.version } : {}),
    ...(id(refs.verificationId) ? { verificationId: refs.verificationId } : {}),
    ...(id(refs.previewVersionId) ? { previewVersionId: refs.previewVersionId } : {}),
  } };
}
export function taskRecord(title: string, task: string | undefined, note?: string, preview?: string, verify?: string) {
  return snapshot("dispatch", [["任务", title], ["施工要求", task], ["补充说明", note], ["验收提示", verify]],
    { previewVersionId: preview });
}
export function submissionRecord(version: string, guide: string) {
  const preview = /<!-- exo-preview ([\w.-]+) [a-f0-9]{64} -->/.exec(guide)?.[1];
  return snapshot("submit", [["使用与复验说明", guide.replace(/<!-- exo-[^\r\n]*? -->/g, "")]],
    { version, previewVersionId: preview });
}
export function reviewRecord(version: string | undefined, report: string, missing: string[], blue: string | undefined,
    v?: { id: string; environment?: string; operations?: string[]; coveredScope?: string[]; uncoveredScope?: string[] }) {
  // The report comes first so the reason for a failure is visible even on the narrowest client.
  return snapshot("review", [
    ["验收意见", report], ["仍有阻塞", missing], ["未覆盖", v?.uncoveredScope], ["操作", v?.operations],
    ["已覆盖", v?.coveredScope], ["环境", v?.environment], ["蓝图核对", blue],
  ], { version, verificationId: v?.id });
}
