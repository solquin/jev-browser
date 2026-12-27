function batchHost(url) {
  if (typeof url !== "string") return;
  let target;
  try { target = new URL(url); } catch { return; }
  if (target.protocol !== "https:" || target.port || target.username || target.password) return;
  // URL normalizes case and IDNs. A trailing DNS root dot names the same host.
  return target.hostname.replace(/\.+$/, "");
}

export async function fetchBatch({ urls, ...options }, fetchOne) {
  const start = Date.now();
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > 8)
    throw new Error("Expected 1 to 8 URLs");

  const hosts = new Map(), outcomes = new Map();
  for (const url of new Set(urls)) {
    const host = batchHost(url);
    if (!host) {
      outcomes.set(url, { error: "Invalid HTTPS URL" });
      continue;
    }
    if (!hosts.has(host)) hosts.set(host, []);
    hosts.get(host).push(url);
  }

  // Each worker claims a whole host from the shared iterator. fetchOne retains
  // responsibility for public address checks and the per-page fetch policy.
  const queue = hosts.values();
  async function worker() {
    for (const group of queue) {
      for (const url of group) {
        try { outcomes.set(url, { page: await fetchOne({ ...options, url }) }); }
        catch { outcomes.set(url, { error: "Page fetch failed" }); }
      }
    }
  }
  await Promise.all([worker(), worker()]);

  const slots = urls.map(url => outcomes.get(url));
  const results = slots.map(slot => slot.error ? slot : slot.page);
  const failed = slots.filter(slot => slot.error).length;
  return { results, succeeded: results.length - failed, failed, ms: Date.now() - start };
}
