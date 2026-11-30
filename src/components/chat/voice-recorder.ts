// One recording for the "whisper" engine: microphone → MediaRecorder, with a level meter for the
// waveform and the silence check. No React and no DOM types, so scripts/test-voice.ts can drive
// it with a fake microphone.

import { VOICE_TEXT } from "../../lib/chat-copy.ts";
import { MAX_RECORDING_MS } from "../../lib/voice-audio.ts";

export type StreamLike = { getTracks(): { stop(): void }[] };

export type RecorderLike = {
  mimeType: string;
  state: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  start(): void;
  stop(): void;
};

export type Meter = {
  /** Current input level, 0..1. */
  level(): number;
  /** False when the audio graph isn't running (e.g. a suspended AudioContext): no silence verdict. */
  reliable(): boolean;
  close(): void;
};

export type RecordingDeps = {
  getUserMedia: () => Promise<StreamLike>;
  createRecorder: (stream: StreamLike) => RecorderLike;
  createMeter: (stream: StreamLike) => Meter | null;
};

export type RecordingResult =
  | { kind: "audio"; blob: Blob; ms: number }
  /** Nothing above the threshold during the whole recording: not uploaded. */
  | { kind: "silent" }
  | { kind: "error"; message: string };

type Options = {
  maxMs?: number;
  /** How often the level is sampled for the silence check. */
  sampleMs?: number;
  /** Level (RMS, 0..1) that counts as sound. */
  threshold?: number;
  /** Recording has started (permission granted, recorder running). */
  onStart: () => void;
  /** Called once, unless the recording is cancelled. */
  onEnd: (result: RecordingResult) => void;
};

/** RMS above this counts as sound. Room noise is ~0.002–0.01; speech is ~0.05 and up. */
export const SOUND_THRESHOLD = 0.02;

function microphoneError(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return VOICE_TEXT.blocked;
  if (name === "NotFoundError" || name === "OverconstrainedError") return VOICE_TEXT.noMic;
  return VOICE_TEXT.failed;
}

export function startRecording(
  deps: RecordingDeps,
  { maxMs = MAX_RECORDING_MS, sampleMs = 50, threshold = SOUND_THRESHOLD, onStart, onEnd }: Options,
) {
  let over = false;
  let stream: StreamLike | null = null;
  let recorder: RecorderLike | null = null;
  let meter: Meter | null = null;
  let sampler: ReturnType<typeof setInterval> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  let startedAt = 0;
  let stoppedAt = 0;
  let peak = 0;
  let measured = false;
  let current = 0;
  const chunks: Blob[] = [];

  const release = () => {
    clearInterval(sampler);
    clearTimeout(limit);
    for (const track of stream?.getTracks() ?? []) {
      try {
        track.stop();
      } catch {
        // Already stopped.
      }
    }
    try {
      meter?.close();
    } catch {
      // Already closed.
    }
    meter = null;
  };

  const end = (result: RecordingResult) => {
    if (over) return;
    over = true;
    release();
    onEnd(result);
  };

  const sample = () => {
    if (!meter) return;
    try {
      current = meter.level();
      if (meter.reliable()) {
        measured = true;
        peak = Math.max(peak, current);
      }
    } catch {
      // A meter that fails just stops informing the silence check.
    }
  };

  const onStopped = () => {
    if (over) return;
    if (measured && peak < threshold) return end({ kind: "silent" });
    const type = recorder?.mimeType || chunks[0]?.type || "";
    const blob = new Blob(chunks, { type });
    if (!blob.size) return end({ kind: "error", message: VOICE_TEXT.failed });
    end({ kind: "audio", blob, ms: (stoppedAt || Date.now()) - startedAt });
  };

  const begin = (granted: StreamLike) => {
    stream = granted;
    if (over) return release();
    try {
      meter = deps.createMeter(granted);
    } catch {
      meter = null;
    }
    try {
      const rec = deps.createRecorder(granted);
      recorder = rec;
      rec.ondataavailable = (event) => {
        if (event.data?.size) chunks.push(event.data);
      };
      rec.onstop = onStopped;
      rec.onerror = () => end({ kind: "error", message: VOICE_TEXT.failed });
      rec.start();
    } catch {
      return end({ kind: "error", message: VOICE_TEXT.failed });
    }
    startedAt = Date.now();
    sampler = setInterval(sample, sampleMs);
    limit = setTimeout(finish, maxMs);
    onStart();
  };

  /** Stops recording and reports the result (audio, silent or error). */
  function finish() {
    if (over || !recorder || recorder.state === "inactive") return;
    sample();
    clearInterval(sampler);
    clearTimeout(limit);
    stoppedAt = Date.now();
    try {
      recorder.stop();
    } catch {
      end({ kind: "error", message: VOICE_TEXT.failed });
    }
  }

  /** Discards everything and releases the microphone. Reports nothing. */
  function cancel() {
    if (over) return;
    over = true;
    const rec = recorder;
    if (rec) {
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      try {
        if (rec.state !== "inactive") rec.stop();
      } catch {
        // Already stopped.
      }
    }
    release();
  }

  deps.getUserMedia().then(begin, (error: unknown) => {
    if (!over) end({ kind: "error", message: microphoneError(error) });
  });

  return {
    finish,
    cancel,
    /** Latest sampled level, for the waveform. */
    level: () => current,
    /** When recording started (ms since epoch), 0 before. */
    startedAt: () => startedAt,
  };
}

export type RecordingSession = ReturnType<typeof startRecording>;
