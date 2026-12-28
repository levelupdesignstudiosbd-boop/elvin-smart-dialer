(() => {
  "use strict";
  let host = "";
  try { host = new URL(window.origin).hostname; } catch { return; }
  // Dashboard hosts: the Netlify deployment, or (legacy) the Apps Script sandbox.
  // Custom domain? Add it here, in service-worker.js (dashboardKey) and in manifest.json (matches + host_permissions).
  const isDashboardHost = window.location.origin === "http://localhost:4173" || /(^|\.)netlify\.app$/.test(host) || /(^|[-.])script\.googleusercontent\.com$/.test(host);
  if (!isDashboardHost || window.__elvinBridge) return;
  window.__elvinBridge = true;

  const version = chrome.runtime.getManifest().version;
  const ACTIONS = ["CHECK_EXTENSION", "ANSWER_COORDS", "HANGUP_COORDS", "HANG_UP", "PREPARE_TRANSCRIPTION", "STOP_TRANSCRIPTION"];
  const log = (...a) => console.info("[Elvin bridge]", new Date().toISOString(), ...a);
  let used = false, timer;

  const post = msg => window.postMessage(msg, window.origin);
  const reply = (requestId, response) => post({
    channel: "ELVIN_SMART_DIALER_EXTENSION", requestId,
    response: { bridgeReached: true, extensionInstalled: true, extensionVersion: version, version, ...response }
  });
  const fail = (id, code, error) => reply(id, { ok: false, serviceWorkerReady: false, code, error });

  function onMessage(event) {
    if (event.source !== window || event.origin !== window.origin) return;
    const d = event.data;
    if (!d || d.channel !== "ELVIN_SMART_DIALER_PAGE" || typeof d.requestId !== "string") return;
    const { requestId, action } = d;
    used = true;
    log(requestId, action);
    if (!ACTIONS.includes(action)) return fail(requestId, "UNSUPPORTED_ACTION", "This extension version does not support " + String(action));

    let done = false;
    const finish = fn => { if (!done) { done = true; clearTimeout(limit); fn(); } };
    const limit = setTimeout(() => finish(() => fail(requestId, "SERVICE_WORKER_TIMEOUT", "Service worker did not answer. Check the MightyCall tab before retrying a call command.")), 6000);
    try {
      // Only the fields a command needs are forwarded to the extension.
      const extra = {};
      if (action === "PREPARE_TRANSCRIPTION") {
        if (typeof d.accessToken === "string" && d.accessToken.length <= 4096) extra.accessToken = d.accessToken;
        if (Number.isFinite(Number(d.leadRow))) extra.leadRow = Number(d.leadRow);
      }
      chrome.runtime.sendMessage({ type: "ELVIN_COMMAND", action, requestId, ...extra }, res => {
        const err = chrome.runtime.lastError;
        finish(() => err || !res ? fail(requestId, "SERVICE_WORKER_ERROR", err?.message || "Empty reply from service worker.") : reply(requestId, res));
      });
    } catch (e) {
      finish(() => fail(requestId, "BRIDGE_STALE", "Extension was reloaded or updated. Reload this dashboard tab. (" + e.message + ")"));
    }
  }

  // (Legacy Apps Script pages rewrite themselves with document.open(), which erases window listeners.)
  // Re-adding the same function is a no-op while it is still attached, so this never duplicates.
  function attach() {
    if (!chrome.runtime?.id) {               // orphaned after an extension reload
      clearInterval(timer);
      window.removeEventListener("message", onMessage);
      return;
    }
    window.addEventListener("message", onMessage);
  }
  attach();
  timer = setInterval(attach, 250);

  chrome.runtime.onMessage.addListener(m => {
    if (used && m?.type === "ELVIN_EVENT") post({ channel: "ELVIN_SMART_DIALER_EXTENSION_EVENT", payload: m.payload });
  });
  log("loaded", version, host);
})();
