import { Mic } from "lucide-react";

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { VOICE_TEXT } from "@/lib/chat-copy";
import { cn } from "@/lib/utils";

/** The microphone inside the input box. The ring and icon pulse only without reduced motion. */
export function VoiceButton({ listening, onClick }: { listening: boolean; onClick: () => void }) {
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={onClick}
            aria-pressed={listening}
            aria-label={listening ? VOICE_TEXT.stop : VOICE_TEXT.start}
            className={cn(
              "relative grid h-10 w-10 shrink-0 cursor-pointer place-items-center rounded-full transition-colors focus-visible:-outline-offset-2",
              listening ? "text-primary" : "text-muted-foreground",
            )}
          >
            {listening && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0.5 rounded-full border-2 border-primary/60 motion-safe:animate-pulse"
              />
            )}
            <Mic
              className={cn("size-5", listening && "motion-safe:animate-pulse")}
              aria-hidden="true"
            />
          </button>
        </TooltipTrigger>
        {/* Above the chat dialog (z-[120]). */}
        <TooltipContent
          side="top"
          align="end"
          collisionPadding={8}
          className="z-[130] max-w-60 leading-snug"
        >
          {VOICE_TEXT.tooltip}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
