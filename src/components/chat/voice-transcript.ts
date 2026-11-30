// Pure helpers for voice input (checked by scripts/test-voice.ts).

/**
 * The input box while listening: what the visitor had typed, then the final and interim speech,
 * capped at `max` characters. `full` means the cap is reached and listening should stop.
 * Typed text is never cut or reformatted: speech is only appended after it.
 */
export function mergeTranscript(
  typed: string,
  final: string,
  interim: string,
  max: number,
): { text: string; full: boolean } {
  const speech = `${final} ${interim}`.replace(/\s+/g, " ").trim();
  if (!speech || typed.length >= max) return { text: typed, full: typed.length >= max };
  const gap = !typed || /\s$/.test(typed) ? "" : " ";
  const text = `${typed}${gap}${speech}`.slice(0, max);
  return { text, full: text.length >= max };
}

/** The browser's language if it is an English variant, otherwise US English. */
export function speechLang(browserLang: string | undefined): string {
  return browserLang && /^en(-|$)/i.test(browserLang) ? browserLang : "en-US";
}
