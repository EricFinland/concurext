/**
 * Every string that originated in a peer's workspace is untrusted (ADR 0005): intent, contract
 * text, file paths, symbol names and branch names. All of them pass through here before they
 * can reach another agent's context.
 */

export const FIELD_LIMITS = {
  contract: 400,
  compiler: 300,
  name: 200,
  intent: 160,
} as const;

export type FieldKind = keyof typeof FIELD_LIMITS;

const TRUNCATED = " [truncated]";

// Control characters (Cc), invisible format characters such as zero-width and bidi
// overrides (Cf), and the Unicode line and paragraph separators.
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Anything that looks like one of our own delimiters, including partial tags. */
const DELIMITER = /<\s*\/?\s*concurext[^>]*>?|\[\s*concurext\s*\]/gi;

function stripDelimiters(text: string): string {
  // Repeat until stable so nested fragments cannot reassemble into a tag.
  let previous: string;
  let current = text;
  do {
    previous = current;
    current = current.replace(DELIMITER, "");
  } while (current !== previous);
  return current;
}

/**
 * Make a peer-originated string safe to place in a single notice field: one line, no
 * delimiters of ours, no code fences, bounded length.
 */
export function sanitizeField(value: string, kind: FieldKind): string {
  let text = value.replace(CONTROL, " ");
  text = text.replace(/`{3,}/g, "");
  text = stripDelimiters(text);
  if (kind === "intent") {
    // Intent is the only peer prose. Remove everything that could carry markup.
    text = text.replace(/[<>`*#[\]|\\]/g, "").replace(/"/g, "'");
  }
  text = text.replace(/\s+/g, " ").trim();
  const limit = FIELD_LIMITS[kind];
  if (text.length > limit) text = text.slice(0, limit - TRUNCATED.length).trimEnd() + TRUNCATED;
  return text;
}

/** For values placed inside a tag attribute. */
export function sanitizeAttribute(value: string): string {
  return sanitizeField(value, "name").replace(/["<>]/g, "");
}

/** Rough token estimate (design 8.5): characters divided by 4. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
