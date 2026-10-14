/**
 * Function words dropped when a malformed call's prose target is matched
 * against the corrected call. Pronouns are included because the planner
 * restates first-person content in the third person ("I like my coffee" →
 * "The user likes their coffee"). A single UPPERCASE letter is kept as an
 * identifier ("Note A" vs "Note B") while the article "a" and the pronoun
 * "I" are dropped.
 */
const CORRELATION_STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "at",
  "for",
  "with",
  "that",
  "this",
  "these",
  "those",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "am",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
  "please",
  "user",
  "users",
  "i",
  "me",
  "my",
  "mine",
  "you",
  "your",
  "we",
  "our",
  "us",
  "he",
  "him",
  "his",
  "she",
  "her",
  "they",
  "them",
  "their",
  "it",
  "its",
]);

/**
 * Apostrophes are removed so a contraction stays one word ("don't" → "dont")
 * rather than leaving a stem that names something else ("don"). Combining
 * marks, such as Devanagari and Thai vowel signs, stay inside their word.
 */
export function correlationContentTerms(text: string): string[] {
  return text
    .replace(/['’]/g, "")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((token) => {
      if (!token) return false;
      const lower = token.toLowerCase();
      if (!CORRELATION_STOP_WORDS.has(lower)) return true;
      return token.length === 1 && token !== lower && lower !== "i";
    });
}
