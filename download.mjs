import dns from "node:dns";
import https from "node:https";
import { addAbortListener } from "node:events";
import { BlockList, isIP } from "node:net";

// Exact media hosts only. API/token endpoints and arbitrary *.qq.com are not CDNs.
const mediaHosts = new Set([
  "multimedia.nt.qq.com.cn",
  "multimedia.nt.qq.com",
  "gchat.qpic.cn",
  "c2cpicdw.qpic.cn",
  "guildpic.qpic.cn",
  "cdn.qqbot.cn",
  "file.qqbot.cn",
]);

function attachmentURL(value) {
  // Check the raw authority too: URL parsing normalizes empty userinfo, extra
  // slashes, backslashes and some control characters before exposing the host.
  if (
    typeof value !== "string" ||
    /[\x00-\x20\x7f\\#]/.test(value) ||
    !/^(?:https:)?\/\/[a-z0-9.-]+(?::443)?(?:[/?]|$)/i.test(value)
  )
    return null;
  const url = URL.parse(value.startsWith("//") ? `https:${value}` : value);
  return url && mediaHosts.has(url.hostname) ? url : null;
}

const reserved = new BlockList();
for (const [base, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
])
  reserved.addSubnet(base, bits);

// Only globally allocated unicast space, minus special uses, documentation
// and 6to4. This also excludes mapped IPv4, NAT64, link-local and ULA.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [base, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
])
  reserved.addSubnet(base, bits, "ipv6");

function isPublic({ address, family }) {
  if (isIP(address) !== family || address.includes("%")) return false;
  if (family === 4) return !reserved.check(address);
  return (
    family === 6 &&
    globalV6.check(address, "ipv6") &&
    !reserved.check(address, "ipv6")
  );
}

// Caller must pass only an official structured attachment.url, never chat text.
// A URL string alone cannot establish where it came from.
export async function downloadQQ(
  url,
  { maxBytes, timeoutMs = 15000, signal } = {},
) {
  const target = attachmentURL(url);
  if (!target) throw new Error("Invalid QQ attachment URL");
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 0x7fffffff ||
    (signal !== undefined && !(signal instanceof AbortSignal))
  ) {
    throw new Error("Invalid QQ download options");
  }
  if (signal?.aborted) throw new Error("QQ download aborted");

  return new Promise((resolve, reject) => {
    let request, response, abortListener;
    let done = false;
    const deadline = performance.now() + timeoutMs;
    const timer = setTimeout(() => fail("timed out"), timeoutMs);
    if (signal) abortListener = addAbortListener(signal, () => fail("aborted"));

    function finish() {
      done = true;
      clearTimeout(timer);
      abortListener?.[Symbol.dispose]();
    }
    // Never propagate a transport error, redirect target or signal.reason:
    // any of them could contain a signed URL.
    function fail(reason = "failed") {
      if (done) return;
      finish();
      reject(new Error(`QQ download ${reason}`));
      response?.destroy();
      request?.destroy();
    }
    function expired() {
      if (!done && performance.now() >= deadline) fail("timed out");
      return done;
    }

    function receive(res) {
      res.on("error", () => fail());
      if (expired()) return res.destroy();
      response = res;
      if (res.statusCode !== 200) return fail("unexpected status");
      // Node removes chunk framing, but does not decode compressed payloads.
      const encoding = res.headers["content-encoding"];
      const transfer = res.headers["transfer-encoding"];
      if (
        (encoding !== undefined && !/^identity$/i.test(encoding)) ||
        (transfer !== undefined && !/^chunked$/i.test(transfer))
      ) {
        return fail("unsupported encoding");
      }
      const length = res.headers["content-length"];
      if (
        length !== undefined &&
        (!/^\d+$/.test(length) || Number(length) > maxBytes)
      ) {
        return fail("invalid or excessive length");
      }
      // Tiny HTTP chunks can otherwise retain millions of Buffer views and
      // their backing stores. Allocate in bounded blocks as bytes arrive.
      const blocks = [];
      let block;
      let used = 0;
      let size = 0;
      res.on("data", (chunk) => {
        if (expired()) return;
        if (chunk.length > maxBytes - size) return fail("too large");
        let offset = 0;
        while (offset < chunk.length) {
          if (!block || used === block.length) {
            block = Buffer.alloc(Math.min(64 * 1024, maxBytes - size));
            blocks.push(block);
            used = 0;
          }
          const copied = chunk.copy(block, used, offset);
          offset += copied;
          used += copied;
          size += copied;
        }
      });
      res.once("close", () => fail("incomplete"));
      res.once("end", () => {
        if (expired()) return;
        if (
          !res.complete ||
          (length !== undefined && size !== Number(length))
        ) {
          return fail("incomplete");
        }
        try {
          const result = Buffer.concat(blocks, size);
          if (expired()) return;
          finish();
          resolve(result);
        } catch {
          fail();
        }
      });
    }

    function connect(error, records) {
      if (expired()) return;
      if (error || !records?.length || !records.every(isPublic))
        return fail("DNS rejected");
      // Pin the socket to a checked literal (no second lookup, pooled socket or
      // environment proxy). Keep the original TLS identity and HTTP Host.
      try {
        request = https.request(
          {
            hostname: records[0].address,
            servername: target.hostname,
            rejectUnauthorized: true,
            agent: false,
            method: "GET",
            path: target.pathname + target.search,
            headers: { Host: target.hostname, "Accept-Encoding": "identity" },
          },
          receive,
        );
        request.on("error", () => fail());
        request.once("close", () => {
          if (!response) fail("incomplete");
        });
        request.end();
      } catch {
        fail();
      }
    }
    try {
      dns.lookup(target.hostname, { all: true }, connect);
    } catch {
      fail("DNS rejected");
    }
  });
}
