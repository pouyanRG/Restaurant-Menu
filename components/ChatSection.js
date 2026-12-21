"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronRight, PlusIcon, SendIcon, MicIcon, StopIcon } from "./Icons";
import { products } from "@/data/products";
import useKeyboardInset from "@/lib/useKeyboardInset";
import useVoiceRecorder from "@/lib/useVoiceRecorder";
import { blobToWav16k } from "@/lib/audio";

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
const QUICK = ["What's the most popular dish?", "What do you recommend?","What's the best pizza?","What are the vegan options?","What's your best dessert?","What can I get under $10?"];
const STT_ERRORS = {
  400: "The audio file was invalid. Please record again.",
  403: "Security verification failed or access was denied.",
  413: "The recording is too long. Please record a shorter clip.",
  429: "Too many requests. Please try again shortly.",
  503: "Speech transcription is temporarily unavailable.",
  504: "Transcription took too long. Please try again."
};

const CHAT_ERRORS = {
  400: "The request was invalid. Please try again.",
  403: "Access or security verification was denied.",
  413: "The image is too large. Please choose a smaller image.",
  429: "Too many messages. Please try again shortly.",
  503: "Chat is temporarily unavailable. Please try again shortly.",
  504: "The response took too long. Please try again.",
  410: "The image has expired. Please upload it again."
};
const STREAM_NOTES = {
  BLOCKED: "I couldn’t answer that because of a safety filter. Please rephrase your question.",
  SAFETY: "I couldn’t answer that because of a safety filter. Please rephrase your question.",
  MAX_TOKENS: "The response reached its length limit. Please shorten your question.",
  IDLE_TIMEOUT: "The response stalled before it finished. Please try again.",
  TRUNCATED: "The response was incomplete. Please try again.",
  UPSTREAM: "The connection to chat was interrupted. Please try again."
};
const STREAM_NOTE_FALLBACK = "The full response was not received. Please try again.";

function describeStreamEnd(failure, finished) {
  if (failure) return STREAM_NOTES[failure] || STREAM_NOTE_FALLBACK;
  if (!finished) return STREAM_NOTES.TRUNCATED;
  return "";
}

const UPLOAD_ERRORS = {
  400: "The image format is not supported.",
  403: "Image upload access was denied.",
  413: "The image is too large.",
  429: "Too many uploads. Please try again shortly.",
  503: "Image upload is temporarily unavailable."
};
const MAX_LEN = 500;
const STREAM_IDLE_MS = 45000;
const MIN_TEXTAREA_HEIGHT = 36;
const MAX_TEXTAREA_HEIGHT = 136;
const COMPACT_COMPOSER_HEIGHT = 54;
const COMPOSER_CONTROLS_HEIGHT = 62;

// Detect touch devices, matching the (pointer: coarse) media query in globals.css.
function isMobileDevice() {
  return typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
}

function canvasToBlob(canvas, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

async function uploadImage(blob) {
  const form = new FormData();
  form.append("image", blob, "food.jpg");
  const response = await fetch("/api/upload", { method: "POST", body: form });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id) {
    const error = new Error("upload failed");
    error.status = response.status;
    throw error;
  }
  return data.id;
}

function VoiceWaveform({ analyserRef }) {
  const barsRef = useRef([]);
  const containerRef = useRef(null);

  useEffect(() => {
    const analyser = analyserRef.current;
    if (!analyser) return undefined;

    const values = new Uint8Array(analyser.frequencyBinCount);
    const smoothed = Array(28).fill(3);
    let frameId;
    let previousFrame = 0;

    const draw = (time) => {
      if (!containerRef.current?.isConnected) return;
      analyser.getByteFrequencyData(values);
      if (time - previousFrame >= 1000 / 30) {
        const minBin = 1;
        const maxBin = Math.min(values.length, 180);
        const binScale = (maxBin / minBin) ** (1 / smoothed.length);
        for (let index = 0; index < smoothed.length; index++) {
          const from = Math.floor(minBin * binScale ** index);
          const to = Math.min(maxBin, Math.max(from + 1, Math.floor(minBin * binScale ** (index + 1))));
          let energy = 0;
          for (let bin = from; bin < to; bin++) energy += (values[bin] / 255) ** 2;
          const rms = Math.sqrt(energy / (to - from));
          const target = Math.min(38, Math.max(3, 3 + rms * 145));
          const factor = target > smoothed[index] ? 0.32 : 0.14;
          smoothed[index] += (target - smoothed[index]) * factor;
          const bar = barsRef.current[index];
          if (bar) bar.style.height = `${smoothed[index].toFixed(1)}px`;
        }
        previousFrame = time;
      }
      frameId = requestAnimationFrame(draw);
    };

    frameId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frameId);
  }, [analyserRef]);

  return (
    <span ref={containerRef} className="chat-voice-wave" role="img" aria-label="Live microphone audio waveform">
      {Array.from({ length: 28 }, (_, index) => <i key={index} ref={(bar) => { barsRef.current[index] = bar; }} />)}
    </span>
  );
}

// Find mentioned menu items in the assistant response so they can be shown as cards.
function findMentioned(text) {
  let rest = text.toLowerCase();
  const found = [];
  [...products]
    .sort((a, b) => b.name.length - a.name.length) // Prefer longer names (for example, Pepperoni Pizza before Pizza).
    .forEach((p) => {
      const name = p.name.toLowerCase();
      const i = rest.indexOf(name);
      if (i === -1) return;
      found.push({ p, i });
      rest = rest.slice(0, i) + " ".repeat(name.length) + rest.slice(i + name.length);
    });
  return found.sort((a, b) => a.i - b.i).slice(0, 3).map((f) => f.p);
}

function MiniCard({ product }) {
  const final = product.price * (1 - product.discount / 100);
  return (
    <Link href={`/food/${product.id}`} className={`mc theme-${product.theme}`}>
      <img className="mc-img" src={product.image} alt="" draggable="false" />
      <span className="mc-tx">
        <b>{product.name}</b>
        <small>{product.time} min · {product.calories} kcal</small>
      </span>
      <span className="mc-price">${final.toFixed(2)}</span>
      <span className="mc-go" aria-hidden="true"><ChevronRight /></span>
    </Link>
  );
}

export default function ChatSection() {
  const [typing, setTyping] = useState(false);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [composerHeight, setComposerHeight] = useState(COMPACT_COMPOSER_HEIGHT);
  useKeyboardInset(typing);

  const [messages, setMessages] = useState([
    { role: "model", text: "Hi" }
  ]);
  const [input, setInput] = useState("");
  const [pendingImage, setPendingImage] = useState(null);
  const [processingImage, setProcessingImage] = useState(false);
  const [imageStatus, setImageStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [streamHasContent, setStreamHasContent] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [voiceNote, setVoiceNote] = useState("");
  const [tokenReady, setTokenReady] = useState(!SITE_KEY);
  const [streamNote, setStreamNote] = useState("");
  const chatting = loading || streaming;
  const busy = chatting || transcribing;
  const endRef = useRef(null);
  const taRef = useRef(null);
  const fileRef = useRef(null);
  const imageRequestRef = useRef(0);
  const requestRef = useRef(null);
  const idleTimerRef = useRef(null);
  const widgetBox = useRef(null);
  const widgetId = useRef(null);
  const tokenRef = useRef("");
  const pendingVoiceBlobRef = useRef(null);
  const transcribeRef = useRef(null);

  function clearIdleTimer() {
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }

  function stopStreaming() {
    const request = requestRef.current;
    if (!request) return;
    request.reason = "user";
    request.controller.abort();
  }

  function resetCaptcha() {
    if (SITE_KEY && window.turnstile && widgetId.current !== null) {
      tokenRef.current = "";
      setTokenReady(false);
      window.turnstile.reset(widgetId.current);
    }
  }

  async function transcribeBlob(blob) {
    if (SITE_KEY && !tokenRef.current) {
      pendingVoiceBlobRef.current = blob;
      setVoiceNote("Your recording is saved while we wait for security verification.");
      return;
    }
    setTranscribing(true);
    setVoiceNote("");
    try {
      const wav = await blobToWav16k(blob);
      const form = new FormData();
      form.append("audio", wav, "voice.wav");
      form.append("token", tokenRef.current);
      const response = await fetch("/api/transcribe", {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(35000)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error("Transcribe error:", response.status, data);
        setVoiceNote(STT_ERRORS[response.status] || "Could not transcribe the audio. Please try again.");
        return;
      }
      const text = (data.text || "").trim();
      if (!text) { setVoiceNote("No speech was detected."); return; }
      setInput((current) => (current ? `${current} ${text}` : text).slice(0, MAX_LEN));
      taRef.current?.focus();
    } catch (error) {
      console.error("Voice processing failed:", error);
      setVoiceNote(error?.name === "TimeoutError" || error?.name === "AbortError"
        ? "Transcription took too long. Please try again."
        : "Could not process the audio. Please try again.");
    } finally {
      setTranscribing(false);
      resetCaptcha();
    }
  }

  transcribeRef.current = transcribeBlob;

  useEffect(() => {
    if (!tokenReady || !tokenRef.current || !pendingVoiceBlobRef.current) return;
    const blob = pendingVoiceBlobRef.current;
    pendingVoiceBlobRef.current = null;
    transcribeRef.current?.(blob);
  }, [tokenReady]);

  const { recording, starting, seconds, analyserRef, start, stop, cancel } = useVoiceRecorder({
    onFinish: transcribeBlob,
    onError: (code) => setVoiceNote(
      code === "denied" ? "Microphone access was denied. Allow access in your browser settings."
        : code === "not-found" ? "No microphone was found on this device."
          : code === "not-readable" ? "The microphone is unavailable or is being used by another app."
            : code === "unsupported" ? "This browser does not support audio recording."
              : code === "empty" ? "No audio was recorded. Please try again."
                : "Could not start audio recording.")
  });
  const imageReady = !pendingImage || pendingImage.status === "ready";
  const imageBusy = processingImage || pendingImage?.status === "uploading";
  const hasMessageContent = Boolean(input.trim() || pendingImage);
  const canSend = Boolean(input.trim() || pendingImage?.status === "ready") && imageReady && !busy && !recording && !starting && !processingImage;
  const statusMessage = processingImage ? "Preparing image…" : voiceNote || imageStatus || streamNote;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: streaming ? "auto" : "smooth" });
  }, [messages, loading, streaming]);

  // Abort any in-flight request if the user leaves the page.
  useEffect(() => () => {
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    requestRef.current?.controller.abort();
    requestRef.current = null;
  }, []);

  // Measure in the expanded layout so wrapping does not change the mode after it expands.
  useLayoutEffect(() => {
    const el = taRef.current;
    if (!el) return;
    const form = el.form;
    const wasExpanded = form.classList.contains("is-expanded");
    form.classList.add("is-expanded");
    const textareaStyle = getComputedStyle(el);
    const singleLineHeight = Number.parseFloat(textareaStyle.lineHeight)
      + Number.parseFloat(textareaStyle.paddingTop)
      + Number.parseFloat(textareaStyle.paddingBottom);
    const previousHeight = el.style.height;
    const previousMinHeight = el.style.minHeight;
    el.style.height = "0px";
    el.style.minHeight = "0px";
    const contentHeight = el.scrollHeight;
    el.style.height = previousHeight;
    el.style.minHeight = previousMinHeight;
    if (!wasExpanded) form.classList.remove("is-expanded");

    const expanded = contentHeight > singleLineHeight + 1;
    const textareaHeight = expanded
      ? Math.min(Math.max(contentHeight, MIN_TEXTAREA_HEIGHT), MAX_TEXTAREA_HEIGHT)
      : MIN_TEXTAREA_HEIGHT;
    const height = expanded
      ? textareaHeight + COMPOSER_CONTROLS_HEIGHT
      : COMPACT_COMPOSER_HEIGHT;

    el.style.overflowY = contentHeight > MAX_TEXTAREA_HEIGHT ? "auto" : "hidden";
    setComposerExpanded(expanded);
    setComposerHeight(height);
  }, [input]);

  useEffect(() => {
    if (!SITE_KEY) return undefined;

    const renderWidget = () => {
      if (!window.turnstile || !widgetBox.current || widgetId.current !== null) return;
      widgetId.current = window.turnstile.render(widgetBox.current, {
        sitekey: SITE_KEY,
        callback: (token) => { tokenRef.current = token; setTokenReady(true); },
        "expired-callback": () => { tokenRef.current = ""; setTokenReady(false); },
        "error-callback": () => { tokenRef.current = ""; setTokenReady(false); }
      });
    };

    let script = document.querySelector("script[data-turnstile]");
    const createdScript = !script;
    if (!script) {
      script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
      script.dataset.turnstile = "1";
    }

    script.addEventListener("load", renderWidget, { once: true });
    if (createdScript) document.head.appendChild(script);
    renderWidget();

    return () => {
      script.removeEventListener("load", renderWidget);
      if (window.turnstile && widgetId.current !== null) {
        window.turnstile.remove(widgetId.current);
        widgetId.current = null;
      }
    };
  }, []);

  async function handleImageSelect(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const requestId = ++imageRequestRef.current;
    const stale = () => requestId !== imageRequestRef.current;
    setPendingImage(null);
    setVoiceNote("");
    setStreamNote("");

    if (!file.type.startsWith("image/") || file.type === "image/svg+xml") {
      setProcessingImage(false);
      setImageStatus("Please choose a food image.");
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      setProcessingImage(false);
      setImageStatus("The image must be smaller than 12 MB.");
      return;
    }

    setProcessingImage(true);
    setImageStatus("");
    try {
      const imageUrl = URL.createObjectURL(file);
      const image = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = imageUrl;
      }).finally(() => URL.revokeObjectURL(imageUrl));
      if (stale()) return;
      if (!image.naturalWidth || !image.naturalHeight) throw new Error("empty image");

      // Compress the image to under 600 KB (server and Upstash limit).
      const attempts = [[1024, 0.78], [896, 0.65], [768, 0.55]];
      let blob = null;
      let canvas = null;
      for (const [maxSide, quality] of attempts) {
        const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
        canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext("2d");
        if (!context) throw new Error("no canvas");
        context.fillStyle = "#fff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        blob = await canvasToBlob(canvas, quality);
        if (blob && blob.size <= 600 * 1024) break;
      }
      if (!blob || blob.size > 600 * 1024) {
        setProcessingImage(false);
        setImageStatus("The image is too large. Please choose a smaller image.");
        return;
      }

      const dataUrl = canvas.toDataURL("image/jpeg", 0.78);
      if (stale()) return;
      setPendingImage({ dataUrl, name: file.name, blob, id: null, status: "uploading" });
      setProcessingImage(false);

      try {
        const id = await uploadImage(blob);
        if (stale()) return;
        setPendingImage((current) => current?.blob === blob ? { ...current, id, status: "ready" } : current);
      } catch (error) {
        console.error("Image upload failed:", error);
        if (stale()) return;
        setPendingImage((current) => current?.blob === blob ? { ...current, status: "failed" } : current);
        setImageStatus(UPLOAD_ERRORS[error?.status] || "Image upload failed. Please try again.");
      }
    } catch (error) {
      console.error("Image processing failed:", error);
      if (stale()) return;
      setProcessingImage(false);
      setImageStatus("This image could not be opened. Please choose another image.");
    }
  }

  async function retryImageUpload() {
    const image = pendingImage;
    if (!image?.blob || busy || recording || starting) return;
    const requestId = ++imageRequestRef.current;
    const stale = () => requestId !== imageRequestRef.current;
    setPendingImage({ ...image, status: "uploading" });
    setImageStatus("");
    try {
      const id = await uploadImage(image.blob);
      if (stale()) return;
      setPendingImage((current) => current?.blob === image.blob ? { ...current, id, status: "ready" } : current);
    } catch (error) {
      console.error("Image retry failed:", error);
      if (stale()) return;
      setPendingImage((current) => current?.blob === image.blob ? { ...current, status: "failed" } : current);
      setImageStatus(UPLOAD_ERRORS[error?.status] || "Image upload failed. Please try again.");
    }
  }

  async function send(text, image = null) {
    const content = text.trim() || (image ? "Which menu item does this food look like?" : "");
    if ((!content && !image) || busy || recording || processingImage) return;
    if (image && image.status !== "ready") return;
    if (requestRef.current) return;

    if (SITE_KEY && !tokenRef.current) {
      setMessages((current) => [
        ...current,
        { role: "model", text: "Please wait a few seconds for security verification to finish." }
      ]);
      return;
    }

    const next = [...messages, { role: "user", text: content, ...(image ? { image: image.dataUrl } : {}) }];
    setMessages(next);
    setInput("");
    setPendingImage(null);
    setProcessingImage(false);
    setImageStatus("");
    setVoiceNote("");
    setStreamNote("");
    setStreamHasContent(false);
    setLoading(true);

    const setReply = (reply) => setMessages([...next, { role: "model", text: reply }]);

    const controller = new AbortController();
    const request = { controller, reason: "" };
    requestRef.current = request;
    let full = "";

    // Abort the request if the server stops sending data for too long.
    const armIdle = () => {
      clearIdleTimer();
      idleTimerRef.current = setTimeout(() => {
        if (requestRef.current !== request || request.reason) return;
        request.reason = "idle";
        controller.abort();
      }, STREAM_IDLE_MS);
    };
    armIdle();

    try {
      const requestMessages = next.map((message, index) => {
        const textMessage = { ...message };
        delete textMessage.image;
        if (image && index === next.length - 1) {
          return { ...textMessage, imageId: image.id };
        }
        return textMessage;
      });

      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: requestMessages, token: tokenRef.current }),
        signal: controller.signal
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        console.error("Chat error:", response.status, data);
        setReply(CHAT_ERRORS[response.status] || "Could not get a response.");
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finished = false;
      let failure = "";

      // Frames: delta | done(reason) | error(code)
      const applyFrame = (frame) => {
        if (!frame || typeof frame !== "object") return;
        if (frame.t === "delta" && typeof frame.v === "string" && frame.v.length > 0) {
          full += frame.v;
          if (full.trim()) {
            setLoading(false);
            setStreaming(true);
            setStreamHasContent(true);
            setReply(full);
          }
          return;
        }
        if (frame.t === "done") {
          finished = true;
          if (typeof frame.reason === "string" && frame.reason !== "STOP") failure = frame.reason;
          return;
        }
        if (frame.t === "error") failure = frame.code || "UPSTREAM";
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armIdle();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            applyFrame(JSON.parse(line));
          } catch {
            // Ignore a malformed frame instead of dropping the whole answer.
          }
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        try {
          applyFrame(JSON.parse(buffer));
        } catch {
          // Ignore a trailing partial frame.
        }
      }

      setReply(full.trim() || "No response was received.");
      setStreamNote(describeStreamEnd(failure, finished));
    } catch (error) {
      if (request.reason === "user") {
        if (!full.trim()) setReply("Response generation was stopped.");
        setStreamNote("Response generation was stopped.");
      } else if (request.reason === "idle") {
        setStreamNote(STREAM_NOTES.IDLE_TIMEOUT);
      } else {
        console.error("Chat request failed:", error);
        // Keep any partial response, but explain why it stopped.
        setStreamNote(STREAM_NOTES.UPSTREAM);
        if (!full.trim()) setReply("Connection error. Please try again.");
      }
    } finally {
      clearIdleTimer();
      if (requestRef.current === request) requestRef.current = null;
      setLoading(false);
      setStreaming(false);
      setStreamHasContent(false);
      resetCaptcha();
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    // On mobile, pressing Enter should not submit the form;
    // only clicking the Send button should send the message.
    const nativeEvent = event.nativeEvent;
    if (isMobileDevice() && nativeEvent && "submitter" in nativeEvent && !nativeEvent.submitter) return;
    send(input, pendingImage);
  }

  function handleKeyDown(event) {
    if (event.key === "Enter" && !event.shiftKey) {
      // On mobile, Enter inserts a new line without sending;
      // use the Send button to send the message.
      if (isMobileDevice()) return;
      event.preventDefault();
      send(input, pendingImage);
    }
  }

  function removePendingImage() {
    imageRequestRef.current += 1;
    setPendingImage(null);
    setProcessingImage(false);
    setImageStatus("");
  }

  const inputUsesArabicScript = /\p{Script=Arabic}/u.test(input);

  return (
    <section className={`chat${typing ? " is-typing" : ""}`} aria-label="Chat">
      <div className="chat-list" dir="rtl" role="log" aria-live="polite">
        {messages.map((message, index) => {
          const isStreamingMsg = streaming && streamHasContent && index === messages.length - 1;
          const text = message.text;
          const cards = message.role === "model" && index > 0 && !isStreamingMsg ? findMentioned(text) : [];
          const usesPersianFont = /\p{Script=Arabic}/u.test(text);
          return (
            <div key={index} className="chat-row">
              <div dir="auto" className={`bubble ${message.role === "user" ? "me" : "bot"} ${usesPersianFont ? "is-persian" : "is-english"}`}>
                {message.image && <img className="chat-photo" src={message.image} alt="Sent food image" />}
                {text}
              </div>
              {cards.length > 0 && (
                <div className="mc-list">
                  {cards.map((p) => <MiniCard key={p.id} product={p} />)}
                </div>
              )}
            </div>
          );
        })}
        {(loading || (streaming && !streamHasContent)) && (
          <div className="bubble bot thinking" role="status" aria-label="Thinking">
            <span /><span /><span />
          </div>
        )}
        <div ref={endRef} />
      </div>
      <div className={`chat-dock${typing ? " is-typing" : ""}`}>
        {!starting && !recording && !pendingImage && !messages.some((message) => message.role === "user") && (
          <div className="chat-quick" role="group" aria-label="Suggested questions">
            {QUICK.map((question) => (
              <button key={question} type="button" className="chip" dir="auto" onMouseDown={(event) => event.preventDefault()} onClick={() => send(question)} disabled={busy || recording}>
                {question}
              </button>
            ))}
          </div>
        )}

        {SITE_KEY && <div ref={widgetBox} className="chat-captcha" />}

        {statusMessage && (
          <p className={`composer-status${processingImage ? " is-processing" : ""}`}
            role={processingImage ? "status" : "alert"} dir="auto">
            {statusMessage}
          </p>
        )}
        {pendingImage && (
          <div className="chat-image-preview" dir="ltr">
            <img src={pendingImage.dataUrl} alt="Food image preview" />
            <span className="chat-image-label">
              {pendingImage.status === "uploading" ? "Uploading…" : pendingImage.status === "failed" ? "Upload failed" : "Uploaded ✓"}
            </span>
            {pendingImage.status === "uploading" && <i className="chat-spinner" aria-hidden="true" />}
            {pendingImage.status === "failed" && <button type="button" className="image-retry" onClick={retryImageUpload} disabled={busy || recording || starting}>Retry</button>}
            <button type="button" onClick={removePendingImage} aria-label="Remove selected image" disabled={busy || recording || starting}>×</button>
          </div>
        )}
        <form className={`chat-form${composerExpanded && !recording ? " is-expanded" : ""}${recording ? " is-recording" : ""}`} dir="ltr" style={{ height: recording ? COMPACT_COMPOSER_HEIGHT : composerHeight }} onSubmit={handleSubmit}>
          <input ref={fileRef} className="chat-file-input" type="file" accept="image/*" onChange={handleImageSelect} tabIndex={-1} aria-label="Choose food image" />
          <button type="button" className="snd attach" onClick={() => { if (recording) cancel(); else fileRef.current?.click(); }} aria-label={recording ? "Cancel recording" : "Attach an image"} title={recording ? "Cancel recording" : "Attach an image"} disabled={!recording && (starting || busy || imageBusy || Boolean(pendingImage))}>
            <PlusIcon />
          </button>
          {!recording && <textarea ref={taRef} className={inputUsesArabicScript ? "is-persian" : "is-english"} dir="auto" rows={1} value={input}
            onChange={(event) => setInput(event.target.value)} onKeyDown={handleKeyDown}
            onFocus={() => setTyping(true)} onBlur={() => setTyping(false)}
            placeholder={transcribing ? "Transcribing audio…" : "Message the AI…"}
            aria-label="Message" maxLength={MAX_LEN} readOnly={transcribing} enterKeyHint="enter" />}
          {recording && <div className="recording-center" aria-label="Recording in progress">
            <time className="recording-timer" aria-label={`Recording time ${Math.floor(seconds / 60)} minutes ${seconds % 60} seconds`}>
              {String(Math.floor(seconds / 60)).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}
            </time>
            <VoiceWaveform analyserRef={analyserRef} />
          </div>}
          {recording ? (
            <button type="button" className="snd rec-stop" aria-label="Stop recording and transcribe" title="Stop recording and transcribe" onClick={stop}><StopIcon /></button>
          ) : chatting ? (
            <button type="button" className="snd send-action is-ready" aria-label="Stop generating" title="Stop generating" onMouseDown={(event) => event.preventDefault()} onClick={stopStreaming}><StopIcon /></button>
          ) : starting ? (
            <button type="button" className="snd mic" aria-label="Waiting for microphone access" title="Waiting for microphone access" disabled>
              <span className="chat-spinner" aria-hidden="true" />
            </button>
          ) : transcribing ? (
            <button type="button" className="snd send-action is-loading" aria-label="Transcribing audio" title="Transcribing audio" disabled>
              <span className="chat-spinner" aria-hidden="true" />
            </button>
          ) : hasMessageContent ? (
            <button type="submit" className={`snd send-action${canSend ? " is-ready" : ""}`} aria-label="Send" title="Send" onMouseDown={(event) => event.preventDefault()} disabled={!canSend}><SendIcon /></button>
          ) : (
            <button type="button" className="snd mic" aria-label="Record a voice message" title="Record a voice message"
              disabled={starting || busy || imageBusy || Boolean(pendingImage)}
              onMouseDown={(event) => event.preventDefault()} onClick={() => {
              setVoiceNote("");
              setImageStatus("");
              setStreamNote("");
              taRef.current?.blur();
              start();
              }}><MicIcon /></button>
          )}
          <span className="cnt">{input.length}/{MAX_LEN}</span>
        </form>
      </div>
    </section>
  );
}
