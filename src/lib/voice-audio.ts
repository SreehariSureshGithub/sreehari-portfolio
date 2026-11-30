// Audio formats for voice input, shared by the recorder (browser) and /api/transcribe (server).
// Only what MediaRecorder produces: WebM/Opus (Chrome, Edge), Ogg/Opus (Firefox), MP4/AAC (Safari).

/** In order of preference for the recorder. */
export const RECORDING_TYPES = [
  "audio/webm;codecs=opus",
  "audio/ogg;codecs=opus",
  "audio/mp4",
  "audio/webm",
] as const;

/** Largest upload /api/transcribe accepts (60 s at 32 kbit/s is ~240 KB). */
export const MAX_AUDIO_BYTES = 1024 * 1024;

/** Longest recording, in milliseconds. */
export const MAX_RECORDING_MS = 60_000;

function parse(contentType: string): { base: string; codecs: string | undefined } {
  const [base = "", ...params] = contentType
    .toLowerCase()
    .split(";")
    .map((s) => s.trim());
  const codecs = params
    .find((p) => p.startsWith("codecs="))
    ?.slice("codecs=".length)
    .replace(/"/g, "");
  return { base, codecs };
}

/** True for the MIME types MediaRecorder produces and Whisper reads. */
export function isAcceptedAudioType(contentType: string): boolean {
  const { base, codecs } = parse(contentType);
  if (base === "audio/webm" || base === "audio/ogg") return !codecs || codecs === "opus";
  if (base === "audio/mp4") return !codecs || /^(mp4a(\.[0-9a-f.]+)?|aac)$/.test(codecs);
  return false;
}

/** File name extension for an accepted type (the transcription API reads the format from it). */
export function audioExtension(contentType: string): "webm" | "ogg" | "mp4" {
  const { base } = parse(contentType);
  return base === "audio/ogg" ? "ogg" : base === "audio/mp4" ? "mp4" : "webm";
}
