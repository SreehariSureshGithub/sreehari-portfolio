// Unit checks for voice input: transcript merging and the 500-character cap, language choice, and
// the listening session (restart, silence, errors) against a fake speech recognizer.
// Run: npm run test:voice
// In-process: no browser, no server, no LLM calls. Exits with code 1 if any check fails.

import { mergeTranscript, speechLang } from "../src/components/chat/voice-transcript.ts";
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
check("network", voiceErrorMessage("network"), VOICE_TEXT.network);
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

console.log(`\n${count - failures.length}/${count} passed`);
if (failures.length) process.exit(1);
