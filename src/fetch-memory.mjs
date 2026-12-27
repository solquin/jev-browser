const maxHosts = 128;
const ttl = 30 * 60 * 1000;

export function createFetchMemory() {
  const hosts = new Map();

  function fresh(host, now) {
    const entry = hosts.get(host);
    if (entry && now >= entry.expires) hosts.delete(host);
    else return entry;
  }

  return {
    preferred(host, now = Date.now()) {
      if (fresh(host, now)?.confirmed) return "chromium";
    },
    record(host, { choice, improved }, now = Date.now()) {
      if (choice !== "chromium" || improved !== true) {
        hosts.delete(host);
        return;
      }

      // Only a second consecutive improvement confirms a preference.
      const confirmed = !!fresh(host, now);
      // Keep eviction order tied to evidence, even when a host is read often.
      hosts.delete(host);
      if (hosts.size >= maxHosts) hosts.delete(hosts.keys().next().value);
      hosts.set(host, { confirmed, expires: now + ttl });
    },
    forget(host) {
      hosts.delete(host);
    },
    clear() {
      hosts.clear();
    },
  };
}
