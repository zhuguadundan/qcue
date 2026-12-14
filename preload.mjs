// Loaded by Node before DSH. Never disable or replace the official Cordis plugin.
import { readFileSync, realpathSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { guard } from "./guard.mjs";

// Resolve the SDK from the plugin, not a second copy installed in this repository.
function pkg(from, id) {
  const path = createRequire(from)
    .resolve.paths(id)
    ?.map((p) => join(p, id, "package.json"))
    .find((p) => existsSync(p));
  if (!path) throw new Error("QCue: missing " + id + " in this DSH profile");
  const file = realpathSync(path);
  const meta = JSON.parse(readFileSync(file, "utf8"));
  const entry = meta.exports?.["."]?.import ?? meta.main;
  if (typeof entry !== "string")
    throw new Error("QCue: unknown entry for " + id);
  return {
    file,
    version: meta.version,
    entry: pathToFileURL(join(dirname(file), entry)).href,
  };
}

const profile = process.env.QCUE_PROFILE;
const home = process.env.DSH_HOME;
if (!/^[a-zA-Z0-9_-]+$/.test(profile ?? "") || !isAbsolute(home ?? ""))
  throw new Error("QCue requires QCUE_PROFILE and an absolute DSH_HOME");
// Do not forward our preload to child Node processes launched by the agent.
const ownOpt = "--import=" + import.meta.filename;
if (process.env.NODE_OPTIONS) {
  const options = process.env.NODE_OPTIONS.split(/\s+/).filter(
    (item) => item !== ownOpt,
  );
  if (options.length) process.env.NODE_OPTIONS = options.join(" ");
  else delete process.env.NODE_OPTIONS;
}
delete process.env.QCUE_PROFILE;
const file = new URL("./private/" + profile + ".json", import.meta.url);
let cfg;
try {
  cfg = JSON.parse(readFileSync(file, "utf8"));
} catch {
  throw new Error("QCue: missing or invalid private/" + profile + ".json");
}
const valid = (v) =>
  typeof v === "string" &&
  v.trim().length > 0 &&
  v === v.trim() &&
  !v.startsWith("REPLACE_");
if (
  cfg?.profile !== profile ||
  !["main", "helper"].includes(cfg.role) ||
  ![cfg.appId, cfg.groupId, cfg.peerId, cfg.peerName].every(valid) ||
  !Array.isArray(cfg.selfIds) ||
  !cfg.selfIds.every(valid) ||
  cfg.selfIds.includes(cfg.peerId) ||
  cfg.appId === cfg.peerId
)
  throw new Error(
    "QCue: fill in the receiver-specific configuration (see examples)",
  );

const plugin = pkg(
  join(home, "profiles", profile, "package.json"),
  "@tencent-connect/dsh-qqbot",
);
const sdk = pkg(plugin.file, "@tencent-connect/qqbot-nodejs");
const { QQBot } = await import(sdk.entry);
const proto = QQBot?.prototype;
if (
  typeof proto?.use !== "function" ||
  typeof proto?.start !== "function" ||
  typeof proto?.on !== "function"
)
  throw new Error("QCue: QQ SDK API changed; check the adapter before startup");
const { use, start } = proto;
const limited = plugin.version !== "0.5.6" || sdk.version !== "1.1.0";
const attached = new WeakMap();
proto.use = function (...chain) {
  if (String(this.appId) === cfg.appId && !attached.has(this)) {
    const instance = guard(cfg, limited);
    attached.set(this, instance);
    use.call(this, instance.enter);
  }
  return use.apply(this, chain);
};
proto.start = async function (...args) {
  if (String(this.appId) !== cfg.appId)
    throw new Error("QCue: AppID mismatch; check private config");
  const instance = attached.get(this);
  if (!instance) throw new Error("QCue: official middleware not registered");
  if (!instance.started) {
    use.call(this, instance.deliver);
    this.on("ready", (data) => {
      const id = data?.user?.id;
      if (id && id !== cfg.peerId && !cfg.selfIds.includes(id))
        cfg.selfIds.push(id);
    });
    instance.started = true;
    console.info(
      "[qcue] attached",
      cfg.role,
      plugin.version,
      sdk.version,
      limited ? "mention-only" : "normal",
    );
  }
  return start.apply(this, args);
};
