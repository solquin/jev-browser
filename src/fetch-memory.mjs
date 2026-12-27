const maxHosts = 128;
const ttl = 30 * 60 * 1000;

export function createFetchMemory() {
  const hosts = new Map();

  function forget(host) {
    clearTimeout(hosts.get(host)?.timer);
    hosts.delete(host);
  }

  function fresh(host, now) {
    const entry = hosts.get(host);
    if (entry && now >= entry.expires) forget(host);
    else return entry;
  }

  return {
    preferred(host, now = Date.now()) {
      if (fresh(host, now)?.confirmed) return "chromium";
    },
    record(host, { choice, improved }, now = Date.now()) {
      if (choice !== "chromium" || improved !== true) return forget(host);

      // Only a second consecutive improvement confirms a preference.
      const confirmed = !!fresh(host, now);
      // Keep eviction order tied to evidence, even when a host is read often.
      forget(host);
      if (hosts.size >= maxHosts) forget(hosts.keys().next().value);
      const timer = setTimeout(() => hosts.delete(host), ttl);
      timer.unref();
      hosts.set(host, { confirmed, expires: now + ttl, timer });
    },
    forget,
    clear() {
      for (const host of hosts.keys()) forget(host);
    },
  };
}
