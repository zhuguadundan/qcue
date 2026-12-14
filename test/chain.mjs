// Offline test: no credentials, no network, real installed middleware + final QQ -> DSH input.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import fs from "node:fs";
import { guard, classify } from "../guard.mjs";
const [prof, role] = process.argv.slice(2);
if (
  !process.env.DSH_HOME ||
  !/^[A-Za-z0-9_-]+$/.test(prof ?? "") ||
  !["main", "helper"].includes(role)
) {
  throw Error(
    "Usage: DSH_HOME=... node test/chain.mjs <profile> <main|helper>",
  );
}
const root =
  process.env.DSH_HOME +
  "/profiles/" +
  prof +
  "/node_modules/@tencent-connect/";
const cfg = {
  profile: prof,
  role,
  appId: "12345",
  groupId: "DEMO_ROOM",
  peerId: "DEMO_PEER",
  peerName: role === "helper" ? "主助手" : "副助手",
  selfIds: [],
};
const dsh = process.env.DSH_ENTRY
  ? (await import("node:url")).pathToFileURL(process.env.DSH_ENTRY).href
  : new URL(
      "../lib/node_modules/@deepseek-ai/dsh/lib/bin.js",
      "file://" + process.execPath,
    ).href;
registerHooks({
  resolve(spec, ctx, next) {
    return next(
      spec,
      spec.startsWith("@deepseek-ai/") ? { ...ctx, parentURL: dsh } : ctx,
    );
  },
});
const { QQBot, runMiddlewareChain } = await import(
  root + "qqbot-nodejs/dist/index.js"
);
QQBot.prototype.start = async function () {};
process.env.QCUE_PROFILE = prof;
// Use a disposable fake profile config, never the reader's QQ credentials.
const temp = fs.mkdtempSync(
  (await import("node:os")).tmpdir() + "/qcue-check-",
);
try {
  fs.mkdirSync(temp + "/private");
  fs.writeFileSync(temp + "/private/" + prof + ".json", JSON.stringify(cfg));
  for (const f of ["preload.mjs", "guard.mjs"])
    fs.copyFileSync(new URL("../" + f, import.meta.url), temp + "/" + f);
  await import(temp + "/preload.mjs");
} finally {
  fs.rmSync(temp, { force: true, recursive: true });
}
const imp = (f) => import(root + "dsh-qqbot/lib/" + f + ".js");
const { setupMiddlewares } = await imp("gateway/middleware-setup"),
  { handleInbound } = await imp("transport/inbound"),
  { ConfigSchema } = await imp("config");
const noop = () => {},
  logger = {
    info: noop,
    warn: noop,
    debug: noop,
    error: () => {
      throw Error("SDK error");
    },
  };
const helper = role === "helper";
const config = ConfigSchema({
  appId: cfg.appId,
  appSecret: "dummy",
  historyLimit: helper ? 8 : 10,
  requireMention: helper,
  messageHandlingMode: "interrupt",
});
const bot = new QQBot({ appId: cfg.appId, appSecret: "dummy", logger });
const calls = [];
const manager = {
  getOrCreate: async () => ({
    agent: {
      status: "idle",
      followup: (m) => calls.push(m.content[0].text),
      whenIdle: async () => {},
    },
  }),
};
setupMiddlewares(bot, config, manager, logger);
await bot.start();
const send = async (content, other = {}) => {
  const messageId = crypto.randomUUID(),
    replyTarget = { scope: "group", targetId: cfg.groupId, msgId: messageId };
  const message = {
    kind: "group",
    groupOpenid: cfg.groupId,
    senderId: "human",
    senderName: "tester",
    content,
    senderIsBot: false,
    rawEventType: "GROUP_MESSAGE_CREATE",
    messageId,
    replyTarget,
    raw: {},
    timestamp: new Date().toISOString(),
    ...other,
  };
  const ctx = {
    bot,
    message,
    replyTarget,
    state: {},
    log: logger,
    receivedAt: Date.now(),
    signal: AbortSignal.timeout(3000),
    stop(r) {
      this.stopped = true;
      this.reason = r;
    },
  };
  const prev = calls.length;
  await runMiddlewareChain(
    [
      ...bot.getMiddlewares(),
      async (ctx) =>
        handleInbound(ctx, manager, config, logger, { register: noop }),
    ],
    ctx,
  );
  return calls.length === prev ? null : calls.at(-1);
};
const self = { rawEventType: "GROUP_AT_MESSAGE_CREATE" };
assert.equal(await send("副助手在吗"), null);
assert.equal(await send("@副助手 帮我查一下"), null);
assert.equal(await send("<@" + cfg.peerId + "> 在吗"), null);
assert.equal(await send("other", { mentions: [{ is_you: false }] }), null);
assert.equal(await send("246810", { senderId: cfg.peerId }), null);
assert.equal(
  await send("robot-never-wakes", {
    ...self,
    senderId: "bot",
    senderIsBot: true,
  }),
  null,
);
const reply = await send("你怎么看副助手刚才的回答？", helper ? self : {});
assert.equal(reply?.split("246810").length, 2);
assert(reply.includes(cfg.peerName));
assert.equal(reply.includes("(@you)"), helper);
assert(
  !(
    await send("both", {
      ...self,
      mentions: [{ is_you: true }, { is_you: false }],
    })
  ).includes("246810"),
);
assert.equal(
  await send("peer", { senderId: cfg.peerId, senderIsBot: true }),
  null,
);
const second = await send("continue", self);
assert(second.includes("peer"));
assert.equal(
  await send("other app / bot", {
    senderIsBot: true,
    rawEventType: "GROUP_AT_MESSAGE_CREATE",
  }),
  null,
);
assert.equal(Boolean(await send("normal")), !helper);
assert.equal(
  classify({ kind: "group", groupOpenid: "other", senderIsBot: true }, cfg),
  "pass",
);
assert.equal(classify({ kind: "c2c", senderId: cfg.peerId }, cfg), "pass");
const target = {
  kind: "group",
  groupOpenid: cfg.groupId,
  senderId: "U",
  content: "hello",
};
assert.equal(classify({ ...target, senderId: cfg.appId }, cfg), "ignore");
assert.equal(classify(target, cfg, true), "observe");
let time = 1;
const g = guard(cfg, false, () => time);
const push = async (content, id, fire = false) => {
  let count = 0;
  const m = {
    ...target,
    content,
    messageId: id,
    ...(fire ? self : { senderIsBot: true }),
  };
  const c = {
    state: { mention: { wasMentioned: fire } },
    message: m,
    stop() {},
  };
  await g.enter(c, () => g.deliver(c, async () => count++));
  return [count, c.state.quote?.text ?? ""];
};
await push("old", "1");
time += 901000;
assert.equal((await push("now", "2", true))[1], "");
for (let i = 0; i < 10; i++) await push("item" + i, "msg" + i);
const [n, h] = await push("now", "3", true);
assert.equal(n, 1);
assert(!h.includes("item1") && h.includes("item2") && h.includes("item9"));
assert.equal((await push("now", "3", true))[0], 0);
await push("x".repeat(8000), "long");
assert((await push("now", "4", true))[1].length < 4050);
console.log(
  prof,
  "PASS offline group routing, directed calls, cross-bot context once, isolation, bounds, TTL and dedup",
);
