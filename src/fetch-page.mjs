import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { promisify } from "node:util";
import ipaddr from "ipaddr.js";
import { chromium } from "playwright";
import { browserOptions } from "./session.mjs";
import { chooseFetchEngine } from "./fetch-route.mjs";
import { createFetchMemory } from "./fetch-memory.mjs";
import { pruneFetch } from "./fetch-prune.mjs";

const run = promisify(execFile);
const binary = process.env.JEV_BLOOD_BIN || "blood-browser";
const locale = Intl.DateTimeFormat().resolvedOptions().locale;
const language = [locale, locale.split("-")[0], "en"].filter((l, i, a) => a.indexOf(l) === i)
  .map((l, i) => i ? l + ";q=0." + (10 - i) : l).join(",");

function publicUrl(input) {
  const u = new URL(input);
  if (u.protocol !== "https:" || u.port || u.username || u.password ||
      !u.hostname.includes(".") || /(?:^|\.)(localhost|local|internal|home|lan)\.?$/i.test(u.hostname))
    throw new Error("Expected a public HTTPS URL on port 443 without credentials");
  return u;
}

function resolver() {
  const cache = new Map();
  async function resolve(host) {
    let timer;
    try {
      const records = await Promise.race([
        lookup(host, { all: true, family: 4 }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("DNS timeout")), 4500);
        }),
      ]);
      if (!records.length || records.some(r => {
        const ip = ipaddr.parse(r.address);
        return ip.range() !== "unicast" || ip.match(ipaddr.parse("198.18.0.0"), 15);
      })) throw new Error("Non-public address refused");
      return records[0].address;
    } finally { clearTimeout(timer); }
  }
  return host => {
    if (!cache.has(host)) cache.set(host, resolve(host));
    return cache.get(host);
  };
}

// Pin each TLS tunnel to the checked address, including redirects and subresources.
async function withProxy(address, fn) {
  const sockets = new Set();
  const server = createServer((req, res) => res.writeHead(403).end());
  function track(s) {
    sockets.add(s);
    s.setTimeout(15000, () => s.destroy());
    s.on("error", () => s.destroy());
    s.on("close", () => sockets.delete(s));
  }
  server.on("connection", track);
  server.on("connect", async (req, client, head) => {
    try {
      if (!/^[\w.-]+:443$/.test(req.url)) return client.destroy();
      const host = await address(publicUrl("https://" + req.url).hostname);
      if (client.destroyed || !server.listening) return client.destroy();
      const upstream = connect(443, host);
      track(upstream);
      upstream.on("close", () => client.destroy());
      client.on("close", () => upstream.destroy());
      await once(upstream, "connect");
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    } catch { client.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try { return await fn("http://127.0.0.1:" + server.address().port); }
  finally {
    server.close();
    for (const s of sockets) s.destroy();
  }
}

async function blood(url, proxy) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(SystemRoot|WINDIR|TEMP|TMP|PATH|LOCALAPPDATA|USERPROFILE|HOME|LANG)$/i.test(k)));
  // Blood's main-only heuristic can omit whole sections of long reference pages.
  const { stdout } = await run(binary, ["text", "--json", "--no-js", "--language", language,
    "--block", "image,font,style,media", "--proxy", proxy, "--timeout", "8000", url],
    { windowsHide: true, timeout: 10000, maxBuffer: 4000000, env });
  const { url: final, status, title, content } = JSON.parse(stdout);
  return { engine: "blood", url: final, status, title, content };
}

async function chrome(url, proxy) {
  const browser = await chromium.launch({ ...browserOptions(process.env.JEV_BROWSER),
    proxy: { server: proxy, bypass: "<-loopback>" }, timeout: 10000 });
  try {
    const page = await browser.newPage({ serviceWorkers: "block", acceptDownloads: false,
      locale, extraHTTPHeaders: { "Accept-Language": language } });
    await page.context().route("**/*", route => {
      const r = route.request();
      if (!["GET", "HEAD"].includes(r.method()) || !r.url().startsWith("https://") ||
          ["image", "font", "media"].includes(r.resourceType())) return route.abort();
      return route.continue();
    });
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
    await page.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
    return { engine: "chromium", url: page.url(), status: response?.status(),
      title: await page.title(), content: await page.locator("body").innerText({ timeout: 3000 }) };
  } finally { await browser.close(); }
}

function check(result) {
  publicUrl(result.url);
  if (!(result.status >= 200 && result.status < 300))
    throw Object.assign(new Error("HTTP " + result.status), { status: result.status });
  result.content = result.content?.trim();
  if (!result.content) throw new Error("Empty page");
  if (/^(just a moment|access denied|attention required|checking your browser)/i.test(result.title))
    throw new Error("Access challenge");
  return result;
}

function failure(e) {
  if (e.killed || e.name === "TimeoutError") return "timeout";
  if (e.code === 5) return "timeout";
  if (e.code === "ENOENT") return "executable missing";
  if (e.code) return "process error " + e.code;
  if (e.status || ["Empty page", "Access challenge"].includes(e.message)) return e.message;
  return e.message.match(/net::[A-Z_]+/)?.[0] || "load failed";
}

const memory = createFetchMemory();
export const clearFetchMemory = () => memory.clear();
const terminal = e => [401, 403, 404, 410, 429, 451].includes(e.status) || e.message === "Access challenge";

// Only learn from comparable, successful renders on this host. A timeout is not
// evidence that the site needs JavaScript.
async function load(target, proxy, engine, goal, remember) {
  const host = target.hostname.replace(/\.+$/, "");
  const readBlood = async () => check(await blood(target.href, proxy));
  const readChrome = async () => check(await chrome(target.href, proxy));
  if (engine !== "auto") {
    try { return { result: await (engine === "blood" ? readBlood() : readChrome()) }; }
    catch (e) { throw new Error((engine === "blood" ? "Blood: " : "Chromium: ") + failure(e)); }
  }
  if (remember && memory.preferred(host)) {
    const decision = { source: "memory", engine: "chromium" };
    try { return { result: await readChrome(), decision }; }
    catch (e) {
      memory.forget(host);
      const warning = "Chromium: " + failure(e);
      if (terminal(e)) throw new Error(warning);
      try { return { result: await readBlood(), decision, warning, fallback: warning }; }
      catch (err) { throw new Error(warning + ", Blood: " + failure(err)); }
    }
  }

  let initial, decision, fallback;
  try { initial = await readBlood(); }
  catch (e) {
    if (remember) memory.forget(host);
    fallback = "Blood: " + failure(e);
    if (terminal(e)) throw new Error(fallback);
    decision = { source: "rules", engine: "chromium", reason: fallback };
  }
  if (initial) {
    decision = await chooseFetchEngine(initial, goal);
    if (decision.engine === "blood") {
      if (remember) memory.forget(host);
      return { result: initial, decision };
    }
    fallback = decision.source === "jev" ? "Jev selected Chromium" : "Short or script-dependent page";
  }
  try {
    const result = await readChrome();
    if (remember && initial) {
      const improved = decision.source === "jev" &&
        new URL(initial.url).hostname === target.hostname && result.url === initial.url &&
        result.content.length >= initial.content.length + Math.max(100, initial.content.length * 0.1);
      memory.record(host, { choice: decision.engine, improved });
    }
    return { result, decision, fallback };
  } catch (e) {
    if (remember) memory.forget(host);
    const warning = "Chromium: " + failure(e);
    if (!initial || /(?:enable|requires?) javascript/i.test(initial.content.slice(0, 800)))
      throw new Error(fallback + ", " + warning);
    return { result: initial, decision, fallback, warning };
  }
}

async function capTokens(text, limit) {
  const { encode, decode } = await import("gpt-tokenizer/encoding/o200k_base");
  const options = { disallowedSpecial: new Set() };
  const ids = encode(text, options);
  if (ids.length <= limit) return { text, tokens: ids.length };
  // A token boundary may bisect a UTF-8 character.
  for (let n = limit; n > 0; n--) {
    const prefix = decode(ids.slice(0, n));
    if (text.startsWith(prefix)) {
      const tokens = encode(prefix, options).length;
      if (tokens <= limit) return { text: prefix, tokens };
    }
  }
  return { text: "", tokens: 0 };
}

export async function fetchPage({ url, engine = "auto", max_chars = 12000, max_tokens, goal, remember = true }) {
  const start = Date.now();
  const target = publicUrl(url);
  const address = resolver();
  await address(target.hostname);
  const { result, ...route } = await withProxy(address, proxy => load(target, proxy, engine, goal, remember));
  const { content, ...meta } = result;
  const output = goal ? await pruneFetch(content, goal, max_chars) :
    { text: content.slice(0, max_chars), truncated: content.length > max_chars };
  output.text = output.text.replace(/[\uD800-\uDBFF]$/, "");
  if (max_tokens) {
    const capped = await capTokens(output.text, max_tokens);
    output.truncated ||= capped.text.length < output.text.length;
    Object.assign(output, capped);
  }
  return { ...meta, ...route, ms: Date.now() - start, chars: content.length, ...output };
}
