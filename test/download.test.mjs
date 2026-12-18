import assert from "node:assert/strict";
import dns from "node:dns";
import https from "node:https";
import { EventEmitter, getEventListeners } from "node:events";
import { isIP } from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { downloadQQ } from "../download.mjs";

const url = "https://multimedia.nt.qq.com.cn/download?id=42&rkey=SECRET%2B%3D";
const options = { maxBytes: 4 };
const publicIP = "1.1.1.1";
const publicV6 = "2606:4700:4700::1111";

// Every test stubs both OS resolution and HTTPS before invoking downloadQQ.
function offline(
  t,
  { ips = [publicIP], status = 200, headers = {}, body } = {},
) {
  const lookup = t.mock.method(dns, "lookup", (_name, _opts, callback) => {
    const records = ips.map((address) => ({ address, family: isIP(address) }));
    queueMicrotask(() => callback(null, records));
  });
  const res = Object.assign(new PassThrough(), {
    statusCode: status,
    headers,
    complete: true,
  });
  const req = Object.assign(new EventEmitter(), {
    destroyed: false,
    destroy() {
      this.destroyed = true;
    },
  });
  const request = t.mock.method(https, "request", (_opts, receive) => {
    req.end = () =>
      queueMicrotask(() => {
        receive(res);
        if (body) body(res);
        else if (!res.destroyed) {
          res.write(Buffer.from([0, 255]));
          res.end("ok");
        }
      });
    return req;
  });
  return { lookup, request, req, res };
}

function safeError(error) {
  assert.doesNotMatch(error.stack, /SECRET|https:|qq\.com|rkey/i);
  assert.equal(error.cause, undefined);
  return true;
}

test("签名路径不改写；单次解析，直连已校验 IP，保留 TLS 和 Host，不带凭据", async (t) => {
  const { lookup, request } = offline(t, {
    ips: [publicV6, publicIP],
    headers: { "content-length": "4" },
  });
  const result = await downloadQQ(url, options);
  assert.deepEqual(result, Buffer.from([0, 255, 111, 107]));
  assert.equal(lookup.mock.callCount(), 1);
  assert.deepEqual(lookup.mock.calls[0].arguments.slice(0, 2), [
    "multimedia.nt.qq.com.cn",
    { all: true },
  ]);
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(request.mock.calls[0].arguments[0], {
    hostname: publicV6,
    servername: "multimedia.nt.qq.com.cn",
    rejectUnauthorized: true,
    agent: false,
    method: "GET",
    path: "/download?id=42&rkey=SECRET%2B%3D",
    headers: { Host: "multimedia.nt.qq.com.cn", "Accept-Encoding": "identity" },
  });
});

for (const host of [
  "gchat.qpic.cn",
  "c2cpicdw.qpic.cn",
  "guildpic.qpic.cn",
  "multimedia.nt.qq.com",
  "cdn.qqbot.cn",
  "file.qqbot.cn",
]) {
  test(`//、标准端口及无长度流：${host}`, async (t) => {
    const { request } = offline(t);
    const result = await downloadQQ(`//${host}:443/media`, options);
    assert.equal(result.length, 4);
    assert.equal(request.mock.calls[0].arguments[0].hostname, publicIP);
  });
}

test("细碎分块按字节合并，跨块写入和末块截取不改变内容", async (t) => {
  const data = Buffer.alloc(160 * 1024 + 5);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  offline(t, {
    headers: { "transfer-encoding": "Chunked", "content-encoding": "Identity" },
    body(res) {
      for (let i = 0; i < 8192; i++) res.write(data.subarray(i, i + 1));
      res.end(data.subarray(8192));
    },
  });
  const concat = t.mock.method(Buffer, "concat");
  const result = await downloadQQ(url, { maxBytes: data.length + 100 });
  assert.deepEqual(result, data);
  // Don't retain thousands of tiny HTTP chunks until the final copy.
  for (const call of concat.mock.calls) {
    const [parts] = call.arguments;
    assert.ok(parts.length < 100);
  }
});

test("普通文本、错误协议、仿冒域、用户信息、IP 和端口均不解析", async (t) => {
  const { lookup, request } = offline(t);
  for (const value of [
    undefined,
    null,
    {},
    `请看 ${url}`,
    `${url} 说明`,
    "http://gchat.qpic.cn/a",
    "file:///etc/passwd",
    "https:gchat.qpic.cn",
    "///gchat.qpic.cn",
    "/a",
    "//localhost",
    "//qq.com",
    "//news.qq.com",
    "//api.sgroup.qq.com",
    "//bots.qq.com",
    "//qqbot.cn",
    "//gchat.qpic.cn.evil.org",
    "//evilgchat.qpic.cn",
    "//evil.gchat.qpic.cn",
    "//gchat.qpic.cn.",
    "//127.0.0.1",
    "//[::1]",
    "//169.254.169.254/",
    "//gchat.qpic.cn:80",
    "//gchat.qpic.cn:8443/a",
    "//x:SECRET@gchat.qpic.cn",
    "//@gchat.qpic.cn",
    "//gchat.qpic.cn@evil.org",
    "//gchat.qpic.cn\\@x",
    "//gchat.qpic.cn\n/SECRET",
    "//%67chat.qpic.cn/SECRET",
    "//gchat.qpic.cn/#SECRET",
  ]) {
    await assert.rejects(downloadQQ(value, options), safeError);
  }
  assert.equal(lookup.mock.callCount() + request.mock.callCount(), 0);
});

test("必填正整数上限、有效超时和信号；已取消不查 DNS", async (t) => {
  const { lookup } = offline(t);
  for (const value of [
    undefined,
    null,
    0,
    -1,
    NaN,
    Infinity,
    1.1,
    "100",
    2 ** 53,
  ]) {
    await assert.rejects(downloadQQ(url, { maxBytes: value }), /options/);
    if (value !== undefined)
      await assert.rejects(
        downloadQQ(url, { ...options, timeoutMs: value }),
        /options/,
      );
  }
  await assert.rejects(
    downloadQQ(url, { ...options, timeoutMs: 2 ** 31 }),
    /options/,
  );
  await assert.rejects(downloadQQ(url, { ...options, signal: {} }), /options/);
  await assert.rejects(
    downloadQQ(url, { ...options, signal: AbortSignal.abort(url) }),
    safeError,
  );
  assert.equal(lookup.mock.callCount(), 0);
});

test("拒绝空地址及混有内网、保留或隧道地址的 DNS 答案", async (t) => {
  const ips = [];
  const { request } = offline(t, { ips });
  await assert.rejects(downloadQQ(url, options), /DNS/);
  for (const ip of [
    "0.1.2.3",
    "10.1.1.1",
    "100.100.100.200",
    "127.1.2.3",
    "169.254.169.254",
    "172.31.0.1",
    "192.168.1.1",
    "198.18.0.1",
    "203.0.113.3",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:7f00:1",
    "::ffff:192.168.0.1",
    "64:ff9b::a00:1",
    "fe80::1",
    "fd00::1",
    "2001::1",
    "2002:7f00:1::1",
    "2001:db8::1",
    "ff02::1",
    "not-an-ip",
  ]) {
    ips.splice(0, ips.length, publicIP, ip);
    await assert.rejects(downloadQQ(url, options), /DNS/, ip);
  }
  assert.equal(request.mock.callCount(), 0);
});

for (const [title, fixture, reason] of [
  ["拒绝同域重定向", { status: 302, headers: { location: url } }, /status/],
  ["拒绝错误状态", { status: 403 }, /status/],
  [
    "不把未解码的压缩正文作为原文件",
    { headers: { "content-encoding": "gzip" } },
    /encoding/,
  ],
  [
    "分块传输中仍拒绝额外的传输编码",
    { headers: { "transfer-encoding": "gzip, chunked" } },
    /encoding/,
  ],
  [
    "长度超限，不等正文",
    { headers: { "content-length": "5" }, body() {} },
    /length/,
  ],
  ["长度格式不合法", { headers: { "content-length": "1e2" } }, /length/],
  [
    "无长度流累计超限立即断开",
    {
      body(res) {
        res.write("1234");
        res.write("5");
      },
    },
    /too large/,
  ],
  [
    "谎报长度仍计数",
    {
      headers: { "content-length": "1" },
      body(res) {
        res.end("12345");
      },
    },
    /too large/,
  ],
  [
    "短读",
    {
      headers: { "content-length": "4" },
      body(res) {
        res.end("1");
      },
    },
    /incomplete/,
  ],
  [
    "流意外关闭",
    {
      body(res) {
        res.destroy();
      },
    },
    /incomplete/,
  ],
  [
    "流错误脱敏",
    {
      body(res) {
        res.destroy(new Error(url));
      },
    },
    /failed/,
  ],
]) {
  test(title, async (t) => {
    const { request, req, res } = offline(t, fixture);
    await assert.rejects(downloadQQ(url, options), (error) => {
      assert.match(error.message, reason);
      return safeError(error);
    });
    assert.equal(request.mock.callCount(), 1);
    assert.ok(req.destroyed && res.destroyed);
  });
}

test("DNS 阶段超时，迟到的结果不能启动请求", async (t) => {
  const { lookup, request } = offline(t);
  let reply;
  lookup.mock.mockImplementation((_name, _opts, callback) => {
    reply = callback;
  });
  await assert.rejects(
    downloadQQ(url, { ...options, timeoutMs: 15 }),
    /timed out/,
  );
  reply(null, [{ address: publicIP, family: 4 }]);
  assert.equal(request.mock.callCount(), 0);
});

test("DNS 阶段取消，移除监听且忽略迟到的解析结果", async (t) => {
  const { lookup, request } = offline(t);
  const controller = new AbortController();
  let reply;
  lookup.mock.mockImplementation((_name, _opts, cb) => {
    reply = cb;
  });
  const pending = downloadQQ(url, { ...options, signal: controller.signal });
  controller.abort(new Error(url));
  await assert.rejects(pending, (error) => {
    assert.match(error.message, /aborted/);
    return safeError(error);
  });
  reply(null, [{ address: publicIP, family: 4 }]);
  assert.equal(request.mock.callCount(), 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("等待响应头时取消，断开请求并销毁迟到的响应", async (t) => {
  const { request, req, res } = offline(t);
  const controller = new AbortController();
  request.mock.mockImplementationOnce(() => {
    req.end = () => controller.abort(url);
    return req;
  });
  await assert.rejects(
    downloadQQ(url, { ...options, signal: controller.signal }),
    /aborted/,
  );
  assert.ok(req.destroyed);
  const receive = request.mock.calls[0].arguments[1];
  receive(res);
  assert.ok(res.destroyed);
  res.emit("error", new Error(url));
  req.emit("error", new Error(url));
});

test("连续有数据也受总超时限制", async (t) => {
  const { req, res } = offline(t, {
    body(stream) {
      const interval = setInterval(() => stream.write("a"), 2);
      stream.once("close", () => clearInterval(interval));
    },
  });
  await assert.rejects(
    downloadQQ(url, { maxBytes: 1000, timeoutMs: 30 }),
    /timed out/,
  );
  assert.ok(req.destroyed && res.destroyed);
});

test("外部取消断开流，不泄露 reason", async (t) => {
  const controller = new AbortController();
  const { req, res } = offline(t, {
    body() {
      controller.abort(new Error(url));
    },
  });
  await assert.rejects(
    downloadQQ(url, { ...options, signal: controller.signal }),
    safeError,
  );
  assert.ok(req.destroyed && res.destroyed);
});

test("DNS、同步建连及异步请求错误均脱敏", async (t) => {
  const { lookup, request, req } = offline(t);
  lookup.mock.mockImplementationOnce((_name, _opts, cb) => cb(new Error(url)));
  await assert.rejects(downloadQQ(url, options), safeError);
  request.mock.mockImplementationOnce(() => {
    throw new Error(url);
  });
  await assert.rejects(downloadQQ(url, options), safeError);
  request.mock.mockImplementationOnce(() => {
    req.end = () => req.emit("error", new Error(url));
    return req;
  });
  await assert.rejects(downloadQQ(url, options), safeError);
});
