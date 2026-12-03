import { sanitizeString } from "../middleware/sanitization";
import { createError } from "../middleware/errorHandler";

// An unpaired UTF-16 surrogate: Postgres can't store one.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * True for text Postgres can't store or that has no place in an id: a NUL
 * or other control character, or an unpaired surrogate.
 */
export const hasBadChars = (value: string): boolean =>
  /[\u0000-\u001f\u007f]/.test(value) || new RegExp(LONE_SURROGATE.source).test(value);

/** Replaces unpaired surrogates with U+FFFD (same length). */
export const wellFormed = (value: string): string => value.replace(LONE_SURROGATE, "\uFFFD");

/** The first `max` UTF-16 units, never leaving half of a surrogate pair (e.g. an emoji) at the cut. */
export const cutText = (value: string, max: number): string => value.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");

/**
 * Sanitizes free text coming from agents or users. The HTTP sanitizer only
 * covers top-level body fields, so services sanitize again (idempotent).
 * Returns undefined for undefined (field not provided) and null for empty.
 */
export function cleanText(
  value: string | null | undefined,
  field: string,
  maxLength: number,
  opts: { truncate?: boolean } = {}
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const cleaned = sanitizeString(wellFormed(value));
  if (cleaned.length === 0) return null;
  if (cleaned.length > maxLength) {
    if (opts.truncate) return cutText(cleaned, maxLength);
    throw createError(`${field} must be at most ${maxLength} characters`, 400);
  }
  return cleaned;
}

/** Max length of entry/timer descriptions. */
export const DESCRIPTION_MAX = 2000;

/**
 * Multi-line plain text (an address block, payment instructions, a memo),
 * only ever shown as text, never as HTML: so nothing that reads as markup is
 * removed ("Name <email>", "if > 30 days" stay as written). Control
 * characters go, spaces and tabs in a row become one, each line is trimmed,
 * blank lines at either end are dropped and at most one is kept in a row.
 * Null when nothing is left. Oversized input is refused before any work.
 */
export function cleanBlock(value: string | null | undefined, field: string, maxLength = 2000, maxLines = 20): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value.length > maxLength * 4) throw createError(`${field} must be at most ${maxLength} characters`, 400);
  const lines = wellFormed(value)
    .split(/\r\n|\r|\n/)
    .map((line) => line.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[ \u00a0]+/g, " ").trim());
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const kept = lines.filter((line, i) => line !== "" || lines[i - 1] !== "");
  if (kept.length === 0) return null;
  if (kept.length > maxLines) throw createError(`${field} must be at most ${maxLines} lines`, 400);
  const text = kept.join("\n");
  if (text.length > maxLength) throw createError(`${field} must be at most ${maxLength} characters`, 400);
  return text;
}
