import { jev } from "./jev.mjs";
import { capTokens, publicText } from "./fetch-text.mjs";
import {
  assemble, batchBlocks, batchQuestions, BATCH_BLOCKS, DROP_BELOW,
  MAX_BLOCK_CHARS, normalizeBlocks, pickBlocks,
} from "./prune.mjs";

const MAX_CALLS = 2;

// Search the whole page locally first so a late match can reach even the first request.
function rankLocally(blocks, question) {
  const terms = [...new Set(question.toLowerCase().match(/[\p{L}\p{N}]+/gu))].slice(0, 32);
  const weights = blocks.map(b => {
    const text = b.text.toLowerCase();
    return terms.reduce((sum, term) => sum + (text.includes(term) ? term.length : 0), 0);
  });
  const ranked = [...blocks].sort((a, b) => weights[b.i] - weights[a.i]);
  const best = weights[ranked[0].i];
  // Give unjudged matches a small edge over the keep threshold. With no matches, keep in order.
  const scores = weights.map(w => !best ? DROP_BELOW : w ? DROP_BELOW + 0.1 * w / best : 0);
  return { ranked, scores };
}

// If the marked-up text is too large, fit the highest scores first. Measure
// the exact joined text in document order, including paragraph separators.
async function fitRanked(kept, scores, question, maxChars, maxTokens) {
  const best = [...kept].sort((a, b) => scores[b.i] - scores[a.i]);
  let low = 0, high = best.length, output;
  while (low < high) {
    const n = Math.ceil((low + high) / 2);
    const text = best.slice(0, n).sort((a, b) => a.i - b.i).map(b => b.text).join("\n\n");
    const candidate = text.length <= maxChars && await capTokens(text, maxTokens);
    if (candidate && candidate.text === text) {
      low = n;
      output = candidate;
    } else high = n - 1;
  }
  if (output) return { output, count: low };

  // Even the best block is too large. Start at its most relevant sentence.
  const text = best[0].text;
  const parts = text.split(/(?<=[.!?。！？])\s+|\n+/).map((text, i) => ({ text, i }));
  const [focus] = rankLocally(parts, question).ranked;
  output = await capTokens(text.slice(text.indexOf(focus.text)), maxTokens);
  return { output, count: output.text ? 1 : 0 };
}

export async function pruneFetch(content, goal, maxChars, ask = jev, maxTokens) {
  const short = content.length <= MAX_BLOCK_CHARS && content.length <= maxChars;
  if (short) {
    const output = await capTokens(content, maxTokens);
    if (output.text === content)
      return { ...output, truncated: false, pruning: { source: "short", calls: 0, scored: 0, kept: 1, dropped: 0 } };
  }

  const maxBlock = Math.min(MAX_BLOCK_CHARS, maxChars);
  const split = text => normalizeBlocks(text.split(/\r?\n/).map(text => ({ text })), { maxBlock });
  const blocks = split(content);
  const question = publicText(goal);
  const { ranked, scores } = rankLocally(blocks, question);
  const safe = short ? content : publicText(content, true);
  const masked = safe === content ? blocks : split(safe);
  const candidates = short ? [] : ranked.slice(0, MAX_CALLS * BATCH_BLOCKS).map(b => masked[b.i]);
  let calls = 0, scored = 0;
  for (const batch of batchBlocks(candidates).slice(0, MAX_CALLS)) {
    const page = { blocks: batch };
    try {
      calls++;
      const { answers } = await ask({ question, page }, batchQuestions(batch), { retries: 0, timeout: 4500 });
      const values = batch.map(b => answers?.[`b${b.i}`]?.noul);
      if (!values.every(p => Number.isFinite(p) && p >= 0 && p <= 1)) break;
      batch.forEach((b, i) => { scores[b.i] = values[i]; });
      scored += batch.length;
    } catch {
      // Stop after a failed request. Remaining blocks keep their local scores.
      break;
    }
  }

  let { kept } = pickBlocks(blocks, scores, { budgetChars: maxChars });
  const source = scored && kept.length ? "jev" : "rules";
  if (!kept.length) kept = ranked.slice(0, 1);
  const text = kept.length === blocks.length && content.length <= maxChars ? content : assemble(blocks, kept);
  let count = kept.length;
  let output = text.length <= maxChars && await capTokens(text, maxTokens);
  if (!output || output.text !== text)
    ({ output, count } = await fitRanked(kept, scores, question, maxChars, maxTokens));
  const dropped = blocks.length - count;
  return { ...output, truncated: dropped > 0 || output.text !== content,
    pruning: { source, calls, scored, kept: count, dropped } };
}
