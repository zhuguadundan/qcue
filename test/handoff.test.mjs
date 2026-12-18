import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import fs from "node:fs/promises";
import { openHandoff } from "../handoff.mjs";
import { guard } from "../guard.mjs";

async function fixture(t, extra = {}) {
  const base = await fs.mkdtemp(join(tmpdir(), "qcue-docs-"));
  const roots = [join(base, "workspace"), join(base, "media")];
  for (const r of roots) await fs.mkdir(r);
  let clock = Date.now();
  const now = () => clock;
  const options = {
    enabled: true,
    dir: join(base, "vault"),
    shareSent: true,
    maxMB: 1,
    quotaMB: 2,
    days: 7,
    ...extra,
  };
  const cfg = (a, b) => ({
    profile: a,
    role: a === "A" ? "main" : "helper",
    appId: a,
    groupId: a + "-room",
    peerId: b + "-member",
    peerName: b,
    selfIds: [],
    handoff: { ...options, partnerAppId: b, partnerGroupId: b + "-room" },
  });
  const a = cfg("A", "B"),
    b = cfg("B", "A");
  const clients = [];
  t.after(async () => {
    for (const c of clients) c.close();
    await fs.rm(base, { recursive: true, force: true });
  });
  const open = async (
    config = a,
    download = async (url) => Buffer.from(url),
  ) => {
    const r = await openHandoff(config, { roots, now, download });
    clients.push(r);
    return r;
  };
  const message = (cfg, rest = {}) => ({
    kind: "group",
    senderId: "user",
    groupOpenid: cfg.groupId,
    content: "",
    messageId: crypto.randomUUID(),
    ...rest,
  });
  const file = (cfg, filename = "预算表.csv", url = "A,B\n1,2", fields = {}) =>
    message(cfg, {
      attachments: [{ filename, url, content_type: "text/csv" }],
      ...fields,
    });
  const ask = (client, cfg = b, fields = {}) =>
    client.context(message(cfg, { content: "继续检查文件", ...fields }), {});
  return {
    a,
    b,
    roots,
    open,
    message,
    file,
    ask,
    now,
    advance: (n) => (clock += n),
  };
}
const paths = (text) =>
  text
    .split("\n")
    .filter((x) => x.includes(" B | "))
    .map((x) => x.split(" B | ")[1]);

test("纯附件旁听不调用模型；工作文件跨重启、时间、无关消息，按名称及引用恢复", async (t) => {
  const { a, open, file, ask, advance } = await fixture(t);
  let h = await open();
  h.observe(file(a, "../../计划.csv", "v1", { msgIdx: "first" }));
  assert.equal(await ask(h, { groupId: "foreign" }), "");
  const [path] = paths(await ask(h, a));
  assert.equal(await fs.readFile(path, "utf8"), "v1");
  assert.equal((await fs.stat(path)).mode & 0o777, 0o400);
  assert.equal(
    (await fs.readFile(join(dirname(path), ".qcue.json"), "utf8")).includes(
      "first",
    ),
    false,
  );
  h.close();
  advance(2 * 86400000);
  h = await open();
  h.observe(file(a, "计划.csv", "v2"));
  const both = paths(await ask(h, a, { content: "继续修改计划.csv" }));
  assert.equal(both.length, 2);
  assert.equal(await fs.readFile(both[0], "utf8"), "v2");
  assert.deepEqual(paths(await ask(h, a, { refMsgIdx: "first" })), [path]);
  advance(8 * 86400000);
  assert.equal(await ask(h, a), "");
});

test("源机器人发到指定群成功后才共享实际上传的字节；私聊、其他群、失败和符号链接不归档", async (t) => {
  const { roots, open, a, b, ask } = await fixture(t);
  const A = await open(),
    B = await open(b);
  const localPath = join(roots[0], "result.xlsx");
  await fs.writeFile(localPath, "real contents");
  const target = { scope: "group", targetId: a.groupId };
  let fail = true;
  const bot = {
    sendMedia: async (opts) => {
      if (fail) throw Error("send failed");
      if (opts.buffer) {
        assert.equal(opts.buffer.toString(), "real contents");
        await fs.writeFile(localPath, "modified after upload");
      }
      return { message: { id: "ok" } };
    },
  };
  A.wrapSend(bot);
  await assert.rejects(bot.sendMedia({ target, localPath }));
  fail = false;
  await bot.sendMedia({ target: { ...target, scope: "c2c" }, localPath });
  await bot.sendMedia({ target: { ...target, targetId: "else" }, localPath });
  const link = localPath + ".csv";
  await fs.symlink(localPath, link);
  await bot.sendMedia({ target, localPath: link });
  assert.equal(await ask(B), "");
  await bot.sendMedia({ target, localPath });
  const [p] = paths(await ask(B));
  assert.equal(await fs.readFile(p, "utf8"), "real contents");
  assert.equal(await ask(A, a), "");
  const other = await open({ ...b, groupId: "third" });
  assert.equal(await ask(other, { groupId: "third" }), "");
});

test("空回执、错误文本和归档故障不发布文件，也不改变官方发送结果", async (t) => {
  const { a, b, open, roots, ask } = await fixture(t);
  const A = await open(),
    B = await open(b);
  const localPath = join(roots[0], "reply.csv");
  await fs.writeFile(localPath, "reply");
  const target = { scope: "group", targetId: a.groupId };
  let receipt,
    calls = 0;
  const bot = {
    async sendMedia() {
      calls++;
      return receipt;
    },
  };
  A.wrapSend(bot);
  for (const message of ["upload failed", {}, { id: " " }]) {
    receipt = { message };
    assert.equal(await bot.sendMedia({ target, localPath }), receipt);
  }
  assert.equal(await ask(B), "");
  receipt = { message: { id: "sent" } };
  const warn = t.mock.method(console, "warn", () => {});
  await fs.rm(a.handoff.dir, { recursive: true });
  assert.equal(await bot.sendMedia({ target, localPath }), receipt);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(calls, 4);
});

test("共享直接收到的附件需单独开启；不读取引用或聊天中给的路径", async (t) => {
  const { a, b, open, ask, file, message } = await fixture(t, {
    shareReceived: true,
  });
  const A = await open(),
    B = await open(b);
  A.received(message(a, { content: "请打开 /tmp/demo.csv" }));
  assert.equal(await ask(B), "");
  A.received(file(a, "sample.txt", "file-contents"));
  await ask(A, a);
  assert.equal(paths(await ask(B)).length, 1);
  B.observe(file(b, "sample.txt", "file-contents"));
  const p = paths(await ask(B));
  assert.equal(p.length, 1);
  assert.equal(await fs.readFile(p[0], "utf8"), "file-contents");
});

test("只开启发件共享时，直接收到的附件不会自动发布给另一端", async (t) => {
  const { a, b, open, ask, file } = await fixture(t);
  const A = await open(),
    B = await open(b);
  A.received(file(a));
  assert.equal(paths(await ask(A, a)).length, 1);
  assert.equal(await ask(B), "");
});

test("普通文本链接不下载；超限、失效、危险后缀等不泄漏签名 URL", async (t) => {
  const { a, open, file, message, ask } = await fixture(t);
  let count = 0;
  const h = await open(a, async () => {
    count++;
    throw Error("rkey=private");
  });
  h.observe(message(a, { content: "https://host/evil" }));
  h.observe(file(a, "bad.exe"));
  h.observe(
    file(a, "large.csv", "", {
      attachments: [{ filename: "large.csv", url: "private", size: 2 ** 24 }],
    }),
  );
  h.observe(file(a, "fail.csv", "rkey=private"));
  const text = await ask(h, a);
  assert.equal(count, 1);
  assert.match(text, /未能获取/);
  assert.doesNotMatch(text, /rkey|private/);
  assert.equal(paths(text).length, 0);
});

test("禁用群、撤销权限及会话重置均阻止旧背景和文件再次注入", async (t) => {
  const { a, open, file, message, advance, now } = await fixture(t);
  let calls = 0,
    allowed = false,
    id = "session1";
  const h = await open(a, async () => {
    calls++;
    return Buffer.from("bytes");
  });
  const g = guard(
    a,
    false,
    now,
    h,
    async (c, next) => (allowed ? next() : c.stop("access:blocked")),
    () => id,
  );
  const run = async (m) => {
    let text = "";
    const ctx = {
      message: m,
      state: {},
      stop(r) {
        this.stopped = true;
        this.stopReason = r;
      },
    };
    await g.enter(ctx, () =>
      g.deliver(ctx, async () => {
        text = ctx.state.quote?.text ?? "";
      }),
    );
    return text;
  };
  const incoming = () =>
    file(a, "report.pdf", "url", { senderId: a.peerId, content: "group-only" });
  await run(incoming());
  assert.equal(calls, 0);
  allowed = true;
  advance(2);
  await run(incoming());
  assert.equal(calls, 1);
  assert.match(await run(message(a, { content: "复核文件" })), /report.pdf/);
  advance(2);
  id = "session2";
  assert.equal(await run(message(a, { content: "复核文件" })), "");
  advance(2);
  await run(incoming());
  allowed = false;
  await run(incoming());
  allowed = true;
  advance(3);
  assert.equal(await run(message(a, { content: "复核文件" })), "");
});

test("只读快照有总额限制；文件被替换成链接时不再注入", async (t) => {
  const { a, open, file, ask, advance } = await fixture(t, { quotaMB: 1 });
  const h = await open(a, async (v) => Buffer.alloc(700000, v));
  h.observe(file(a, "v1.txt", "1"));
  await ask(h, a);
  advance(10);
  h.observe(file(a, "v2.txt", "2"));
  const list = paths(await ask(h, a));
  assert.equal(list.length, 1);
  assert.match(list[0], /v2.txt$/);
  await fs.unlink(list[0]);
  await fs.symlink(process.execPath, list[0]);
  assert.equal(await ask(h, a), "");
});

test("模拟交接输入有可读路径；无正文文件不会唤醒旁听方，语音转写也能进入背景", async (t) => {
  const { b, open, file, now, message } = await fixture(t);
  const h = await open(b);
  const g = guard(b, false, now, h, async (c, next) => next());
  let runs = 0;
  const run = async (m) => {
    const c = {
      message: m,
      state: { mention: { wasMentioned: true } },
      stop() {},
    };
    await g.enter(c, () =>
      g.deliver(c, async () => {
        runs++;
      }),
    );
    return c.state.quote?.text ?? "";
  };
  await run(file(b, "data.csv", "sum,42"));
  await run(message(b, { attachments: [{ asr_refer_text: "需要查合计" }] }));
  assert.equal(runs, 0);
  const text = await run(
    message(b, { content: "继续", rawEventType: "GROUP_AT_MESSAGE_CREATE" }),
  );
  assert.equal(runs, 1);
  assert.match(text, /需要查合计/);
  const [p] = paths(text);
  assert.equal(await fs.readFile(p, "utf8"), "sum,42");
  assert.doesNotMatch(text, /sum,42/);
});

test("明确引用没命中时不拿无关文件代替，MIME 缺省文件名，拒绝同尺寸内容替换", async (t) => {
  const { a, open, file, ask } = await fixture(t);
  const h = await open();
  h.observe(
    file(a, "ignored", "", {
      attachments: [{ content_type: "application/pdf", url: "original" }],
    }),
  );
  const [p] = paths(await ask(h, a));
  assert.match(p, /attachment.pdf$/);
  assert.equal(paths(await ask(h, a, { refMsgIdx: "MISSING" })).length, 0);
  await fs.chmod(p, 0o600);
  await fs.writeFile(p, "modified");
  assert.equal(paths(await ask(h, a)).length, 0);
});

test("下载中撤权，不生成可见文件；重启后识别已切换的群会话", async (t) => {
  const { a, now, file, ask, advance } = await fixture(t);
  let ok = true,
    id = "session-a";
  const opts = {
    now,
    permitted: async () => ok,
    session: () => id,
    download: async () => Buffer.from("doc"),
  };
  let h = await openHandoff(a, opts);
  t.after(() => h.close());
  h.observe(file(a));
  ok = false;
  assert.equal(paths(await ask(h, a)).length, 0);
  ok = true;
  advance(500);
  h.observe(file(a));
  assert.equal(paths(await ask(h, a)).length, 1);
  h.close();
  advance(1000);
  id = "session-b";
  h = await openHandoff(a, opts);
  assert.equal(paths(await ask(h, a)).length, 0);
});

test("迟到的旧附件和发布失败的新版都不能挤掉已保存的新文件", async (t) => {
  const { a, open, file, ask, now, advance } = await fixture(t, { quotaMB: 1 });
  const h = await open(a, async () => Buffer.alloc(700000));
  h.observe(file(a, "current.csv"));
  const [current] = paths(await ask(h, a));
  assert.ok(current);
  h.observe(
    file(a, "late.csv", "late", {
      timestamp: new Date(now() - 60000).toISOString(),
    }),
  );
  assert.deepEqual(paths(await ask(h, a)), [current]);
  advance(1000);
  t.mock.method(fs, "rename", async () => {
    throw Error("publish failed");
  });
  h.observe(file(a, "failed.csv"));
  const text = await ask(h, a);
  assert.match(text, /未能获取.*failed.csv/);
  assert.deepEqual(paths(text), [current]);
});

test("双端并发写入后额度仍有效且不残留半成品", async (t) => {
  const { a, b, open, file, ask } = await fixture(t, {
    quotaMB: 1,
    shareReceived: true,
  });
  const down = async (v) => Buffer.alloc(400000, v);
  const A = await open(a, down),
    B = await open(b, down);
  for (let i = 1; i <= 3; i++) {
    A.received(file(a, "a.csv", i));
    B.received(file(b, "b.csv", i + 3));
  }
  await Promise.all([ask(A, a), ask(B, b)]);
  const names = await fs.readdir(a.handoff.dir, { recursive: true });
  assert(!names.some((n) => n.includes("partial-")));
  assert.equal(names.filter((n) => n.endsWith(".csv")).length, 2);
});

test("旁听文本不受旧 8 条和 15 分钟限制；配对码和命令不注入", async (t) => {
  const { b, now, message, advance } = await fixture(t);
  const g = guard(b, false, now);
  async function run(content, fire = false) {
    const c = {
      message: message(b, {
        content,
        ...(fire ? { rawEventType: "GROUP_AT_MESSAGE_CREATE" } : {}),
      }),
      state: { mention: { wasMentioned: fire } },
      stop() {},
    };
    await g.enter(c, () => g.deliver(c, async () => {}));
    return c.state.quote?.text ?? "";
  }
  await run("secret-start");
  await run("AB2K4Z");
  await run("/reset");
  for (let i = 0; i < 12; i++) await run("对照项" + i);
  advance(60 * 60000);
  const text = await run("看看", true);
  assert.match(text, /secret-start/);
  assert.doesNotMatch(text, /AB2K4Z|reset/);
});
