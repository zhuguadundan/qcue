import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, guard } from "../guard.mjs";
const main = {
  role: "main",
  appId: "1234",
  groupId: "room",
  peerName: "副助手",
  peerId: "B",
  selfIds: ["me"],
};
const helper = {
  ...main,
  role: "helper",
  peerName: "主助手",
  appId: "5678",
  peerId: "A",
};
const m = {
  kind: "group",
  senderId: "human",
  groupOpenid: "room",
  content: "今天聊什么？",
};
const self = { rawEventType: "GROUP_AT_MESSAGE_CREATE" };
for (const [title, patch, result] of [
  ["普通消息", {}, "respond"],
  ["自己回声", { senderId: "me" }, "ignore"],
  ["非目标群", { groupOpenid: "other" }, "pass"],
  ["私聊", { kind: "c2c" }, "pass"],
  ["另一机器人真实 @ 我", { senderIsBot: true, ...self }, "observe"],
  ["已知对方缺 bot 标记", { senderId: "B" }, "observe"],
  ["只 @ 别人", { mentions: [{ is_you: false }] }, "observe"],
  [
    "两者同时被点名",
    { mentions: [{ is_you: false }, { is_you: true }] },
    "respond",
  ],
  ["只提及名字", { content: "你怎么看副助手说的？" }, "respond"],
  ["直接叫副助手", { content: "副助手在吗" }, "observe"],
  ["手打 @", { content: "@副助手 在吗" }, "observe"],
  ["结构化标记", { content: "<@B> hi" }, "observe"],
  ["真实 @ 本人", self, "respond"],
])
  test(title, () => assert.equal(classify({ ...m, ...patch }, main), result));
test("副助手不因名字被唤醒，升级保护禁止主助手自动接话", () => {
  assert.equal(classify({ ...m, content: "@副助手" }, helper), "observe");
  assert.equal(classify({ ...m, ...self }, helper), "respond");
  assert.equal(classify(m, main, true), "observe");
});
test("副助手：全量事件按已校准的收件人标识识别首尾 @，不改严格降级规则", () => {
  for (const field of ["member_openid", "user_openid", "id"]) {
    const target = { [field]: "me", scope: "single" };
    for (const content of ["<@me> 生成 Word", "生成 Word <@me>"]) {
      const msg = { ...m, content, mentions: [target] };
      assert.equal(classify(msg, helper), "respond");
      assert.equal(classify(msg, helper, true), "observe");
      for (const patch of [
        { is_you: false },
        { bot: false },
        { scope: "all" },
        { [field]: "someone" },
      ])
        assert.equal(
          classify({ ...msg, mentions: [{ ...target, ...patch }] }, helper),
          "observe",
        );
      assert.equal(classify({ ...msg, mentions: [] }, helper), "observe");
      assert.equal(classify({ ...msg, senderIsBot: true }, helper), "observe");
    }
  }
});
test("诊断不记录正文、身份或原始停止信息", async (t) => {
  const lines = [];
  t.mock.method(console, "info", (...args) => lines.push(args.join(" ")));
  const g = guard({ ...helper, diagnosticsUntil: Date.now() + 60000 });
  const ctx = {
    message: {
      ...m,
      ...self,
      content: "private-body",
      senderId: "private-sender",
      messageId: "private-message",
    },
    state: {},
    stop() {},
  };
  await g.enter(ctx, async () => {
    ctx.stopped = true;
    ctx.stopReason = "access:private-sender";
  });
  assert.equal(lines.length, 2);
  assert.match(lines[1], /stop access/);
  assert(!lines.join("").includes("private"));
});
test("旁听、过期、仅注入一次、保留真实引用、无重复唤醒", async () => {
  let t = 1;
  const g = guard(main, false, () => t);
  const calls = [];
  async function run(id, body, peer = false) {
    const ctx = {
      message: {
        ...m,
        messageId: id,
        content: body,
        senderId: peer ? "B" : "human",
      },
      state: { quote: { text: "真实引用" } },
      stop() {},
    };
    await g.enter(ctx, () =>
      g.deliver(ctx, async () => calls.push(ctx.state.quote.text)),
    );
  }
  await run("1", "old", true);
  t += 86401000;
  await run("2", "example", true);
  assert.equal(calls.length, 0);
  await run("3", "你怎么看");
  await run("3", "你怎么看");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /example/);
  assert.doesNotMatch(calls[0], /old/);
  assert.match(calls[0], /真实引用/);
  await run("4", "next");
  assert.equal(calls[1], "真实引用");
});

// Exercise the real enter/deliver boundary, including asynchronous access checks.
function fixture({ authorize, files, session, config = helper } = {}) {
  const g = guard(config, false, Date.now, files, authorize, session);
  const calls = [];
  async function send(patch = {}, beforeDelivery = () => {}) {
    const message = { ...m, messageId: crypto.randomUUID(), ...patch };
    const ctx = {
      message,
      state: { mention: { wasMentioned: true } },
      stop(reason) {
        this.stopped = true;
        this.stopReason = reason;
      },
    };
    await g.enter(ctx, async () => {
      await beforeDelivery();
      return g.deliver(ctx, async () =>
        calls.push(ctx.state.quote?.text ?? ""),
      );
    });
    return ctx;
  }
  return { send, calls, g };
}
test("旁听和 @ 升级使用同一发送者判定；不可跨人、跨会话或从机器人升级", async () => {
  let id = "one";
  const { send, calls } = fixture({ session: () => id });
  const raw = (sender) => ({
    senderId: undefined,
    raw: { author: { member_openid: sender } },
  });
  await send({ messageId: "different", ...raw("u1") });
  await send({ messageId: "different", ...raw("u2"), ...self });
  await send({ messageId: "bot", senderIsBot: true });
  await send({ messageId: "bot", ...self });
  await send({ messageId: "old" });
  id = "two";
  await send({ messageId: "old", ...self });
  assert.equal(calls.length, 0);
  await send({ messageId: "new", ...raw("u1") });
  await send({ messageId: "new", ...raw("u1"), ...self });
  await send({ messageId: "new", ...raw("u1"), ...self });
  assert.deepEqual(calls, [""]);
});
test("异步授权期间切换会话：迟到的旁听文本和附件不能写入新会话", async () => {
  let id = "one",
    observed = 0;
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const { send, calls } = fixture({
    session: () => id,
    files: {
      async reset() {},
      async context() {
        return "";
      },
      observe() {
        observed++;
      },
    },
    authorize: async (ctx, next) => {
      if (ctx.message.messageId === "late") {
        entered.resolve();
        await release.promise;
      }
      await next();
    },
  });
  const old = send({ messageId: "late", content: "stale" });
  await entered.promise;
  id = "two";
  await send(self);
  release.resolve();
  await old;
  await send(self);
  assert.equal(observed, 0);
  assert.deepEqual(calls, ["", ""]);
});
test("仅文本也在真正交付前复核访问权限；失效时清除旁听", async () => {
  let allowed = true;
  const { send, calls } = fixture({
    authorize: (c, next) => (allowed ? next() : c.stop("access:disabled")),
  });
  await send({ content: "protected" });
  await send(self, () => {
    allowed = false;
  });
  allowed = true;
  await send(self);
  assert.deepEqual(calls, [""]);
});
test("排队中或等待文件时切换会话，旧请求不向新会话交付", async () => {
  for (const file of [false, true]) {
    let id = "one";
    const files = file
      ? {
          async reset() {},
          observe() {},
          async context() {
            id = "two";
            return "old attachment";
          },
        }
      : undefined;
    const { send, calls } = fixture({ files, session: () => id });
    await send({ content: "old" });
    await send(self, () => {
      if (!file) id = "two";
    });
    assert.equal(calls.length, 0);
    await send(self);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(calls[0], /群成员/);
  }
});
test("关闭后异步返回的授权结果不能继续投递", async () => {
  const { send, calls, g } = fixture({
    authorize: async (_, next) => {
      await next();
      g.close();
    },
  });
  await send(self);
  assert.equal(calls.length, 0);
});
test("正文紧贴点名或尾部带点名时，命令、疑似配对码不进入旁听；保留机器人数字", async () => {
  const { send, calls } = fixture();
  for (const content of [
    "<@!peer>/new hidden",
    "/reset <@peer>",
    "<@peer>AB2K4Z",
    "AB2K4Z<@peer>",
    "234567",
    "A.B-2 K4Z",
    "配对码：AB2K4Z",
    "<@peer> @其他 /clear hidden",
  ])
    await send({ content });
  await send({ senderIsBot: true, content: "234568" });
  await send(self);
  assert.match(calls[0], /234568/);
  assert.doesNotMatch(calls[0], /hidden|reset|AB2K4Z|234567|K4Z/);
});
test("群内 @全体、冲突标志或仅在正文中复制标记，不能靠标识兜底唤醒", () => {
  for (const patch of [
    { mentions: [{ scope: "all", is_you: true }] },
    {
      mentions: [{ id: "me", is_you: false }],
      raw: { mentions: [{ id: "me" }] },
    },
    { mentions: [{ id: "me", member_openid: "someone" }] },
    { mentions: [{ scope: "unknown", id: "me" }] },
    { content: "<@me>" },
    {
      senderId: "human",
      raw: { author: { member_openid: helper.peerId } },
      ...self,
    },
  ])
    assert.notEqual(classify({ ...m, ...patch }, helper), "respond");
});
test("主助手让出正文末尾明确手打的伙伴名，但不阻断对话中普通提及", () => {
  assert.equal(
    classify({ ...m, content: "整理成文档＠副助手" }, main),
    "observe",
  );
  assert.equal(
    classify({ ...m, content: "请问副助手今天说过什么？" }, main),
    "respond",
  );
});
test("附件等待期间请求超时，未投递的旁听能重试，不误清整个文件库", async () => {
  let resets = 0,
    request;
  const files = {
    observe() {},
    async reset() {
      resets++;
    },
    async context() {
      if (request) {
        request.stop("concurrency:processing-timeout");
        request = null;
      }
      return "";
    },
  };
  const g = guard(helper, false, Date.now, files, async (c, next) => next());
  const calls = [];
  const send = async function (patch, abort = false) {
    const c = {
      message: { ...m, ...patch },
      state: { mention: { wasMentioned: true } },
      stop(r) {
        this.stopped = true;
        this.stopReason = r;
      },
    };
    if (abort) request = c;
    await g.enter(c, () =>
      g.deliver(c, async () => calls.push(c.state.quote?.text ?? "")),
    );
  };
  await send({ content: "retain me" });
  await send(self, true);
  await send(self);
  assert.equal(resets, 0);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /retain me/);
});
test("诊断到期后目标群、其他群和私聊均不留决策记录", async (t) => {
  const log = t.mock.method(console, "info", () => {});
  let clock = 10;
  const g = guard({ ...helper, diagnosticsUntil: 11 }, false, () => clock);
  const send = (message) =>
    g.enter({ message, state: {}, stop() {} }, async () => {});
  await send({ ...m, groupOpenid: "outside" });
  await send({ ...m, kind: "c2c" });
  assert.equal(log.mock.callCount(), 0);
  await send(m);
  clock = 11;
  await send(m);
  assert.equal(log.mock.callCount(), 1);
});
