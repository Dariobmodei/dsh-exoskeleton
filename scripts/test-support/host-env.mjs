import { isAbsolute, join } from "node:path";

// A test worker may itself be an agent. Start its subprocesses in the
// fixture's profile. Each case supplies only its own host identities.
export function testHostEnv(home, overrides = {}) {
  if (typeof home !== "string" || !isAbsolute(home)) throw new Error("A temporary absolute home is required");
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: home, TMP: home, TMPDIR: home, CODEX_HOME: join(home, ".codex"),
    EXOSKELETON_HOME: home, EXOSKELETON_RUNTIME_FILE: join(home, "runtime.json"),
    EXOSKELETON_NO_AUTO_START: "1", NODE_ENV: "test",
    EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY: "1", EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY: "0",
  };
  // The absolute Node executable needs no PATH or host launch options.
  for (const key of ["SystemRoot", "windir", "SystemDrive"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, ...overrides };
}
