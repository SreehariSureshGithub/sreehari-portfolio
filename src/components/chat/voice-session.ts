// One "mic on" period on top of the browser's Web Speech API, from the tap until it returns to
// idle. No React here, so scripts/test-voice.ts can drive it with a fake recognizer.

import { VOICE_TEXT } from "../../lib/chat-copy.ts";
import { mergeTranscript } from "./voice-transcript.ts";

export type RecognitionResultEvent = {
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
};

/** The part of SpeechRecognition used here (TypeScript's DOM types don't include it). */
export type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onaudiostart: (() => void) | null;
  onresult: ((event: RecognitionResultEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  abort(): void;
};

export type RecognitionCtor = new () => Recognition;

const SILENCE_MS = 8000;

const isRefusal = (error: string) => error === "not-allowed" || error === "service-not-allowed";

export function voiceErrorMessage(error: string): string {
  if (isRefusal(error)) return VOICE_TEXT.blocked;
  if (error === "audio-capture") return VOICE_TEXT.noMic;
  if (error === "no-speech") return VOICE_TEXT.noSpeech;
  if (error === "network") return VOICE_TEXT.unavailable;
  return VOICE_TEXT.failed;
}

type Options = {
  /** What was in the input box when the mic was tapped. */
  typed: string;
  lang: string;
  maxChars: number;
  silenceMs?: number;
  /** The new content of the input box. */
  onText: (text: string) => void;
  /** The microphone is open, so permission was granted. */
  onReady: () => void;
  /** The session ended by itself; `message` is the line to show, if any. Not called on cancel. */
  onEnd: (message: string | null) => void;
};

/** Starts listening and returns a cancel function that releases the microphone at once. */
export function startVoiceSession(
  Ctor: RecognitionCtor,
  { typed, lang, maxChars, silenceMs = SILENCE_MS, onText, onReady, onEnd }: Options,
): () => void {
  let text = typed;
  let current: Recognition | null = null;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let restarted = false;
  let heard = false;
  let over = false;

  /** Detaches before aborting, so a late event can never write into the box. */
  const release = () => {
    const recognition = current;
    if (!recognition) return;
    current = null;
    recognition.onaudiostart = null;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
    try {
      recognition.abort();
    } catch {
      // Already stopped.
    }
  };
  const cancel = () => {
    over = true;
    clearTimeout(silence);
    release();
  };
  const finish = (message: string | null) => {
    if (over) return;
    cancel();
    onEnd(message);
  };
  const armSilence = () => {
    clearTimeout(silence);
    silence = setTimeout(() => finish(heard ? null : VOICE_TEXT.noSpeech), silenceMs);
  };

  const listen = () => {
    // Results start from zero in every recognizer, so earlier words become part of the base.
    const base = text;
    try {
      const recognition = new Ctor();
      current = recognition;
      recognition.lang = lang;
      recognition.interimResults = true;
      recognition.continuous = true;
      // Silence is counted from when the microphone opens: the permission prompt doesn't count.
      recognition.onaudiostart = () => {
        onReady();
        if (silence === undefined) armSilence();
      };
      recognition.onresult = (event) => {
        if (current !== recognition) return;
        let final = "";
        let interim = "";
        for (const result of Array.from(event.results)) {
          const words = result[0]?.transcript ?? "";
          if (result.isFinal) final += ` ${words}`;
          else interim += ` ${words}`;
        }
        if (`${final}${interim}`.trim()) heard = true;
        onReady();
        armSilence();
        const merged = mergeTranscript(base, final, interim, maxChars);
        text = merged.text;
        onText(text);
        if (merged.full) finish(VOICE_TEXT.limit);
      };
      recognition.onerror = ({ error }) => {
        // "aborted" here is the browser's doing (ours is detached): the end event follows.
        if (error === "aborted") return;
        // Some browsers refuse a restart that isn't a tap; that isn't a blocked microphone.
        finish(restarted && isRefusal(error) ? null : voiceErrorMessage(error));
      };
      // Some browsers (iOS Safari) end the session on their own: restart once.
      recognition.onend = () => {
        if (restarted) return finish(null);
        restarted = true;
        release();
        listen();
      };
      recognition.start();
    } catch {
      finish(restarted ? null : VOICE_TEXT.failed);
    }
  };

  if (typed.length >= maxChars) finish(VOICE_TEXT.limit);
  else listen();
  return cancel;
}
