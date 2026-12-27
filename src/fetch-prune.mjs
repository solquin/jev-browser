import { jev } from "./jev.mjs";
import {
  assemble, batchBlocks, batchQuestions, BATCH_BLOCKS, DROP_BELOW,
  MAX_BLOCK_CHARS, normalizeBlocks, pickBlocks,
} from "./prune.mjs";

const MAX_CALLS = 2;
// One assemble() gap marker with counts and paragraph separators, even for a very long page.
const GAP_CHARS = 56;

function publicText(text) {
  return text.replace(/(?:https?:\/\/|www\.)\S+/gi, "[link]")
    .replace(/(?:bearer\s+|(?:token|secret|api[_-]?key|password)\s*[:=]\s*)[^\s&]+/gi, "[redacted]");
}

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

export async function pruneFetch(content, goal, maxChars, ask = jev) {
  if (content.length <= MAX_BLOCK_CHARS && content.length <= maxChars) {
    return { text: content, truncated: false, pruning: { source: "short", calls: 0, scored: 0, kept: 1, dropped: 0 } };
  }

  const maxBlock = Math.min(MAX_BLOCK_CHARS, maxChars - 2 * GAP_CHARS);
  const blocks = normalizeBlocks(content.split(/\r?\n/).map(text => ({ text })), { maxBlock });
  const question = publicText(goal);
  const { ranked, scores } = rankLocally(blocks, question);
  const candidates = ranked.slice(0, MAX_CALLS * BATCH_BLOCKS);
  let calls = 0, scored = 0;
  for (const batch of batchBlocks(candidates).slice(0, MAX_CALLS)) {
    const page = { blocks: batch.map(b => ({ i: b.i, text: publicText(b.text) })) };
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
  let text = kept.length === blocks.length && content.length <= maxChars ? content : assemble(blocks, kept);
  if (text.length > maxChars) {
    // Rebudget only the selected blocks, allowing for one gap on either side of each run.
    const budgetChars = maxChars - (kept.length + 1) * GAP_CHARS;
    ({ kept } = pickBlocks(kept, scores, { budgetChars }));
    text = assemble(blocks, kept);
  }
  const dropped = blocks.length - kept.length;
  return { text, truncated: dropped > 0, pruning: { source, calls, scored, kept: kept.length, dropped } };
}
