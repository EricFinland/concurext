const MAX_INTENT = 160;

const FILLER =
  /^(?:(?:ok(?:ay)?|hey|hi|so|well|now|also|please|pls|alright|yes|yeah|great|thanks)[,.!]?\s+|(?:can|could|would|will) you (?:please )?|i (?:want|need|would like|'d like) (?:you )?to |let'?s |go ahead and )+/i;

/**
 * Reduce a user prompt to a one-line intent (design section 7): first sentence, leading
 * filler removed, at most 160 characters. Returns null for prompts too short to describe a
 * task ("yes", "continue", a slash command), so they do not overwrite a real intent.
 */
export function intentFromPrompt(prompt: string): string | null {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.startsWith("/")) return null;
  const firstLine = trimmed.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  let text = firstLine.replace(/\s+/g, " ").trim().replace(FILLER, "");
  const sentenceEnd = text.search(/[.!?](?:\s|$)/);
  if (sentenceEnd > 0) text = text.slice(0, sentenceEnd);
  text = text.trim();
  if (text.split(" ").filter(Boolean).length < 3) return null;
  if (text.length > MAX_INTENT) text = `${text.slice(0, MAX_INTENT - 3).trimEnd()}...`;
  return text;
}

export function clampIntent(text: string): string | null {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return clean.length > MAX_INTENT ? `${clean.slice(0, MAX_INTENT - 3).trimEnd()}...` : clean;
}

const STOPWORDS = new Set(
  (
    "a an and are as at be by for from has have in into is it its of on or that the this to " +
    "with we our my your all any some new add adds added adding make makes use using fix " +
    "update change implement create build so can should will do does not then when"
  ).split(" "),
);

function stem(word: string): string {
  return word.replace(/(?:ing|ers?|ed|es|s)$/, "");
}

export function intentTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOPWORDS.has(raw)) continue;
    const stemmed = stem(raw);
    if (stemmed.length >= 3) tokens.add(stemmed);
  }
  return tokens;
}

/**
 * Word-overlap similarity between two intents (design section 7, v1). Jaccard on stemmed,
 * stopword-stripped words. The threshold is a placeholder until it is tuned on benchmark S2.
 */
export function intentSimilarity(a: string, b: string): { score: number; shared: number } {
  const ta = intentTokens(a);
  const tb = intentTokens(b);
  if (ta.size === 0 || tb.size === 0) return { score: 0, shared: 0 };
  let shared = 0;
  for (const token of ta) if (tb.has(token)) shared++;
  return { score: shared / (ta.size + tb.size - shared), shared };
}
