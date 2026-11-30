// Checks for POST /api/transcribe with a mocked Groq call: method, origin, audio type, size,
// rate limit, Groq failures, success and the 500-character cap. Run: npm run test:transcribe
// In-process: no server, no Groq calls, in-memory rate limiter. Exits with code 1 on failure.

const ORIGIN = "http://localhost:5173";
const FAKE_KEY = "test-key-not-real";
process.env.CHAT_ALLOWED_ORIGINS = ORIGIN;
process.env.GROQ_API_KEY = FAKE_KEY;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.VERCEL_URL;

const { handleTranscribe, GROQ_TRANSCRIBE_URL, SPELLING_HINTS } =
  await import("../src/server/voice/transcribe.server.ts");
const { VOICE_TEXT } = await import("../src/lib/chat-copy.ts");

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

type GroqCall = { url: string; init: RequestInit };
let groqCalls: GroqCall[] = [];
let groqReply: () => Promise<Response> = async () =>
  Response.json({ text: "  What projects has   Sreehari built? " });
const fakeFetch = (async (url: string, init: RequestInit) => {
  groqCalls.push({ url, init });
  return groqReply();
}) as typeof fetch;

let ipCounter = 0;
const newIp = () => `203.0.113.${++ipCounter}`;

function post(
  body: BodyInit | null,
  {
    type = "audio/webm;codecs=opus",
    origin = ORIGIN,
    ip = newIp(),
    extra = {},
  }: {
    type?: string | null;
    origin?: string | null;
    ip?: string;
    extra?: Record<string, string>;
  } = {},
) {
  const headers: Record<string, string> = { "x-forwarded-for": ip, ...extra };
  if (type !== null) headers["content-type"] = type;
  if (origin !== null) headers.origin = origin;
  return new Request("http://localhost:5173/api/transcribe", { method: "POST", headers, body });
}
const audio = (bytes = 2048) => new Uint8Array(bytes).fill(7);
const run = (request: Request) => handleTranscribe(request, { fetch: fakeFetch });
const json = async (res: Response) =>
  (await res.json().catch(() => null)) as Record<string, unknown> | null;

// Console output from the handler, to check what is logged.
const logged: string[] = [];
const realLog = console.log;
const realError = console.error;
const capture = () => {
  console.log = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
};
const release = () => {
  console.log = realLog;
  console.error = realError;
};

// ------------------------------------------------------------------------- method + origin --

{
  const res = await run(new Request("http://localhost:5173/api/transcribe", { method: "GET" }));
  check("GET: 405, allow POST", [res.status, res.headers.get("allow")], [405, "POST"]);
}
{
  groqCalls = [];
  const res = await run(post(audio(), { origin: "https://evil.example" }));
  check("wrong origin: 403, no Groq call", [res.status, groqCalls.length], [403, 0]);
}
{
  const res = await run(post(audio(), { origin: null }));
  check("no origin: 403", res.status, 403);
}

// --------------------------------------------------------------------------------- type --

for (const type of [
  "text/plain",
  "audio/wav",
  "audio/webm;codecs=vp8",
  "video/webm",
  "application/json",
]) {
  groqCalls = [];
  const res = await run(post(audio(), { type }));
  check(`type ${type}: 400, no Groq call`, [res.status, groqCalls.length], [400, 0]);
}
{
  const res = await run(post(audio(), { type: null }));
  check("no type: 400", res.status, 400);
}
for (const [type, file] of [
  ["audio/webm;codecs=opus", "audio.webm"],
  ["audio/ogg; codecs=opus", "audio.ogg"],
  ["audio/mp4", "audio.mp4"],
  ["audio/mp4;codecs=mp4a.40.2", "audio.mp4"],
] as const) {
  groqCalls = [];
  const res = await run(post(audio(), { type }));
  const form = groqCalls[0]?.init.body as FormData | undefined;
  const sent = form?.get("file") as File | null | undefined;
  check(`type ${type}: accepted, sent as ${file}`, [res.status, sent?.name], [200, file]);
}

// --------------------------------------------------------------------------------- size --

{
  groqCalls = [];
  const res = await run(post(audio(1024 * 1024 + 1)));
  check("over 1 MB: 413, no Groq call", [res.status, groqCalls.length], [413, 0]);
}
{
  const res = await run(post(audio(1024 * 1024)));
  check("exactly 1 MB: accepted", res.status, 200);
}
{
  groqCalls = [];
  const res = await run(post(audio(10), { extra: { "content-length": String(5 * 1024 * 1024) } }));
  check("declared over 1 MB: 413 before reading", [res.status, groqCalls.length], [413, 0]);
}
{
  const res = await run(post(new Uint8Array(0)));
  check("empty audio: 400", res.status, 400);
}

// --------------------------------------------------------------------------- rate limit --

{
  const ip = newIp();
  const statuses: number[] = [];
  for (let i = 0; i < 10; i++) statuses.push((await run(post(audio(), { ip }))).status);
  check(
    "10 in a minute from one visitor: all accepted",
    statuses.every((s) => s === 200),
    true,
  );
  groqCalls = [];
  const res = await run(post(audio(), { ip }));
  const body = await json(res);
  check(
    "11th in a minute: 429 with a friendly message and retry-after, no Groq call",
    [res.status, body?.error, Number(res.headers.get("retry-after")) > 0, groqCalls.length],
    [429, VOICE_TEXT.busy, true, 0],
  );
  const other = await run(post(audio()));
  check("another visitor is not affected", other.status, 200);
}

// ------------------------------------------------------------------------------- Groq --

for (const [name, reply] of [
  ["Groq 500", async () => new Response("boom", { status: 500 })],
  ["Groq 429", async () => new Response("slow down", { status: 429 })],
  ["Groq timeout", async () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
  ["Groq network error", async () => Promise.reject(new TypeError("fetch failed"))],
  ["Groq answer without text", async () => Response.json({ nope: 1 })],
] as [string, () => Promise<Response>][]) {
  groqReply = reply;
  capture();
  const res = await run(post(audio()));
  release();
  const body = await json(res);
  check(`${name}: 503 busy`, [res.status, body?.error], [503, VOICE_TEXT.busy]);
}
groqReply = async () => Response.json({ text: "  What projects has   Sreehari built? " });

{
  groqCalls = [];
  logged.length = 0;
  capture();
  const res = await run(post(audio(), { extra: { "x-audio-ms": "3200", "x-typed-length": "4" } }));
  release();
  const body = await json(res);
  check(
    "success: 200 with the trimmed text",
    [res.status, body],
    [200, { text: "What projects has Sreehari built?" }],
  );
  check("success: not cached", res.headers.get("cache-control"), "no-store");
  const call = groqCalls[0]!;
  const form = call.init.body as FormData;
  const headers = new Headers(call.init.headers);
  check(
    "Groq: one POST to the transcription endpoint",
    [groqCalls.length, call.url, call.init.method],
    [1, GROQ_TRANSCRIBE_URL, "POST"],
  );
  check(
    "Groq: server key as bearer token",
    headers.get("authorization") === `Bearer ${FAKE_KEY}`,
    true,
  );
  check("Groq: has a timeout signal", call.init.signal instanceof AbortSignal, true);
  check(
    "Groq: model, language, format, temperature, hints",
    ["model", "language", "response_format", "temperature", "prompt"].map((k) => form.get(k)),
    ["whisper-large-v3-turbo", "en", "json", "0", SPELLING_HINTS],
  );
  check(
    "Groq: the hints",
    SPELLING_HINTS,
    "Sreehari Suresh, YOLO, TensorRT, ONNX, LiDAR, ISMO Bio-Photonics, Campervan Factory, Deckup Nutrition, Dubai, RAG, OpenCV, PyTorch",
  );
  const file = form.get("file") as File;
  check("Groq: the audio as uploaded", [file.size, file.type], [2048, "audio/webm;codecs=opus"]);
  const all = logged.join("\n");
  check("log: one line with status, duration and timing", logged.length, 1);
  const line = JSON.parse(logged[0] ?? "{}") as Record<string, unknown>;
  check("log: duration and status", [line.status, line.audioMs], [200, 3200]);
  check("log: no transcript", /projects|Sreehari built/i.test(all), false);
  check("log: no key", all.includes(FAKE_KEY), false);
}

// ---------------------------------------------------------------------------- the cap --

{
  const res = await run(post(audio(), { extra: { "x-typed-length": "480" } }));
  const text = String((await json(res))?.text);
  check(
    "cap: typed 480 + space + text fits in 500",
    [text.length, 480 + 1 + text.length <= 500],
    [19, true],
  );
}
{
  const res = await run(post(audio(), { extra: { "x-typed-length": "500" } }));
  check("cap: box already full gets no text", (await json(res))?.text, "");
}
{
  groqReply = async () => Response.json({ text: "word ".repeat(200) });
  const res = await run(post(audio()));
  const text = String((await json(res))?.text);
  // Cut at 500, then trimmed: here the 500th character is a space.
  check(
    "cap: nothing typed, long transcript capped at 500",
    [text.length, text.endsWith("word")],
    [499, true],
  );
  groqReply = async () => Response.json({ text: "ok" });
}
{
  const res = await run(post(audio(), { extra: { "x-typed-length": "banana" } }));
  check("cap: a bad typed length is treated as 0", (await json(res))?.text, "ok");
}

// -------------------------------------------------------------------------- no key set --

{
  delete process.env.GROQ_API_KEY;
  groqCalls = [];
  capture();
  const res = await run(post(audio()));
  release();
  check("no GROQ_API_KEY: 503, no Groq call", [res.status, groqCalls.length], [503, 0]);
  process.env.GROQ_API_KEY = FAKE_KEY;
}

console.log(`\n${count - failures.length}/${count} passed`);
if (failures.length) process.exit(1);
