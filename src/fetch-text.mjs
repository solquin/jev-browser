// For pruning, mask in place so normalizeBlocks sees identical lengths, whitespace
// and sentence boundaries. A hard cut can then split only a mask, never a secret.
export function publicText(text, aligned = false) {
  const mask = label => match => aligned ? match.replace(/[^\s.!?。！？]/g, "*") : label;
  return text.replace(/(?:https?:\/\/|www\.)\S+/gi, mask("[link]"))
    .replace(/(?:bearer\s+|(?:token|secret|api[_-]?key|password)\s*[:=]\s*)\S+/gi, mask("[redacted]"));
}

export async function capTokens(text, limit) {
  text = text.replace(/[\uD800-\uDBFF]$/, "");
  if (!limit) return { text };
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
