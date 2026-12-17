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
