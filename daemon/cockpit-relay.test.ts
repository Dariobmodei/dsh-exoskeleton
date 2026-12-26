import { expect, it } from "vitest";
import { deriveMobileConnection, renderCockpitScript } from "./cockpit-script.mjs";

const frp = { frpc: { running: false }, ingress: { listening: true } };
const lastVerifiedAt = "2026-01-01T00:00:00.000Z";
const authenticated = { deviceId: "sim", entry: "restricted", paired: true, connected: true, lastVerifiedAt };
const relay = { devices: [{ deviceId: "sim", transport: "e2ee_stream", online: true }] };

it("shows an active restricted connection independently of the built-in process", () => {
  expect(deriveMobileConnection(frp, relay, { devices: [authenticated] })).toMatchObject({
    running: false, listening: true, active: true, restricted: true, lastVerifiedAt,
  });
});

it("a retained relay row cannot turn a lost stream into a live connection", () => {
  const stale = { ...authenticated, connected: false, paired: false };
  expect(deriveMobileConnection(frp, relay, { devices: [stale] })).toMatchObject({
    deviceId: "", active: false, lost: true, restricted: false, lastVerifiedAt,
  });
});

it("a past probe, running process, direct connection, or recent poll cannot prove restricted ingress", () => {
  const raw = { frpc: { running: true }, probe: { reachable: true, checked: true } };
  expect(deriveMobileConnection(raw, null, null)).toMatchObject({ running: true, active: false, restricted: false });
  expect(deriveMobileConnection(raw, relay, { devices: [{ ...authenticated, entry: "direct" }] }))
    .toMatchObject({ active: true, restricted: false });
  expect(deriveMobileConnection(raw, { devices: [{ deviceId: "sim", online: true, polling: true }] }, null))
    .toMatchObject({ polling: true, active: false, restricted: false });
});

it("the only public probe is an explicit manual button handler", () => {
  const source = renderCockpitScript();
  const path = "/api/exoskeleton/remote/frp/probe";
  expect(source.split(path)).toHaveLength(2);
  const start = source.indexOf('if ($("frpProbeBtn"))');
  expect(start).toBeGreaterThan(0);
  expect(source.indexOf(path)).toBeGreaterThan(start);
  expect(source.indexOf(path)).toBeLessThan(source.indexOf('if ($("frpCopyInstallBtn"))'));
});
