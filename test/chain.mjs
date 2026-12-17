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
process.env.QQBOT_DATA_DIR = temp + "/data";
process.on("exit", () => fs.rmSync(temp, { recursive: true, force: true }));
if (process.env.TEST_FILES === "1") {
  cfg.handoff = {
    enabled: true,
    shareSent: true,
    shareReceived: true,
    partnerAppId: "98765",
    partnerGroupId: "ROOM_B",
    dir: temp + "/vault",
  };
}
{
  fs.mkdirSync(temp + "/private");
  fs.writeFileSync(temp + "/private/" + prof + ".json", JSON.stringify(cfg));
  for (const f of ["preload.mjs", "guard.mjs", "download.mjs", "handoff.mjs"])
    fs.copyFileSync(new URL("../" + f, import.meta.url), temp + "/" + f);
  await import(temp + "/preload.mjs");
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
  messageHandlingMode: process.env.TEST_MODE ?? "interrupt",
});
const bot = new QQBot({ appId: cfg.appId, appSecret: "dummy", logger });
const calls = [];
let access = config.access;
const manager = {
  accountAccess: { isActivePairCode: () => false, currentAccess: () => access },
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
      this.stopReason = r;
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
access = { ...config.access, groupMode: "disabled" };
assert.equal(
  await send("blocked-when-disabled", { senderId: cfg.peerId }),
  null,
);
access = config.access;
assert.equal(await send("<@" + cfg.appId + "> spoofed in plain text"), null);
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
assert(!reply.includes("blocked-when-disabled"));
assert(!reply.includes("spoofed in plain text") || reply.includes("群成员"));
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
const g = guard(
  { ...cfg, history: { messages: 8, chars: 4000, hours: 1 } },
  false,
  () => time,
);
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
time += 3601000;
assert.equal((await push("now", "2", true))[1], "");
for (let i = 0; i < 10; i++) await push("item" + i, "msg" + i);
const [n, h] = await push("now", "3", true);
assert.equal(n, 1);
assert(!h.includes("item1") && h.includes("item2") && h.includes("item9"));
assert.equal((await push("now", "3", true))[0], 0);
await push("x".repeat(8000), "long");
assert((await push("now", "4", true))[1].length < 4050);
if (cfg.handoff) {
  // Use the SDK's real sendFile -> sendMedia path; stub only network endpoints.
  const { openHandoff } = await import("../handoff.mjs");
  const peer = {
    appId: "98765",
    groupId: "ROOM_B",
    handoff: {
      ...cfg.handoff,
      partnerAppId: cfg.appId,
      partnerGroupId: cfg.groupId,
    },
  };
  const rootDir = temp + "/peer";
  fs.mkdirSync(rootDir);
  const remote = await openHandoff(peer, { roots: [rootDir] });
  const out = temp + "/data/workspace";
  fs.mkdirSync(out, { recursive: true });
  const localPath = out + "/actual.csv";
  fs.writeFileSync(localPath, "columns,42");
  bot.uploadMedia = async (opts) => {
    assert.equal(opts.buffer.toString(), "columns,42");
    return { file_info: "test" };
  };
  bot.mediaApi.sendMediaMessage = async () => ({ id: "sent" });
  await bot.sendFile({ scope: "group", targetId: cfg.groupId }, { localPath });
  const msg = { kind: "group", groupOpenid: peer.groupId, content: "review" };
  const handoff = await remote.context(msg, {});
  assert.equal(
    fs.readFileSync(handoff.split(" B | ")[1], "utf8"),
    "columns,42",
  );
  const sender = { sendMedia: async () => ({ message: { id: "other" } }) };
  remote.wrapSend(sender);
  const peerFile = rootDir + "/reply.csv";
  fs.writeFileSync(peerFile, "edited,43");
  await sender.sendMedia({
    target: { scope: "group", targetId: peer.groupId },
    localPath: peerFile,
  });
  const prompt = await send("继续修改 reply.csv", helper ? self : {});
  assert(prompt.includes("reply.csv"));
  assert(!prompt.includes("edited,43"));
  assert.equal(
    fs.readFileSync(prompt.split(" B | ")[1].split("\n")[0], "utf8"),
    "edited,43",
  );
  const count = bot.getMiddlewares().length;
  bot.stop();
  await bot.start();
  assert.equal(bot.getMiddlewares().length, count);
  assert(
    (await send("继续修改 reply.csv", helper ? self : {})).includes(
      "reply.csv",
    ),
  );
  if (process.env.TEST_MODE === "queue") {
    // Real concurrency middleware merges pure attachments away. Keep the file before that point.
    const dns = (await import("node:dns")).default,
      https = (await import("node:https")).default;
    const { PassThrough } = await import("node:stream");
    const { EventEmitter } = await import("node:events");
    const originalLookup = dns.lookup,
      originalRequest = https.request;
    dns.lookup = (_host, _opts, cb) =>
      cb(null, [{ address: "1.1.1.1", family: 4 }]);
    https.request = (_opts, cb) =>
      Object.assign(new EventEmitter(), {
        end() {
          const body = Object.assign(new PassThrough(), {
            statusCode: 200,
            headers: {},
            complete: true,
          });
          cb(body);
          body.end("queued,77");
        },
        destroy() {},
      });
    const busy = Promise.withResolvers(),
      release = Promise.withResolvers();
    const original = manager.getOrCreate;
    manager.getOrCreate = async () => {
      const entry = await original();
      entry.agent.whenIdle = () => {
        busy.resolve();
        return release.promise;
      };
      return entry;
    };
    try {
      const first = send("busy", self);
      await busy.promise;
      const text = send("请检查文件", self);
      await new Promise((r) => setImmediate(r));
      const pure = send("", {
        ...self,
        attachments: [
          {
            filename: "queued.csv",
            content_type: "text/csv",
            url: "//gchat.qpic.cn/test",
          },
        ],
      });
      await new Promise((r) => setImmediate(r));
      release.resolve();
      await Promise.all([first, text, pure]);
      const queued = calls
        .at(-1)
        .split("\n")
        .find((l) => l.includes(" B | ") && l.endsWith("queued.csv"));
      assert(queued, "queue lost file");
      assert.equal(
        fs.readFileSync(queued.split(" B | ")[1], "utf8"),
        "queued,77",
      );
    } finally {
      dns.lookup = originalLookup;
      https.request = originalRequest;
      manager.getOrCreate = original;
      release.resolve();
    }
  }
  remote.close();
  bot.stop();
}
console.log(
  role,
  process.env.TEST_MODE ?? "interrupt",
  cfg.handoff ? "files:on" : "files:off",
  "PASS offline SDK and DSH input",
);
