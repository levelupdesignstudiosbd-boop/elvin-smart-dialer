"use strict";
// Offscreen document: owns the audio streams and the Deepgram sockets while a call is transcribed.
//   customer = MightyCall tab audio (what the lead says, captured via chrome.tabCapture)
//   agent    = your microphone
// Each side has its own Deepgram socket so the transcript can say who spoke.
// Only a short-lived Deepgram token (issued by Apps Script) is ever used here, never a master key.

const DEEPGRAM_LANGUAGE = "en";            // change here for another language (e.g. "es", or "multi")
const DEEPGRAM_URL = "wss://api.deepgram.com/v1/listen?" + new URLSearchParams({
  model: "nova-3", language: DEEPGRAM_LANGUAGE, smart_format: "true", punctuate: "true",
  interim_results: "true", endpointing: "300"
});
const MIME = "audio/webm;codecs=opus";
const OPEN_TIMEOUT_MS = 8000;
const FLUSH_TIMEOUT_MS = 2500;             // how long Stop waits for Deepgram's last results
const KEEPALIVE_MS = 5000;
const MAX_MS = 90 * 60 * 1000;             // safety stop so the microphone is never left open by accident
const NAMES = { customer: "Customer", agent: "Agent" };

let session = null;
let lastFinalSpeaker = null;
const pending = new Set();

const coded = (code, message) => Object.assign(new Error(message), { code });

function emit(payload) {
  const p = chrome.runtime.sendMessage({ type: "ELVIN_OFFSCREEN_EVENT", payload }).catch(() => {});
  pending.add(p);
  p.finally(() => pending.delete(p));
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.target !== "offscreen" || sender.id !== chrome.runtime.id) return;
  if (msg.type === "START") {
    start(msg).then(respond, e => respond({ ok: false, code: e.code || "START_FAILED", error: e.message || String(e) }));
    return true;
  }
  if (msg.type === "STOP") {
    stop(msg.reason).then(() => respond({ ok: true }), e => respond({ ok: false, error: e.message }));
    return true;
  }
});

async function start({ streamId, token }) {
  if (session) throw coded("TRANSCRIPTION_ALREADY_RUNNING", "A transcript is already running.");
  if (!streamId || !token) throw coded("START_FAILED", "Missing stream id or token.");
  const s = session = { tabStream: null, micStream: null, audioCtx: null, channels: [], timer: null, closing: false, failed: false, stopPromise: null };
  try {
    // 1) MightyCall tab audio. The stream id came from chrome.tabCapture for that one tab.
    try {
      s.tabStream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } }, video: false
      });
    } catch (e) { throw coded("TAB_CAPTURE_FAILED", "Chrome would not give access to the MightyCall tab audio: " + (e.message || e.name)); }

    // Capturing a tab silences it for the user, so play it back out to the speakers/headset.
    s.audioCtx = new AudioContext();
    s.audioCtx.createMediaStreamSource(s.tabStream).connect(s.audioCtx.destination);
    await s.audioCtx.resume().catch(() => {});

    // 2) Microphone (the agent's side).
    try {
      s.micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    } catch (e) {
      if (e.name === "NotFoundError" || e.name === "OverconstrainedError") throw coded("MIC_NOT_FOUND", "No microphone was found. Connect your headset, then press Start transcript again.");
      if (e.name === "NotAllowedError" || e.name === "SecurityError") throw coded("MIC_PERMISSION", "Microphone access has not been allowed for the extension yet. A setup tab was opened: allow the microphone there, then press Start transcript again.");
      throw coded("MIC_ERROR", "The microphone could not be opened: " + (e.message || e.name));
    }

    // 3) One Deepgram socket per side. Recording starts only after both sockets are open,
    //    so the first WebM chunk (which carries the container header) is never lost.
    s.channels = [makeChannel(s, "customer", s.tabStream, token), makeChannel(s, "agent", s.micStream, token)];
    await Promise.all(s.channels.map(c => c.opened));
    s.channels.forEach(c => c.begin());

    const ended = name => () => fatal(s, "AUDIO_ENDED", name + " audio stopped unexpectedly.");
    s.tabStream.getAudioTracks().forEach(t => { t.onended = ended("MightyCall tab"); });
    s.micStream.getAudioTracks().forEach(t => { t.onended = ended("Microphone"); });
    s.timer = setTimeout(() => fatal(s, "MAX_DURATION", "Transcription stopped automatically after 90 minutes."), MAX_MS);
    return { ok: true, code: "STARTED" };
  } catch (e) {
    await teardown(s);
    if (session === s) session = null;
    throw e;
  }
}

function makeChannel(s, speaker, stream, token) {
  const ws = new WebSocket(DEEPGRAM_URL, ["bearer", token]);   // browser WebSockets cannot set headers; Deepgram reads the token from the subprotocol
  let isOpen = false, recorder = null, keepAlive = null;
  let onClosed;
  const closed = new Promise(r => { onClosed = r; });
  const side = NAMES[speaker];

  const opened = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(coded("DEEPGRAM_TIMEOUT", "Deepgram did not answer in time.")), OPEN_TIMEOUT_MS);
    ws.onopen = () => { isOpen = true; clearTimeout(t); resolve(); };
    ws.onclose = ev => {
      clearTimeout(t); clearInterval(keepAlive); onClosed();
      if (!isOpen) reject(coded("DEEPGRAM_REFUSED", "Deepgram refused the connection (expired token or no network)."));
      else if (!s.closing) fatal(s, "DEEPGRAM_CLOSED", "The Deepgram connection for the " + side + " audio closed unexpectedly (code " + ev.code + ").");
    };
  });

  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type !== "Results") return;
    const text = String(m.channel?.alternatives?.[0]?.transcript || "").trim();
    if (!text) return;
    const isFinal = Boolean(m.is_final);
    // Label the speaker only when it changes, so a long turn is not littered with names.
    const prefix = speaker !== lastFinalSpeaker ? side + ": " : "";
    if (isFinal) lastFinalSpeaker = speaker;
    emit({ type: "TRANSCRIPT_RESULT", transcript: prefix + text, isFinal, speaker });
  };

  return {
    opened, closed,
    begin() {
      recorder = new MediaRecorder(stream, { mimeType: MIME, audioBitsPerSecond: 32000 });
      recorder.ondataavailable = e => { if (e.data && e.data.size && ws.readyState === WebSocket.OPEN) ws.send(e.data); };
      recorder.start(250);
      keepAlive = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "KeepAlive" })); }, KEEPALIVE_MS);
    },
    async finish() {
      clearInterval(keepAlive);
      if (recorder && recorder.state !== "inactive") await new Promise(r => { recorder.onstop = r; recorder.stop(); });   // last audio chunk is sent first
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "CloseStream" }));                       // asks Deepgram to flush its final results
        await Promise.race([closed, new Promise(r => setTimeout(r, FLUSH_TIMEOUT_MS))]);
      }
      try { ws.close(); } catch { /* already closed */ }
    }
  };
}

async function teardown(s) {
  s.closing = true;
  clearTimeout(s.timer);
  await Promise.all(s.channels.map(c => c.finish().catch(() => {})));
  for (const st of [s.tabStream, s.micStream]) st?.getTracks().forEach(t => { t.onended = null; t.stop(); });
  try { await s.audioCtx?.close(); } catch { /* ignore */ }
}

function stop(reason, silent = false) {
  const s = session;
  if (!s) return Promise.resolve();
  if (!s.stopPromise) {
    s.stopPromise = (async () => {
      await teardown(s);
      if (!silent) emit({ type: "TRANSCRIPTION_STOPPED", reason: reason || "stopped" });
      await Promise.allSettled([...pending]);     // every transcript event is delivered before Stop answers
      session = null; lastFinalSpeaker = null;
    })();
  }
  return s.stopPromise;
}

// Fatal problem while running: tell the dashboard once, then shut everything down
// (no STOPPED event, so the error message stays visible on the dashboard).
function fatal(s, code, message) {
  if (s.closing || s.failed || session !== s) return;
  s.failed = true;
  emit({ type: "TRANSCRIPTION_ERROR", code, message });
  stop("error", true);
}
