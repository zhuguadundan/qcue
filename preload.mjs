// Loaded by Node before DSH. Never disable or replace the official Cordis plugin.
import { readFileSync, realpathSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { guard } from "./guard.mjs";
import { openHandoff } from "./handoff.mjs";
import { homedir } from "node:os";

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
const dataRoot = process.env.QQBOT_DATA_DIR || join(homedir(), ".dsh-qqbot");
const roots = [join(dataRoot, "workspace"), join(dataRoot, "media")];
const prefs = join(dataRoot, "model-prefs.json");
function session() {
  try {
    return (
      JSON.parse(readFileSync(prefs, "utf8")).sessionIds?.[
        "qqbot:" + cfg.appId + ":group:" + cfg.groupId
      ] ?? ""
    );
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw Error("QCue: failed to check session mapping");
  }
}
// A run can end via stop(), external abort, transport completion or failure.
function release(bot, holder) {
  ++holder.generation;
  holder.started = false;
  const instance = holder.instance;
  holder.instance = undefined;
  bot.sendMedia = holder.sendMedia;
  instance?.close();
}
// Track ownership across queued work: a new guard has a different private turn key.
proto.use = function (...chain) {
  if (String(this.appId) === cfg.appId && !attached.has(this)) {
    const holder = {
      generation: 0,
      sendMedia: this.sendMedia,
      owners: new WeakMap(),
    };
    attached.set(this, holder);
    use.call(this, (ctx, next) => {
      if (!holder.instance) return ctx.stop("qcue:starting");
      if (
        ctx.message.kind === "group" &&
        ctx.message.groupOpenid === cfg.groupId
      )
        holder.owners.set(ctx, holder.instance);
      return holder.instance.enter(ctx, next);
    });
  }
  const holder = attached.get(this);
  if (!holder || limited) return use.apply(this, chain);
  // Direct attachments must pass the official mention, rate, command and answer gates.
  // Insert at registration time, not by mutating the SDK's middleware array.
  for (const fn of chain) {
    use.call(this, fn);
    const source = String(fn);
    if (
      source.includes("questionChannel.tryAnswer(") &&
      source.includes("question-answer")
    ) {
      holder.captureCount = (holder.captureCount ?? 0) + 1;
      use.call(this, (ctx, next) => {
        const owner = holder.owners.get(ctx);
        if (!owner) return next();
        if (owner !== holder.instance) return ctx.stop("qcue:inactive");
        return owner.capture(ctx, next);
      });
    }
  }
  return this;
};
proto.start = async function (...args) {
  if (String(this.appId) !== cfg.appId)
    throw Error("QCue: AppID mismatch; check private config");
  const holder = attached.get(this);
  if (!holder) throw Error("QCue: official middleware not registered");
  if (holder.started) throw Error("QCue: already started");
  holder.started = true;
  const turn = ++holder.generation;
  let files;
  try {
    const chain = this.getMiddlewares?.() ?? [];
    const checks = chain.filter((fn) => {
      const s = String(fn);
      return (
        s.includes("accessPolicy(") &&
        s.includes("currentAccess(") &&
        s.includes("groupMode")
      );
    });
    const gates = chain.filter(
      (fn) =>
        String(fn).includes("mention-gate:") &&
        String(fn).includes("effectiveRequireMention"),
    );
    const restricted =
      limited ||
      checks.length !== 1 ||
      gates.length !== 1 ||
      holder.captureCount !== 1;
    const permitted = async () => {
      if (restricted || turn !== holder.generation) return false;
      let ok = false;
      const ctx = {
        message: { kind: "group", groupOpenid: cfg.groupId },
        state: {},
        log: {},
        stop() {
          ok = false;
        },
      };
      try {
        await checks[0](ctx, async () => {
          ok = true;
        });
      } catch {
        return false;
      }
      return ok;
    };
    if (!holder.mounted) {
      use.call(this, (ctx, next) => {
        const owner = holder.owners.get(ctx);
        if (!owner) return next();
        if (owner !== holder.instance) return ctx.stop("qcue:inactive");
        return owner.deliver(ctx, next);
      });
      const stop = this.stop;
      this.stop = function (...args) {
        release(this, holder);
        return stop.apply(this, args);
      };
      this.on("ready", (data) => {
        const id = data?.user?.id;
        if (valid(id) && id !== cfg.peerId && !cfg.selfIds.includes(id))
          cfg.selfIds.push(id);
      });
      holder.mounted = true;
    }
    // Probe the installed static group policy once, with no message, history or SDK dedup side effects.
    let explicitOnly = restricted;
    if (!restricted && cfg.role === "main") {
      const probe = {
        bot: this,
        message: { kind: "group", groupOpenid: cfg.groupId, content: "" },
        state: {},
        log: {},
        stop() {},
      };
      await gates[0](probe, async () => {});
      explicitOnly = probe.state.mention?.shouldAnswer !== true;
    }
    if (!restricted && turn === holder.generation) {
      try {
        files = await openHandoff(cfg, { roots, permitted, session });
      } catch {
        console.warn("[qcue] handoff unavailable; using text only");
      }
    }
    if (turn !== holder.generation) {
      files?.close();
      return;
    }
    holder.instance = guard(
      cfg,
      restricted,
      Date.now,
      files,
      checks[0],
      session,
      explicitOnly,
    );
    files?.wrapSend(this);
    console.info(
      "[qcue] attached",
      cfg.role,
      plugin.version,
      sdk.version,
      restricted ? "mention-only" : "normal",
      files ? "files:on" : "files:off",
    );
    return await start.apply(this, args);
  } finally {
    if (turn === holder.generation) {
      if (!holder.instance) files?.close();
      release(this, holder);
    }
  }
};
