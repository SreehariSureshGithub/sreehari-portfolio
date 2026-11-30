// Which voice engine to use, and the upload to /api/transcribe. No React (scripts/test-voice.ts).
//   "whisper": record with MediaRecorder, upload once, the server transcribes (default).
//   "browser": the browser's Web Speech API, live text (fallback).

import { RECORDING_TYPES, isAcceptedAudioType } from "../../lib/voice-audio.ts";

export type VoiceEngine = "whisper" | "browser";
export type VoiceCaps = {
  /** getUserMedia + MediaRecorder with a format the server accepts. */
  recorder: boolean;
  /** SpeechRecognition / webkitSpeechRecognition. */
  speech: boolean;
};

/** `whisperOff`: /api/transcribe hit a limit or a service error earlier in this visit. */
export function chooseEngine(caps: VoiceCaps, whisperOff: boolean): VoiceEngine | null {
  if (caps.recorder && !whisperOff) return "whisper";
  if (caps.speech) return "browser";
  return null;
}

/** The first recording type the browser supports and the server accepts, or null. */
export function pickRecordingType(isTypeSupported: (type: string) => boolean): string | null {
  for (const type of RECORDING_TYPES) {
    try {
      if (isTypeSupported(type) && isAcceptedAudioType(type)) return type;
    } catch {
      // Treat as unsupported.
    }
  }
  return null;
}

type KeyValueStore = Pick<Storage, "getItem" | "setItem">;

const WHISPER_OFF_KEY = "sreehari-ai-voice:whisper-off";

/** sessionStorage, read lazily: it can throw when site data is blocked. */
export const sessionStore = (): KeyValueStore | undefined => window.sessionStorage;

export function isWhisperOff(store: () => KeyValueStore | undefined): boolean {
  try {
    return store()?.getItem(WHISPER_OFF_KEY) === "1";
  } catch {
    return false;
  }
}

export function markWhisperOff(store: () => KeyValueStore | undefined): void {
  try {
    store()?.setItem(WHISPER_OFF_KEY, "1");
  } catch {
    // Storage blocked: the in-memory flag in the hook still covers this page view.
  }
}

export type TranscriptResult =
  { ok: true; text: string } | { ok: false; reason: "busy" | "failed" | "aborted" };

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Uploads the recording once. "busy" = a limit or service error (switch engines),
 * "failed" = this request was refused (bad type, too large), "aborted" = cancelled by us.
 */
export async function requestTranscript(
  fetchImpl: Fetch,
  audio: Blob,
  durationMs: number,
  typedLength: number,
  signal: AbortSignal,
): Promise<TranscriptResult> {
  try {
    const res = await fetchImpl("/api/transcribe", {
      method: "POST",
      headers: {
        "content-type": audio.type,
        "x-audio-ms": String(Math.round(durationMs)),
        "x-typed-length": String(typedLength),
      },
      body: audio,
      signal,
    });
    if (res.status === 429 || res.status >= 500) return { ok: false, reason: "busy" };
    if (!res.ok) return { ok: false, reason: "failed" };
    const body = (await res.json()) as { text?: unknown };
    if (typeof body.text !== "string") return { ok: false, reason: "busy" };
    return { ok: true, text: body.text.trim() };
  } catch {
    return { ok: false, reason: signal.aborted ? "aborted" : "busy" };
  }
}
