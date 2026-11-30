import { createFileRoute } from "@tanstack/react-router";

// POST /api/transcribe — voice input (Groq Whisper). Logic and checks:
// src/server/voice/transcribe.server.ts. Imported lazily so the homepage SSR never loads it.

export const Route = createFileRoute("/api/transcribe")({
  server: {
    handlers: {
      ANY: async ({ request }) => {
        const { handleTranscribe } = await import("@/server/voice/transcribe.server");
        return handleTranscribe(request);
      },
    },
  },
});
