// POST /api/transcribe — voice input. The chat window records a question (WebM/Ogg Opus or
// MP4/AAC, at most 60 s and 1 MB) and uploads it once; this sends it to Groq Whisper and returns
// { text } for the visitor to review in the input box. Nothing is sent automatically.
// Checks, cheapest first: method → origin → rate limits (own windows) → audio type → size.
// The audio and the transcript are never stored or logged: the log line has status, audio
// duration and timings only.

import { VOICE_TEXT } from "../../lib/chat-copy.ts";
import { MAX_AUDIO_BYTES, audioExtension, isAcceptedAudioType } from "../../lib/voice-audio.ts";
import { admitTranscription, type LimitScope } from "../chat/ratelimit.server.ts";
import {
  INSTANCE_ID,
  cleanText,
  clientIp,
  ipKey,
  isAllowedOrigin,
} from "../chat/request.server.ts";
import { LIMITS } from "../chat/settings.server.ts";

export const GROQ_TRANSCRIBE_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const MODEL = "whisper-large-v3-turbo";
/** Spelling hints for names and terms Whisper would otherwise guess. */
export const SPELLING_HINTS =
  "Sreehari Suresh, YOLO, TensorRT, ONNX, LiDAR, ISMO Bio-Photonics, Campervan Factory, Deckup Nutrition, Dubai, RAG, OpenCV, PyTorch";
const MAX_TEXT = 500;

type Deps = { fetch: typeof fetch };

class TooLarge extends Error {}

async function readAudio(request: Request): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_AUDIO_BYTES) throw new TooLarge();
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_AUDIO_BYTES) {
      await reader.cancel().catch(() => {});
      throw new TooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** An integer header in [0, max], or 0. */
function intHeader(request: Request, name: string, max: number): number {
  const n = Number.parseInt(request.headers.get(name) ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
}

/** Room left in the 500-character box after the typed text and the joining space. */
export function transcriptRoom(typedLength: number): number {
  return Math.max(0, MAX_TEXT - typedLength - (typedLength > 0 ? 1 : 0));
}

type Outcome = "ok" | "invalid" | "forbidden" | "rate_limited" | "too_large" | "busy" | "error";

export async function handleTranscribe(
  request: Request,
  deps: Deps = { fetch: globalThis.fetch },
): Promise<Response> {
  const started = performance.now();
  const requestId = crypto.randomUUID().slice(0, 8);
  const audioMs = intHeader(request, "x-audio-ms", 120_000);
  const timings: { admit?: number; groq?: number } = {};
  const extra: {
    limit?: LimitScope;
    groqStatus?: number;
    groqError?: string;
    billedSeconds?: number;
    error?: string;
  } = {};

  const reply = (
    outcome: Outcome,
    status: number,
    body: Record<string, unknown>,
    headers: HeadersInit = {},
  ) => {
    console.log(
      JSON.stringify({
        evt: "transcribe",
        requestId,
        instance: INSTANCE_ID,
        outcome,
        status,
        audioMs,
        latencyMs: Math.round(performance.now() - started),
        ms: timings,
        ...extra,
      }),
    );
    return Response.json(body, {
      status,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-request-id": requestId,
        ...headers,
      },
    });
  };

  try {
    if (request.method !== "POST") {
      return reply("invalid", 405, { error: "Method not allowed." }, { allow: "POST" });
    }
    if (!isAllowedOrigin(request)) return reply("forbidden", 403, { error: "Forbidden." });

    const admitStarted = performance.now();
    const admitted = await admitTranscription(ipKey(clientIp(request)));
    timings.admit = Math.round(performance.now() - admitStarted);
    if (!admitted.ok) {
      extra.limit = admitted.scope;
      const retryAfter = Math.max(1, Math.ceil((admitted.resetAt - Date.now()) / 1000));
      return reply(
        "rate_limited",
        429,
        { error: VOICE_TEXT.busy },
        { "retry-after": String(retryAfter) },
      );
    }

    const type = request.headers.get("content-type") ?? "";
    if (!isAcceptedAudioType(type)) return reply("invalid", 400, { error: VOICE_TEXT.failed });

    let audio: Uint8Array;
    try {
      audio = await readAudio(request);
    } catch (error) {
      if (error instanceof TooLarge) return reply("too_large", 413, { error: VOICE_TEXT.failed });
      throw error;
    }
    if (!audio.byteLength) return reply("invalid", 400, { error: VOICE_TEXT.failed });

    const key = process.env["GROQ_API_KEY"]?.trim();
    if (!key) {
      console.error("[voice] missing required environment variable: GROQ_API_KEY");
      return reply("error", 503, { error: VOICE_TEXT.busy });
    }

    const form = new FormData();
    form.append(
      "file",
      new File([audio as Uint8Array<ArrayBuffer>], `audio.${audioExtension(type)}`, {
        type: type.replace(/\s+/g, ""),
      }),
    );
    form.append("model", MODEL);
    form.append("language", "en");
    form.append("response_format", "json");
    form.append("temperature", "0");
    form.append("prompt", SPELLING_HINTS);

    const groqStarted = performance.now();
    let text: unknown;
    try {
      const res = await deps.fetch(GROQ_TRANSCRIBE_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: form,
        signal: AbortSignal.timeout(LIMITS.voiceTimeoutMs),
      });
      extra.groqStatus = res.status;
      if (res.ok) {
        const body = (await res.json()) as { text?: unknown; usage?: { seconds?: unknown } };
        if (typeof body.usage?.seconds === "number") extra.billedSeconds = body.usage.seconds;
        text = body.text;
      }
    } catch (error) {
      extra.groqError = (error as Error)?.name;
    }
    timings.groq = Math.round(performance.now() - groqStarted);
    if (typeof text !== "string") return reply("busy", 503, { error: VOICE_TEXT.busy });

    const room = transcriptRoom(intHeader(request, "x-typed-length", MAX_TEXT));
    return reply("ok", 200, { text: cleanText(text).slice(0, room).trim() });
  } catch (error) {
    extra.error = (error as Error)?.name;
    return reply("error", 500, { error: VOICE_TEXT.failed });
  }
}
