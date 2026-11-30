import { useCallback, useEffect, useRef, useState } from "react";
import { CHAT_UI, VOICE_TEXT } from "@/lib/chat-copy";
import {
  chooseEngine,
  isWhisperOff,
  markWhisperOff,
  pickRecordingType,
  requestTranscript,
  sessionStore,
  type VoiceCaps,
} from "./voice-engine";
import {
  startRecording,
  type Meter,
  type RecorderLike,
  type RecordingSession,
} from "./voice-recorder";
import { startVoiceSession, type RecognitionCtor } from "./voice-session";
import { mergeTranscript, speechLang } from "./voice-transcript";

// React side of voice input. Two engines (see voice-engine.ts):
//   whisper  record → upload once to /api/transcribe → text in the box (default)
//   browser  the browser's Web Speech API, live text (fallback)

/**
 * idle · listening (browser engine) · starting (whisper: waiting for the microphone) ·
 * recording · transcribing
 */
export type VoiceMode = "idle" | "listening" | "starting" | "recording" | "transcribing";

function recognitionCtor(): RecognitionCtor | undefined {
  const speech = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return speech.SpeechRecognition ?? speech.webkitSpeechRecognition;
}

function detectRecordingType(): string | null {
  try {
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) return null;
    return pickRecordingType((type) => MediaRecorder.isTypeSupported(type));
  } catch {
    return null;
  }
}

function createAudioContext(): AudioContext | null {
  try {
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    const ctx = new Ctx();
    // Created during the tap, so Safari lets it run; resume in case it starts suspended.
    void ctx.resume().catch(() => {});
    return ctx;
  } catch {
    return null;
  }
}

/** RMS level of the microphone, from an AnalyserNode on the recording's own stream. */
function createMeter(ctx: AudioContext, stream: MediaStream): Meter {
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return {
    level() {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += v * v;
      return Math.sqrt(sum / samples.length);
    },
    reliable: () => ctx.state === "running",
    close: () => source.disconnect(),
  };
}

/** `onText` receives the new input box content; it must be stable. */
export function useVoiceInput(onText: (text: string) => void) {
  /** Detected after hydration. */
  const [caps, setCaps] = useState<VoiceCaps>({ recorder: false, speech: false });
  const [whisperOff, setWhisperOff] = useState(false);
  const [mode, setMode] = useState<VoiceMode>("idle");
  /** The short line under the input box: the permission hint or an error. */
  const [notice, setNotice] = useState("");
  /** For screen readers: "Listening", "Recording", "Transcribing", "Done", "Stopped". */
  const [announcement, setAnnouncement] = useState("");
  /** Bumped when the text box comes back after a recording: focus it, cursor at the end. */
  const [returnTick, setReturnTick] = useState(0);
  /** Ends whatever is running (listening, recording or upload) without reporting. */
  const cancelRef = useRef<(() => void) | null>(null);
  const recordingRef = useRef<RecordingSession | null>(null);
  const recordingType = useRef<string | null>(null);
  const hinted = useRef(false);

  useEffect(() => {
    recordingType.current = detectRecordingType();
    setCaps({ recorder: !!recordingType.current, speech: !!recognitionCtor() });
    setWhisperOff(isWhisperOff(sessionStore));
  }, []);
  useEffect(() => () => cancelRef.current?.(), []);

  const engine = chooseEngine(caps, whisperOff);

  const showHint = () => {
    setNotice(hinted.current ? "" : VOICE_TEXT.allow);
    hinted.current = true;
  };
  const backToText = useCallback(() => setReturnTick((n) => n + 1), []);

  /** Stops anything running, keeping what is in the box, and clears the line under it. */
  const stop = useCallback(() => {
    setNotice("");
    const cancel = cancelRef.current;
    if (!cancel) return;
    cancelRef.current = null;
    recordingRef.current = null;
    cancel();
    setMode("idle");
    setAnnouncement(VOICE_TEXT.stopped);
  }, []);

  /** For closing the chat: also forgets the last announcement. */
  const reset = useCallback(() => {
    stop();
    setAnnouncement("");
  }, [stop]);

  /** The recording bar's X: discard the audio, back to the text box with its text. */
  const cancelRecording = useCallback(() => {
    stop();
    backToText();
  }, [stop, backToText]);

  const finishRecording = useCallback(() => recordingRef.current?.finish(), []);

  const startBrowser = useCallback(
    (typed: string) => {
      const Ctor = recognitionCtor();
      if (!Ctor) return;
      showHint();
      setMode("listening");
      setAnnouncement(VOICE_TEXT.listening);
      let ended = false;
      const cancel = startVoiceSession(Ctor, {
        typed,
        lang: speechLang(navigator.language),
        maxChars: CHAT_UI.maxMessageChars,
        onText,
        onReady: () => setNotice((line) => (line === VOICE_TEXT.allow ? "" : line)),
        onEnd: (message) => {
          ended = true;
          cancelRef.current = null;
          setMode("idle");
          setNotice(message ?? "");
          setAnnouncement(VOICE_TEXT.stopped);
        },
      });
      // The session can end before start returns (box already full, or start() threw).
      if (!ended) cancelRef.current = cancel;
    },
    [onText],
  );

  const startWhisper = useCallback(
    (typed: string) => {
      const type = recordingType.current;
      if (!type) return;
      if (typed.length >= CHAT_UI.maxMessageChars) {
        setNotice(VOICE_TEXT.limit);
        return;
      }
      showHint();
      setMode("starting");
      const audio = createAudioContext();
      const closeAudio = () => void audio?.close().catch(() => {});
      let live = true;
      let started = false;
      const done = (message: string, announce: string) => {
        live = false;
        cancelRef.current = null;
        recordingRef.current = null;
        setMode("idle");
        setNotice(message);
        setAnnouncement(announce);
        if (started) backToText();
      };

      const upload = async (blob: Blob, ms: number) => {
        const controller = new AbortController();
        cancelRef.current = () => {
          live = false;
          controller.abort();
        };
        recordingRef.current = null;
        setMode("transcribing");
        setAnnouncement(VOICE_TEXT.transcribing);
        const result = await requestTranscript(
          (url, init) => fetch(url, init),
          blob,
          ms,
          typed.length,
          controller.signal,
        );
        if (!live) return;
        if (result.ok) {
          if (!result.text) return done(VOICE_TEXT.noSpeech, VOICE_TEXT.stopped);
          onText(mergeTranscript(typed, result.text, "", CHAT_UI.maxMessageChars).text);
          return done("", VOICE_TEXT.done);
        }
        if (result.reason === "busy") {
          // Limit or service error: use the browser engine for the rest of this visit.
          markWhisperOff(sessionStore);
          setWhisperOff(true);
          return done(caps.speech ? VOICE_TEXT.busy : VOICE_TEXT.unavailable, VOICE_TEXT.stopped);
        }
        done(VOICE_TEXT.failed, VOICE_TEXT.stopped);
      };

      const session = startRecording(
        {
          getUserMedia: () =>
            navigator.mediaDevices.getUserMedia({
              audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
              video: false,
            }),
          createRecorder: (stream) =>
            new MediaRecorder(stream as MediaStream, {
              mimeType: type,
              audioBitsPerSecond: 32_000,
            }) as unknown as RecorderLike,
          createMeter: (stream) => (audio ? createMeter(audio, stream as MediaStream) : null),
        },
        {
          onStart: () => {
            started = true;
            setNotice("");
            setMode("recording");
            setAnnouncement(VOICE_TEXT.recording);
          },
          onEnd: (result) => {
            closeAudio();
            if (!live) return;
            if (result.kind === "audio") return void upload(result.blob, result.ms);
            done(
              result.kind === "silent" ? VOICE_TEXT.noSpeech : result.message,
              VOICE_TEXT.stopped,
            );
          },
        },
      );
      recordingRef.current = session;
      cancelRef.current = () => {
        live = false;
        session.cancel();
        closeAudio();
      };
    },
    [onText, caps.speech, backToText],
  );

  /** The mic button. `typed` is the current content of the input box. */
  const toggle = useCallback(
    (typed: string) => {
      if (cancelRef.current) return stop();
      if (engine === "whisper") startWhisper(typed);
      else if (engine === "browser") startBrowser(typed);
    },
    [engine, stop, startWhisper, startBrowser],
  );

  return {
    /** Which engine the next tap uses; null = no mic. */
    engine,
    mode,
    notice,
    announcement,
    returnTick,
    toggle,
    stop,
    reset,
    cancelRecording,
    finishRecording,
    /** Microphone level (RMS) for the waveform. */
    level: useCallback(() => recordingRef.current?.level() ?? 0, []),
    /** When the current recording started (ms since epoch). */
    startedAt: useCallback(() => recordingRef.current?.startedAt() || Date.now(), []),
  };
}
