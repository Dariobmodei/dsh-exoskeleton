// Shared by immutable event snapshots and legacy projections. Match a local
// path at a token boundary, never a /home or /tmp component inside a URL or
// a project-relative path. No filesystem lookup or environment expansion.
const address = /https?:\/\/[^\s<>"'\x60，。；、）】]+|(?<![\w.\\/%~-])(?:file:\/+|[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:home|Users|root|var|tmp|mnt|private|data|storage|etc|opt|srv|Volumes)\/)[^\s"'<>，。；、（）【】\x60()[\]]*/giu;
const marker = "〔本机路径已省略〕";

export function redactRoomPaths(value) {
  if (typeof value !== "string" || !value) return value;
  const tokens=new RegExp(address);
  let start=0, result="", item;
  while ((item=tokens.exec(value))) {
    const token=item[0];
    if (/^https?:/i.test(token)) continue;
    // Preserve following prose and references. Support common Windows
    // directory and filename spaces, including "Program Files" and UNC.
    let n = tokens.lastIndex;
    const drive = /^[a-z]:\\|^\\\\/i.test(token);
    if (drive) {
      const part = /[ \t]+([^\s"'<>，。；、（）【】\x60()[\]]+)/gy;
      while (n < value.length && !/\.[\w-]{1,16}$/.test(value.slice(Math.max(0,n-17),n))) {
        part.lastIndex=n;
        const match=part.exec(value);
        if (!match || /[:/]/.test(match[1]) ||
            (!match[1].includes("\\") && !/^[^\\]+\.[\w-]{1,16}$/.test(match[1]))) break;
        n=part.lastIndex;
      }
    }
    result+=value.slice(start,item.index)+marker;
    start=tokens.lastIndex=n;
  }
  return start ? result + value.slice(start) : value;
}
