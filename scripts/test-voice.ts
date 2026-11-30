// Unit checks for voice input: transcript merging and the 500-character cap, language choice,
// engine choice, the recording session (silence, 60-second stop, cancel, errors) against a fake
// microphone, the upload's status handling, and the browser fallback session against a fake
// speech recognizer.
// Run: npm run test:voice
// In-process: no browser, no server, no Groq calls. Exits with code 1 if any check fails.

import { mergeTranscript, speechLang } from "../src/components/chat/voice-transcript.ts";
import {
  chooseEngine,
  isWhisperOff,
  markWhisperOff,
  pickRecordingType,
  requestTranscript,
} from "../src/components/chat/voice-engine.ts";
import {
  startRecording,
  type RecorderLike,
  type RecordingResult,
  type StreamLike,
} from "../src/components/chat/voice-recorder.ts";
import { isAcceptedAudioType } from "../src/lib/voice-audio.ts";
import {
  startVoiceSession,
  voiceErrorMessage,
  type Recognition,
  type RecognitionResultEvent,
} from "../src/components/chat/voice-session.ts";
import { VOICE_TEXT } from "../src/lib/chat-copy.ts";

const failures: string[] = [];
let count = 0;
function check(name: string, actual: unknown, expected: unknown) {
  count++;
  const got = JSON.stringify(actual);
  const want = JSON.stringify(expected);
  console.log(
    `${got === want ? "pass" : "FAIL"}  ${name}${got === want ? "" : ` — got ${got}, want ${want}`}`,
  );
  if (got !== want) failures.push(name);
}

// ----------------------------------------------------------------------------- merging --

const merge = (typed: string, final: string, interim: string, max = 500) =>
  mergeTranscript(typed, final, interim, max);

check("nothing typed, nothing heard", merge("", "", ""), { text: "", full: false });
check("interim only", merge("", "", "what does"), { text: "what does", full: false });
check("final then interim", merge("", "what does", " he do"), {
  text: "what does he do",
  full: false,
});
check("typed text is kept, speech follows a space", merge("Hi.", "tell me more", ""), {
  text: "Hi. tell me more",
  full: false,
});
check("no double space after a trailing space", merge("Hi ", " there", ""), {
  text: "Hi there",
  full: false,
});
check("a typed trailing newline is kept as the separator", merge("Hi\n", "there", ""), {
  text: "Hi\nthere",
  full: false,
});
check(
  "engine spacing is normalised",
  merge("", "  what   is  ", "  he doing ").text,
  "what is he doing",
);
check("silent speech leaves typed text untouched", merge("  Hi  ", " ", ""), {
  text: "  Hi  ",
  full: false,
});
check("one under the cap", merge("", "abcd", "", 5), { text: "abcd", full: false });
check("exactly the cap counts as reached", merge("", "abcde", "", 5), {
  text: "abcde",
  full: true,
});
check("over the cap keeps the first characters", merge("ab", "cdefgh", "", 5), {
  text: "ab cd",
  full: true,
});
check("interim text counts towards the cap", merge("", "abc", "defg", 5), {
  text: "abc d",
  full: true,
});
const long = merge("x".repeat(490), "y".repeat(40), "");
check("500 limit: length", long.text.length, 500);
check("500 limit: reached", long.full, true);
check("typed text already over the cap is never cut", merge("abcdefgh", "more", "", 5), {
  text: "abcdefgh",
  full: true,
});

// ---------------------------------------------------------------------------- language --

check("British English kept", speechLang("en-GB"), "en-GB");
check("Indian English kept", speechLang("en-IN"), "en-IN");
check("bare en kept", speechLang("en"), "en");
check("other language falls back", speechLang("ml-IN"), "en-US");
check("a code that only starts with 'en' falls back", speechLang("enm"), "en-US");
check("missing language falls back", speechLang(undefined), "en-US");

// ------------------------------------------------------------------------------ errors --

check("permission denied", voiceErrorMessage("not-allowed"), VOICE_TEXT.blocked);
check("service not allowed", voiceErrorMessage("service-not-allowed"), VOICE_TEXT.blocked);
check("no microphone", voiceErrorMessage("audio-capture"), VOICE_TEXT.noMic);
check("no speech", voiceErrorMessage("no-speech"), VOICE_TEXT.noSpeech);
check("network", voiceErrorMessage("network"), VOICE_TEXT.unavailable);
check("unknown error", voiceErrorMessage("language-not-supported"), VOICE_TEXT.failed);

// ----------------------------------------------------------------------------- session --

class FakeRecognition implements Recognition {
  static made: FakeRecognition[] = [];
  static failStartAfter = Infinity;
  lang = "";
  interimResults = false;
  continuous = false;
  onaudiostart: Recognition["onaudiostart"] = null;
  onresult: Recognition["onresult"] = null;
  onerror: Recognition["onerror"] = null;
  onend: Recognition["onend"] = null;
  started = false;
  aborted = false;
  constructor() {
    FakeRecognition.made.push(this);
  }
  start() {
    if (FakeRecognition.made.length > FakeRecognition.failStartAfter) throw new Error("nope");
    this.started = true;
  }
  abort() {
    this.aborted = true;
  }
  /** Delivers results as [transcript, isFinal] pairs. */
  say(...parts: [string, boolean][]) {
    const results = parts.map(([transcript, isFinal]) => ({ 0: { transcript }, isFinal }));
    this.onresult?.({ results } as RecognitionResultEvent);
  }
}

const SILENCE = 40;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function open(typed = "", maxChars = 500) {
  FakeRecognition.made = [];
  FakeRecognition.failStartAfter = Infinity;
  const log = { texts: [] as string[], ready: 0, ends: [] as (string | null)[] };
  const cancel = startVoiceSession(FakeRecognition, {
    typed,
    lang: "en-GB",
    maxChars,
    silenceMs: SILENCE,
    onText: (text) => log.texts.push(text),
    onReady: () => log.ready++,
    onEnd: (message) => log.ends.push(message),
  });
  const rec = (i = FakeRecognition.made.length - 1) => FakeRecognition.made[i]!;
  return { log, cancel, rec };
}

{
  const { rec, cancel } = open();
  const r = rec();
  check(
    "starts a live, continuous recognizer",
    [r.started, r.interimResults, r.continuous, r.lang],
    [true, true, true, "en-GB"],
  );
  cancel();
}
{
  const { log, rec, cancel } = open("Hi.");
  rec().say(["what does", false]);
  rec().say(["what does he", true], [" do", false]);
  check("text updates live after the typed prefix", log.texts, [
    "Hi. what does",
    "Hi. what does he do",
  ]);
  cancel();
  check("cancel releases the microphone", rec().aborted, true);
  check("cancel is silent", log.ends, []);
}
{
  const { log, rec, cancel } = open();
  const r = rec();
  const late = r.onresult;
  cancel();
  late?.({ results: [{ 0: { transcript: "late" }, isFinal: true }] });
  check("nothing is written after cancel", log.texts, []);
}
{
  const { log, rec } = open("ab", 5);
  rec().say(["cdefgh", false]);
  check("limit: keeps the first characters", log.texts, ["ab cd"]);
  check("limit: stops with a message", log.ends, [VOICE_TEXT.limit]);
  check("limit: releases the microphone", rec().aborted, true);
}
{
  const { log } = open("abcdef", 5);
  check("already full: never starts", FakeRecognition.made.length, 0);
  check("already full: says why, leaves the text", [log.ends, log.texts], [[VOICE_TEXT.limit], []]);
}
{
  const { log, rec } = open();
  rec().onerror?.({ error: "not-allowed" });
  rec(0).onend?.();
  check(
    "denied: one message, no restart",
    [log.ends, FakeRecognition.made.length],
    [[VOICE_TEXT.blocked], 1],
  );
}
{
  const { log, rec, cancel } = open();
  rec().onerror?.({ error: "aborted" });
  check("a browser 'aborted' error waits for the end event", log.ends, []);
  cancel();
}
{
  const { log, rec } = open("Hi.");
  rec().onaudiostart?.();
  rec().say(["first part", false]);
  rec().onend?.();
  check("ended by the browser: restarts once", FakeRecognition.made.length, 2);
  rec().say(["second part", true]);
  check("restart keeps earlier words", log.texts.at(-1), "Hi. first part second part");
  rec().onend?.();
  check("second browser end: back to idle", [log.ends, FakeRecognition.made.length], [[null], 2]);
}
{
  const { log, rec } = open();
  rec().onaudiostart?.();
  rec().onend?.();
  rec().onerror?.({ error: "not-allowed" });
  check("a refused restart is quiet", log.ends, [null]);
}
{
  FakeRecognition.made = [];
  const ends: (string | null)[] = [];
  const cancel = startVoiceSession(FakeRecognition, {
    typed: "",
    lang: "en-US",
    maxChars: 500,
    onText: () => {},
    onReady: () => {},
    onEnd: (message) => ends.push(message),
  });
  FakeRecognition.failStartAfter = 1;
  FakeRecognition.made[0]!.onend?.();
  check("a restart that throws ends quietly", ends, [null]);
  cancel();
}
{
  FakeRecognition.made = [];
  FakeRecognition.failStartAfter = 0;
  const ends: (string | null)[] = [];
  let threw = false;
  try {
    startVoiceSession(FakeRecognition, {
      typed: "",
      lang: "en-US",
      maxChars: 500,
      onText: () => {},
      onReady: () => {},
      onEnd: (message) => ends.push(message),
    });
  } catch {
    threw = true;
  }
  check("a start that throws is reported, not thrown", [threw, ends], [false, [VOICE_TEXT.failed]]);
}
{
  const { log } = open();
  await wait(SILENCE * 2);
  check("waiting on the permission prompt is not silence", log.ends, []);
}
{
  const { log, rec } = open();
  rec().onaudiostart?.();
  check("microphone open: ready", log.ready, 1);
  await wait(SILENCE * 2);
  check("silence with nothing heard: says so", log.ends, [VOICE_TEXT.noSpeech]);
  check("silence: releases the microphone", rec().aborted, true);
}
{
  const { log, rec } = open();
  rec().onaudiostart?.();
  rec().say(["hello", true]);
  await wait(SILENCE * 2);
  check("silence after speech: quiet stop", log.ends, [null]);
}
{
  const { log, rec } = open();
  rec().onaudiostart?.();
  await wait(SILENCE * 0.6);
  rec().onend?.();
  rec().onaudiostart?.();
  await wait(SILENCE * 0.6);
  check("a restart does not extend the silence window", log.ends.length, 1);
}

// ------------------------------------------------------------------------ engine choice --

check(
  "recorder available: whisper",
  chooseEngine({ recorder: true, speech: true }, false),
  "whisper",
);
check(
  "whisper without speech API",
  chooseEngine({ recorder: true, speech: false }, false),
  "whisper",
);
check("no recorder: browser", chooseEngine({ recorder: false, speech: true }, false), "browser");
check(
  "whisper failed earlier: browser",
  chooseEngine({ recorder: true, speech: true }, true),
  "browser",
);
check(
  "whisper failed, no speech API: none",
  chooseEngine({ recorder: true, speech: false }, true),
  null,
);
check("nothing available: none", chooseEngine({ recorder: false, speech: false }, false), null);

check(
  "recording type: webm/opus first",
  pickRecordingType(() => true),
  "audio/webm;codecs=opus",
);
check(
  "recording type: Safari's mp4",
  pickRecordingType((t) => t.startsWith("audio/mp4")),
  "audio/mp4",
);
check(
  "recording type: none we accept",
  pickRecordingType((t) => t === "audio/wav"),
  null,
);
for (const t of [
  "audio/webm;codecs=opus",
  "audio/ogg; codecs=opus",
  "audio/mp4",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/webm",
]) {
  check(`accepted type ${t}`, isAcceptedAudioType(t), true);
}
for (const t of [
  "audio/wav",
  "audio/webm;codecs=vp8",
  "video/webm",
  "text/plain",
  "",
  "audio/mpeg",
]) {
  check(`rejected type ${JSON.stringify(t)}`, isAcceptedAudioType(t), false);
}

{
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  check(
    "whisper on by default",
    isWhisperOff(() => storage),
    false,
  );
  markWhisperOff(() => storage);
  check(
    "whisper off after a failure this visit",
    isWhisperOff(() => storage),
    true,
  );
  const broken = () => {
    throw new Error("blocked");
  };
  check("blocked storage reads as on", isWhisperOff(broken), false);
  let threw = false;
  try {
    markWhisperOff(broken);
  } catch {
    threw = true;
  }
  check("blocked storage never throws", threw, false);
}

// ------------------------------------------------------------------------------ upload --

{
  const calls: { url: string; init: RequestInit }[] = [];
  const respond = (status: number, body: unknown) => async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  const blob = new Blob([new Uint8Array(10)], { type: "audio/webm;codecs=opus" });
  const signal = new AbortController().signal;
  check(
    "upload: text",
    await requestTranscript(respond(200, { text: "  hello " }), blob, 3200, 12, signal),
    { ok: true, text: "hello" },
  );
  const sent = calls[0]!;
  const headers = new Headers(sent.init.headers);
  check(
    "upload: one POST of the raw audio with its type",
    [sent.url, sent.init.method, sent.init.body === blob, headers.get("content-type")],
    ["/api/transcribe", "POST", true, "audio/webm;codecs=opus"],
  );
  check(
    "upload: duration and typed length",
    [headers.get("x-audio-ms"), headers.get("x-typed-length")],
    ["3200", "12"],
  );
  for (const status of [429, 500, 502, 503, 504]) {
    check(
      `upload: ${status} is busy`,
      await requestTranscript(respond(status, { error: "x" }), blob, 1, 0, signal),
      { ok: false, reason: "busy" },
    );
  }
  for (const status of [400, 403, 413]) {
    check(
      `upload: ${status} failed`,
      await requestTranscript(respond(status, { error: "x" }), blob, 1, 0, signal),
      { ok: false, reason: "failed" },
    );
  }
  check(
    "upload: network failure is busy",
    await requestTranscript(
      async () => {
        throw new TypeError("offline");
      },
      blob,
      1,
      0,
      signal,
    ),
    { ok: false, reason: "busy" },
  );
  check(
    "upload: bad JSON is busy",
    await requestTranscript(
      async () => new Response("<html>", { status: 200 }),
      blob,
      1,
      0,
      signal,
    ),
    { ok: false, reason: "busy" },
  );
  const aborted = new AbortController();
  aborted.abort();
  check(
    "upload: aborted",
    await requestTranscript(
      async () => {
        throw new DOMException("aborted", "AbortError");
      },
      blob,
      1,
      0,
      aborted.signal,
    ),
    { ok: false, reason: "aborted" },
  );
}

// --------------------------------------------------------------------------- recording --

class FakeStream implements StreamLike {
  tracks = [
    {
      stopped: false,
      stop() {
        this.stopped = true;
      },
    },
  ];
  getTracks() {
    return this.tracks;
  }
  get live() {
    return this.tracks.some((t) => !t.stopped);
  }
}

class FakeRecorder implements RecorderLike {
  mimeType = "audio/webm;codecs=opus";
  state = "inactive";
  ondataavailable: RecorderLike["ondataavailable"] = null;
  onstop: RecorderLike["onstop"] = null;
  onerror: RecorderLike["onerror"] = null;
  start() {
    this.state = "recording";
  }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    // Like a real MediaRecorder: the data and stop events arrive asynchronously.
    setTimeout(() => {
      this.ondataavailable?.({ data: new Blob([new Uint8Array(64)], { type: this.mimeType }) });
      this.onstop?.();
    }, 0);
  }
}

type Mic = {
  stream: FakeStream;
  recorder: FakeRecorder;
  level: number;
  reliable: boolean;
  closed: boolean;
  grant: () => void;
  deny: (name: string) => void;
};

function record(maxMs = 60_000) {
  let grant!: (s: StreamLike) => void;
  let deny!: (e: unknown) => void;
  const mic: Mic = {
    stream: new FakeStream(),
    recorder: new FakeRecorder(),
    level: 0,
    reliable: true,
    closed: false,
    grant: () => grant(mic.stream),
    deny: (name) => deny(new DOMException("no", name)),
  };
  const log = { started: 0, ends: [] as RecordingResult[] };
  const session = startRecording(
    {
      getUserMedia: () =>
        new Promise<StreamLike>((resolve, reject) => {
          grant = resolve;
          deny = reject;
        }),
      createRecorder: () => mic.recorder,
      createMeter: () => ({
        level: () => mic.level,
        reliable: () => mic.reliable,
        close: () => {
          mic.closed = true;
        },
      }),
    },
    {
      maxMs,
      sampleMs: 5,
      threshold: 0.02,
      onStart: () => log.started++,
      onEnd: (result) => log.ends.push(result),
    },
  );
  return { mic, log, session };
}
const tick = () => wait(0);
const kinds = (ends: RecordingResult[]) =>
  ends.map((e) => (e.kind === "error" ? `error:${e.message}` : e.kind));

{
  const { mic, log } = record();
  check("before permission: not started", log.started, 0);
  mic.grant();
  await tick();
  check(
    "permission granted: recording",
    [log.started, mic.recorder.state, mic.stream.live],
    [1, "recording", true],
  );
}
{
  const { mic, log, session } = record();
  mic.grant();
  await tick();
  mic.level = 0.2;
  await wait(20);
  mic.level = 0;
  session.finish();
  await wait(10);
  const end = log.ends[0];
  check("speech: one audio result", kinds(log.ends), ["audio"]);
  check(
    "speech: the recording's type, microphone released",
    [end?.kind === "audio" ? end.blob.type : "", mic.stream.live, mic.closed],
    ["audio/webm;codecs=opus", false, true],
  );
}
{
  const { mic, log, session } = record();
  mic.grant();
  await tick();
  mic.level = 0.01;
  await wait(20);
  session.finish();
  await wait(10);
  check("silence: no upload", kinds(log.ends), ["silent"]);
  check("silence: microphone released", mic.stream.live, false);
}
{
  const { mic, log, session } = record();
  mic.grant();
  await tick();
  mic.reliable = false;
  await wait(20);
  session.finish();
  await wait(10);
  check("meter not running (e.g. suspended audio): no silence verdict", kinds(log.ends), ["audio"]);
}
{
  const { mic, log } = record(40);
  mic.grant();
  await tick();
  mic.level = 0.3;
  await wait(15);
  check(
    "before the limit: still recording",
    [log.ends.length, mic.recorder.state],
    [0, "recording"],
  );
  await wait(60);
  check("time limit: stops by itself and transcribes", kinds(log.ends), ["audio"]);
  check("time limit: microphone released", mic.stream.live, false);
}
{
  const { mic, log, session } = record();
  mic.grant();
  await tick();
  mic.level = 0.3;
  await wait(20);
  session.cancel();
  await wait(10);
  check("cancel: nothing reported, nothing uploaded", log.ends, []);
  check(
    "cancel: recorder stopped, microphone released",
    [mic.recorder.state, mic.stream.live, mic.closed],
    ["inactive", false, true],
  );
  session.finish();
  await wait(10);
  check("finish after cancel does nothing", log.ends, []);
}
{
  const { mic, log, session } = record();
  session.cancel();
  mic.grant();
  await tick();
  check(
    "cancel before permission: microphone released on arrival, never starts",
    [mic.stream.live, log.started, log.ends],
    [false, 0, []],
  );
}
for (const [name, message] of [
  ["NotAllowedError", VOICE_TEXT.blocked],
  ["SecurityError", VOICE_TEXT.blocked],
  ["NotFoundError", VOICE_TEXT.noMic],
  ["NotReadableError", VOICE_TEXT.failed],
] as const) {
  const { mic, log } = record();
  mic.deny(name);
  await tick();
  check(`microphone ${name}`, kinds(log.ends), [`error:${message}`]);
}
{
  const { mic, log } = record();
  mic.recorder.start = () => {
    throw new Error("no");
  };
  mic.grant();
  await tick();
  check(
    "recorder that can't start: reported, microphone released",
    [kinds(log.ends), mic.stream.live],
    [[`error:${VOICE_TEXT.failed}`], false],
  );
}
{
  const { mic, log, session } = record();
  mic.grant();
  await tick();
  mic.level = 0.5;
  await wait(10);
  check("level is readable for the waveform", session.level(), 0.5);
  mic.recorder.onerror?.();
  await tick();
  check(
    "recorder error: reported once, microphone released",
    [kinds(log.ends), mic.stream.live],
    [[`error:${VOICE_TEXT.failed}`], false],
  );
}

console.log(`\n${count - failures.length}/${count} passed`);
if (failures.length) process.exit(1);
