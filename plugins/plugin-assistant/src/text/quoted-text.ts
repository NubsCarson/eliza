/** Quoted text is a record's title or content, never the request's wording. */
export const QUOTED_TEXT =
  /"[^"]*"|(?<![\p{L}\p{N}])'[^']*'(?![\p{L}\p{N}])|“[^”]*”|‘[^’]*’|`[^`]*`/gu;
