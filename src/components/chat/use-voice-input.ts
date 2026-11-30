import { useCallback, useEffect, useRef, useState } from "react";
import { CHAT_UI, VOICE_TEXT } from "@/lib/chat-copy";
import { startVoiceSession, type RecognitionCtor } from "./voice-session";
import { speechLang } from "./voice-transcript";

// React side of voice input. Audio goes to the browser's speech service, never to our server.

function recognitionCtor(): RecognitionCtor | undefined {
  const speech = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return speech.SpeechRecognition ?? speech.webkitSpeechRecognition;
}

/** `onText` receives the new input box content while the visitor speaks; it must be stable. */
export function useVoiceInput(onText: (text: string) => void) {
  /** Detected after hydration; false where the Speech API doesn't exist (e.g. Firefox). */
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  /** The short line under the input box: the permission hint or an error. */
  const [notice, setNotice] = useState("");
  /** For screen readers: "Listening" / "Stopped". */
  const [announcement, setAnnouncement] = useState("");
  const cancelRef = useRef<(() => void) | null>(null);
  const hinted = useRef(false);

  useEffect(() => setSupported(!!recognitionCtor()), []);
  useEffect(() => () => cancelRef.current?.(), []);

  /** Stops listening, keeping what is in the box, and clears the line under it. */
  const stop = useCallback(() => {
    setNotice("");
    if (!cancelRef.current) return;
    cancelRef.current();
    cancelRef.current = null;
    setListening(false);
    setAnnouncement(VOICE_TEXT.stopped);
  }, []);

  /** For closing the chat: also forgets the last announcement. */
  const reset = useCallback(() => {
    stop();
    setAnnouncement("");
  }, [stop]);

  /** The mic button. `typed` is the current content of the input box. */
  const toggle = useCallback(
    (typed: string) => {
      if (cancelRef.current) return stop();
      const Ctor = recognitionCtor();
      if (!Ctor) return;
      setNotice(hinted.current ? "" : VOICE_TEXT.allow);
      hinted.current = true;
      setListening(true);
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
          setListening(false);
          setNotice(message ?? "");
          setAnnouncement(VOICE_TEXT.stopped);
        },
      });
      // The session can end before start returns (box already full, or start() threw).
      if (!ended) cancelRef.current = cancel;
    },
    [onText, stop],
  );

  return { supported, listening, notice, announcement, toggle, stop, reset };
}
