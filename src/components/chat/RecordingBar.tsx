import { useEffect, useRef, useState } from "react";
import { Check, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { VOICE_TEXT } from "@/lib/chat-copy";

// Shown inside the input box while recording: cancel · live waveform + timer · finish.
// The waveform is a canvas redrawn on animation frames: thin rounded bars in the accent colour
// that scroll from right to left. With reduced motion it is a static level meter instead.

const BAR = 2;
const GAP = 3;
/** A new bar every this many milliseconds. */
const STEP_MS = 70;
/** RMS → bar height: speech is ~0.05–0.25 RMS. */
const GAIN = 5;

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    try {
      const query = window.matchMedia("(prefers-reduced-motion: reduce)");
      setReduced(query.matches);
      const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    } catch {
      return undefined;
    }
  }, []);
  return reduced;
}

const formatTime = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function Waveform({ level, reduced }: { level: () => number; reduced: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const color = getComputedStyle(canvas).color;
    const bars: number[] = [];
    let last = 0;
    let frame = 0;

    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = color;
      ctx.lineCap = "round";
      const value = Math.min(1, level() * GAIN);
      const mid = h / 2;

      if (reduced) {
        // Static level meter: a track and a fill, nothing scrolls.
        ctx.lineWidth = 4;
        ctx.globalAlpha = 0.25;
        ctx.beginPath();
        ctx.moveTo(2, mid);
        ctx.lineTo(w - 2, mid);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.moveTo(2, mid);
        ctx.lineTo(2 + Math.max(0, w - 4) * value, mid);
        ctx.stroke();
        return;
      }

      if (now - last >= STEP_MS) {
        last = now;
        bars.push(value);
        const max = Math.ceil(w / (BAR + GAP)) + 1;
        if (bars.length > max) bars.splice(0, bars.length - max);
      }
      ctx.lineWidth = BAR;
      const slots = Math.floor(w / (BAR + GAP));
      for (let i = 0; i < slots; i++) {
        // Slot 0 is the rightmost (newest) bar.
        const x = w - BAR / 2 - i * (BAR + GAP);
        const v = bars[bars.length - 1 - i];
        const half = v === undefined ? 0 : Math.max(0, (v * (h - BAR)) / 2);
        ctx.globalAlpha = v === undefined ? 0.3 : 1;
        ctx.beginPath();
        ctx.moveTo(x, mid - half);
        ctx.lineTo(x, mid + half);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [level, reduced]);

  return <canvas ref={canvasRef} aria-hidden="true" className="h-7 min-w-0 flex-1 text-primary" />;
}

export function RecordingBar({
  level,
  startedAt,
  onCancel,
  onFinish,
}: {
  level: () => number;
  startedAt: () => number;
  onCancel: () => void;
  onFinish: () => void;
}) {
  const reduced = usePrefersReducedMotion();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const finishRef = useRef<HTMLButtonElement>(null);
  const [seconds, setSeconds] = useState(0);

  // The mic button is gone: keyboard focus moves to Finish (Enter finishes, Escape cancels).
  useEffect(() => finishRef.current?.focus(), []);

  useEffect(() => {
    const update = () => setSeconds(Math.max(0, Math.floor((Date.now() - startedAt()) / 1000)));
    update();
    const timer = setInterval(update, 250);
    return () => clearInterval(timer);
  }, [startedAt]);

  return (
    <div
      role="group"
      aria-label={VOICE_TEXT.recording}
      className="flex min-w-0 flex-1 items-center gap-1"
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target !== cancelRef.current) {
          e.preventDefault();
          onFinish();
        }
      }}
    >
      <button
        ref={cancelRef}
        type="button"
        onClick={onCancel}
        aria-label={VOICE_TEXT.cancelRecording}
        className="grid h-10 w-10 shrink-0 cursor-pointer place-items-center rounded-full text-muted-foreground transition-colors hover:text-primary focus-visible:-outline-offset-2"
      >
        <X className="size-5" aria-hidden="true" />
      </button>
      <Waveform level={level} reduced={reduced} />
      <span aria-hidden="true" className="shrink-0 px-1 text-sm tabular-nums text-muted-foreground">
        {formatTime(seconds)}
      </span>
      <Button
        ref={finishRef}
        type="button"
        size="icon"
        onClick={onFinish}
        aria-label={VOICE_TEXT.finishRecording}
        className="h-10 w-10 shrink-0 rounded-full shadow-[var(--shadow-glow)]"
      >
        <Check className="!size-5" aria-hidden="true" />
      </Button>
    </div>
  );
}
