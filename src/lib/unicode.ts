/**
 * Grapheme-safe Unicode truncation & UTF-16 surrogate sanitization helpers.
 *
 * Prevents `.slice()` from ever splitting emoji surrogate pairs (e.g. 🕊️, 👑),
 * ZWJ sequences (e.g. ❤️‍🩹, 👨‍👩‍👧‍👦), or Gujarati combining marks in half, which
 * otherwise produce invalid lone UTF-16 surrogates rejected by Telegram Bot API
 * (notably `sendRichMessage`).
 */

let cachedSegmenter: Intl.Segmenter | null | undefined;

const getGraphemeSegmenter = (): Intl.Segmenter | null => {
  if (cachedSegmenter !== undefined) return cachedSegmenter;
  try {
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      cachedSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
    } else {
      cachedSegmenter = null;
    }
  } catch {
    cachedSegmenter = null;
  }
  return cachedSegmenter;
};

/**
 * Strips any unpaired (lone) UTF-16 high/low surrogates and invalid control
 * characters while preserving valid emojis, ZWJ sequences, Gujarati, Urdu,
 * tabs, and newlines.
 */
export const sanitizeUnicodeText = (value: unknown): string => {
  const str = String(value ?? "");
  if (!str) return "";
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += str[i] + str[i + 1];
        i++;
      }
      // Drop unpaired high surrogate cleanly
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Drop unpaired low surrogate cleanly
    } else if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code !== 0x7f)
    ) {
      out += str[i];
    }
  }
  return out;
};

/**
 * Truncates text to at most `maxUnits` UTF-16 code units without ever
 * splitting a Unicode grapheme cluster (emojis, ZWJ, variation selectors,
 * combining matras).
 */
export const safeTruncate = (
  value: unknown,
  maxUnits: number,
  options: { ellipsis?: boolean } = {}
): string => {
  const clean = sanitizeUnicodeText(value);
  const max = Math.max(1, Math.floor(maxUnits));
  if (clean.length <= max) return clean;

  const useEllipsis = options.ellipsis !== false && max > 1;
  const budget = useEllipsis ? max - 1 : max;

  const segmenter = getGraphemeSegmenter();
  let acc = "";

  if (segmenter) {
    for (const { segment } of Array.from(segmenter.segment(clean))) {
      if (acc.length + segment.length > budget) break;
      acc += segment;
    }
  } else {
    // Code-point fallback if Intl.Segmenter is unavailable
    for (const ch of Array.from(clean)) {
      if (acc.length + ch.length > budget) break;
      acc += ch;
    }
  }

  // Avoid leaving trailing space right before ellipsis
  const trimmed = acc.trimEnd();
  const base = trimmed.length > 0 ? trimmed : acc;
  return useEllipsis ? `${base}…` : base;
};

/**
 * Deeply sanitizes all strings inside a JSON-serializable payload so no
 * unpaired surrogate can ever reach Telegram Bot API.
 */
export const sanitizePayloadDeep = <T>(input: T): T => {
  if (typeof input === "string") {
    return sanitizeUnicodeText(input) as unknown as T;
  }
  if (Array.isArray(input)) {
    return input.map((item) => sanitizePayloadDeep(item)) as unknown as T;
  }
  if (input && typeof input === "object") {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(input as Record<string, any>)) {
      out[k] = sanitizePayloadDeep(v);
    }
    return out as T;
  }
  return input;
};
