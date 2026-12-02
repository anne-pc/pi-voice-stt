import type { VoiceCommandsConfig } from "../config/types";

export type VoiceCommand = "send" | "clear" | "newline" | "stop" | "repeat" | "end";

export type VoiceCommandResult = {
  command: VoiceCommand | null;
  text: string;
};

const TRAILING_PUNCTUATION = /[\s.!?,;:]+$/u;
const LEADING_PUNCTUATION = /^[\s.!?,;:]+/u;

/** Wake-word phrases stripped from the START of a dictation segment
 * (pi-vad includes the pre-roll, so whisper hears "hey pi …"). */
const WAKE_WORD_PHRASES = ["hey pi", "hey pie", "hey pea", "hi pi", "hey p i", "hey p", "a pi", "oh pi"];

/**
 * Strip a leading wake word from a transcript (case-insensitive, tolerant of
 * whisper's punctuation/whitespace). Pure and deterministic.
 */
export const stripWakeWord = (text: string): string => {
  let stripped = text.trim();
  // match on a compacted form (removes spaces/punctuation) so whisper variants
  // like "heypi", "hey, pi", "hey p i" all match, then cut by character
  // positions in the original string
  const compact = stripped.toLowerCase().replace(/[\s.,!?'"-]+/g, "");
  // build an index map: compact position -> original position
  const map: number[] = [];
  let ci = 0;
  for (let oi = 0; oi < stripped.length; oi++) {
    if (!/[\s.,!?'"-]/u.test(stripped[oi]!)) {
      map[ci] = oi;
      ci++;
    }
  }
  for (const phrase of WAKE_WORD_PHRASES) {
    const compactPhrase = phrase.replace(/\s+/g, "");
    if (compact === compactPhrase) return "";
    if (compact.startsWith(compactPhrase)) {
      const cut = map[compactPhrase.length] ?? stripped.length;
      const rest = stripped.slice(cut).replace(LEADING_PUNCTUATION, "").trim();
      if (rest) return rest;
      return "";
    }
  }
  return text;
};

/**
 * Detect a trailing voice command keyword in a transcript. Matching is
 * case-insensitive, ignores trailing punctuation (whisper often adds a period)
 * and requires a word boundary before the phrase. Returns the matched command
 * (if any) and the transcript with the keyword removed. Pure and deterministic.
 */
export const parseVoiceCommand = (text: string, config: VoiceCommandsConfig): VoiceCommandResult => {
  if (!config.enabled) return { command: null, text };

  const order: VoiceCommand[] = ["send", "clear", "newline", "stop", "repeat", "end"];
  const stripped = stripWakeWord(text).replace(TRAILING_PUNCTUATION, "");
  const lower = stripped.toLowerCase();

  for (const command of order) {
    const phrases = [...config[command]].map((phrase) => phrase.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
    for (const phrase of phrases) {
      const lowerPhrase = phrase.toLowerCase();
      if (lower === lowerPhrase) return { command, text: "" };
      if (lower.endsWith(lowerPhrase)) {
        const start = stripped.length - phrase.length;
        const before = stripped[start - 1];
        if (before === undefined || /\s/u.test(before)) {
          return { command, text: stripped.slice(0, start).replace(TRAILING_PUNCTUATION, "") };
        }
      }
    }
  }

  return { command: null, text };
};
