"use strict";
const MC_URLS = ["https://mightycall.com/*", "https://*.mightycall.com/*"];
const log = (id, ...a) => console.info("[Elvin worker]", new Date().toISOString(), id, ...a);
const seen = new Set();

const timeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("Timed out after " + ms + " ms")), ms))]);
// Pairing key for a dashboard tab: the exact origin for Netlify (so no other *.netlify.app site can ever be paired),
// or the deployment id for the legacy Apps Script app. Custom domain? Add its hostname to the pattern below.
const NETLIFY_HOST = /(^|\.)netlify\.app$/;
const deploymentId = url => {
  try {
    const u = new URL(url || "");
    if (u.origin === "http://localhost:4173") return u.origin;
    if (u.protocol === "https:" && NETLIFY_HOST.test(u.hostname)) return u.origin;
  } catch { return null; }
  return /^https:\/\/script\.google\.com\/.*\/s\/([\w-]+)\/(?:exec|dev)/.exec(url || "")?.[1] || null;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A taught button is stored by mightycall-content.js as { tag, sig } under btn_answer / btn_hangup.
// This only checks the shape; it never rewrites or migrates the stored value.
const isSig = v => Boolean(v) && typeof v === "object" && typeof v.tag === "string" && typeof v.sig === "string";
const isMightyCallUrl = url => {
  try { const u = new URL(url); return u.protocol === "https:" && (u.hostname === "mightycall.com" || u.hostname.endsWith(".mightycall.com")); }
  catch { return false; }
};

// ---------------------------------------------------------------------------
// Transcription state lives in chrome.storage.session (survives worker restarts, never touches
// chrome.storage.local, so it cannot disturb btn_answer / btn_hangup / teach / paired).
//   tx_prepared: { dashboardTabId, token, leadRow, at }   set by PREPARE_TRANSCRIPTION
//   tx_active:   { dashboardTabId, captureTabId, leadRow, startedAt }
// ---------------------------------------------------------------------------
const sess = {
  get: async k => (await chrome.storage.session.get(k))[k],
  set: o => chrome.storage.session.set(o),
  remove: k => chrome.storage.session.remove(k)
};
const PREPARED_MAX_AGE_MS = 120000;

async function badge(tabId, text, color) {
  try {
    if (color) await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeText({ tabId, text });
  } catch { /* tab may be gone */ }
}
async function clearBadges() {
  try { for (const t of await chrome.tabs.query({ url: MC_URLS })) await badge(t.id, ""); } catch { /* ignore */ }
}
async function emit(tabId, payload) {
  try { await chrome.tabs.sendMessage(tabId, { type: "ELVIN_EVENT", payload }); }
  catch (e) { log("-", "event not delivered", payload.type, e.message); }
}

// Pairing: only the dashboard you clicked the toolbar icon on may send call commands.
// Clicking the icon on a MightyCall tab (while a transcript is prepared) starts audio capture.
// Chrome-level shortcuts are more reliable on macOS than listening for Option+Shift
// inside a webpage (Option may be consumed by the keyboard layout as a character key).
chrome.commands.onCommand.addListener(async command => {
  const which = command === "teach-answer" ? "answer" : command === "teach-hangup" ? "hangup" : null;
  if (!which) return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !isMightyCallUrl(tab.url)) {
    if (tab?.id) await badge(tab.id, "MC?", "#b45309");
    log("-", "teach shortcut ignored: active tab is not MightyCall", tab?.url || "no active tab");
    return;
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ["mightycall-content.js"] });
    const result = await chrome.tabs.sendMessage(tab.id, { type: "ELVIN_BEGIN_TEACH", which });
    if (!result?.ok) throw new Error(result?.error || "MightyCall content script did not acknowledge the shortcut.");
    await badge(tab.id, "TEACH", "#0f766e");
    log("-", "button teaching started", which, "tab", tab.id);
  } catch (error) {
    await badge(tab.id, "ERR", "#b91c1c");
    log("-", "button teaching could not start", which, error.message);
  }
});

chrome.action.onClicked.addListener(async tab => {
  const id = deploymentId(tab.url);
  if (id) {
    await chrome.storage.local.set({ paired: id });
    await chrome.action.setBadgeText({ tabId: tab.id, text: "OK" });
    return;
  }
  if (isMightyCallUrl(tab.url)) {
    try { await onMightyCallIconClick(tab); }
    catch (e) { log("-", "icon click failed", e.message); await badge(tab.id, "ERR", "#b91c1c"); }
    return;
  }
  await chrome.action.setBadgeText({ tabId: tab.id, text: "NO" });
});

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;

  // Button-training confirmation from a MightyCall frame.
  if (msg?.type === "ELVIN_TEACH_SAVED" && sender.tab?.id != null) {
    badge(sender.tab.id, "OK", "#166534").then(() => respond({ ok: true }));
    return true;
  }

  // Events from our own offscreen audio document (no sender.tab).
  if (msg?.type === "ELVIN_OFFSCREEN_EVENT") {
    if (sender.tab || !/\/offscreen\.html$/.test(sender.url || "")) return;
    relayOffscreenEvent(msg.payload).catch(e => log("-", "relay failed", e.message)).then(() => respond({ ok: true }));
    return true;
  }

  // Commands from the dashboard bridge (unchanged channel).
  if (!sender.tab) return;
  if (msg?.type !== "ELVIN_COMMAND") return;
  handle(msg, sender.tab).catch(e => ({ ok: false, code: "WORKER_EXCEPTION", error: e.message }))
    .then(res => { log(msg.requestId, msg.action, res.code); respond({ serviceWorkerReady: true, ...res }); });
  return true;
});

// Runs in the isolated world, where mightycall-content.js lives. No page globals are needed.
async function run(target, op, which) {
  const results = await timeout(chrome.scripting.executeScript({
    target, args: [op, which],
    func: (o, w) => window.__elvinDom ? window.__elvinDom(o, w) : null
  }), 1500);
  return results.filter(r => r.result).map(r => ({ frameId: r.frameId, ...r.result }));
}

// Read-only WebPhone health check in the page's main world. A tab existing is not proof
// that the agent's phone is registered or that the user's availability is set to Available.
async function getWebPhoneStatus(tabId) {
  try {
    const results = await timeout(chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: async () => {
        const api = window.MightyCallWebPhone;
        if (!api?.Phone || typeof api.Phone.Status !== "function") return { available: false };
        let phoneStatus = "unknown";
        let userStatus = "unknown";
        try { phoneStatus = String(api.Phone.Status() || "unknown").toLowerCase(); } catch { /* SDK still loading */ }
        try {
          if (typeof api.Profile?.GetUserStatus === "function") {
            userStatus = String(await api.Profile.GetUserStatus() || "unknown").toLowerCase();
          }
        } catch { /* presence endpoint may not be ready */ }
        return { available: true, phoneStatus, userStatus };
      }
    }), 4000);
    return results?.find(item => item.result?.available)?.result || results?.find(item => item.result)?.result || { available: false };
  } catch (error) {
    return { available: false, error: error.message };
  }
}

// All visible matches for a taught button, across every MightyCall tab and frame.
async function locate(which) {
  const tabs = await chrome.tabs.query({ url: MC_URLS });
  const lists = await Promise.all(tabs.map(async tab => {
    try {
      const target = { tabId: tab.id, allFrames: true };
      await timeout(chrome.scripting.executeScript({ target, files: ["mightycall-content.js"] }), 1500);
      return (await run(target, "count", which)).filter(f => f.count).map(f => ({ tabId: tab.id, frameId: f.frameId, count: f.count }));
    } catch { return []; }
  }));
  return { tabs: tabs.length, hits: lists.flat() };
}

const CALL_ACTIONS = ["ANSWER_COORDS", "HANGUP_COORDS", "HANG_UP"];
const TRANSCRIPTION_ACTIONS = ["PREPARE_TRANSCRIPTION", "STOP_TRANSCRIPTION"];

async function handle({ action, requestId, accessToken, leadRow }, tab) {
  const { paired } = await chrome.storage.local.get("paired");
  const isPaired = Boolean(paired) && deploymentId(tab.url) === paired;

  if (action === "CHECK_EXTENSION") {
    await chrome.storage.session.set({ dashboardTab: tab.id });
    await reconcileTranscription();
    const tabs = await chrome.tabs.query({ url: MC_URLS });
    const t = await chrome.storage.local.get(["btn_answer", "btn_hangup"]);
    const answerTaught = isSig(t.btn_answer), hangUpTaught = isSig(t.btn_hangup);
    const phoneChecks = await Promise.all(tabs.map(tab => getWebPhoneStatus(tab.id)));
    const webPhone = phoneChecks.find(s => s.available && ["ready", "registered"].includes(s.phoneStatus))
      || phoneChecks.find(s => s.available) || { available: false };
    // DND blocks inbound routing, but MightyCall allows outbound calls in DND.
    const webPhoneReady = webPhone.available
      ? ["ready", "registered"].includes(webPhone.phoneStatus)
      : null;
    const code = !tabs.length ? "MIGHTYCALL_TAB_NOT_FOUND"
      : !(answerTaught && hangUpTaught) ? "BUTTONS_NOT_TAUGHT"
      : !isPaired ? "NOT_PAIRED"
      : webPhoneReady === false ? "WEBPHONE_NOT_READY"
      : !webPhone.available ? "WEBPHONE_STATUS_UNKNOWN" : "READY";
    const missing = [!answerTaught && "Answer", !hangUpTaught && "Hang Up"].filter(Boolean);
    const transcription = (await sess.get("tx_active")) ? "active" : (await sess.get("tx_prepared")) ? "prepared" : "idle";
    return {
      ok: true, paired: isPaired, mightyCallTabFound: tabs.length > 0, answerTaught, hangUpTaught, code, transcription,
      webPhone, webPhoneReady,
      extensionId: chrome.runtime.id,
      ...(missing.length ? { message: "Not taught on this extension install: " + missing.join(" and ") + ". See README (recovery)." } : {})
    };
  }
  if (![...CALL_ACTIONS, ...TRANSCRIPTION_ACTIONS].includes(action)) return { ok: false, code: "UNSUPPORTED_ACTION", error: "Unsupported action." };
  if (!isPaired) return { ok: false, code: "NOT_PAIRED", error: "Click the Elvin extension icon once while on this dashboard, then retry." };

  const key = "req:" + requestId;
  const duplicate = seen.has(requestId);
  seen.add(requestId);
  if (duplicate || (await chrome.storage.session.get(key))[key]) return { ok: false, code: "DUPLICATE_REQUEST", error: "This command was already handled." };
  await chrome.storage.session.set({ [key]: true });

  const no = (code, error) => ({ ok: false, code, error });

  // ---- Transcription commands (separate from Answer / Hang Up) ----
  if (action === "PREPARE_TRANSCRIPTION") {
    if (typeof accessToken !== "string" || !/^\S{20,4096}$/.test(accessToken)) return no("INVALID_TOKEN", "The dashboard did not send a valid Deepgram access token.");
    await reconcileTranscription();
    if (await sess.get("tx_active")) return no("TRANSCRIPTION_ALREADY_RUNNING", "A transcript is already running. Stop it first.");
    const mcTabs = await chrome.tabs.query({ url: MC_URLS });
    if (!mcTabs.length) return no("MIGHTYCALL_TAB_NOT_FOUND", "Open MightyCall in this Chrome profile.");
    await sess.set({ tx_prepared: { dashboardTabId: tab.id, token: accessToken, leadRow: Number(leadRow) || null, at: Date.now() } });
    for (const t of mcTabs) await badge(t.id, "TX", "#b45309");
    return { ok: true, code: "PREPARED", message: "Switch to the MightyCall tab and click the Elvin icon once." };
  }
  if (action === "STOP_TRANSCRIPTION") {
    if (await sess.get("tx_active")) { await stopTranscription("dashboard"); return { ok: true, code: "STOPPED", message: "Transcription stopped." }; }
    if (await sess.get("tx_prepared")) { await sess.remove("tx_prepared"); await clearBadges(); return { ok: true, code: "PREPARE_CANCELLED", message: "Transcription was not started; cancelled." }; }
    return no("TRANSCRIPTION_NOT_RUNNING", "No transcription is running.");
  }

  // ---- Answer / Hang Up: unchanged behaviour, still driven by the taught DOM signatures ----
  const which = action === "ANSWER_COORDS" ? "answer" : "hangup";
  const label = which === "answer" ? "Answer" : "Hang Up";
  if (!isSig((await chrome.storage.local.get("btn_" + which))["btn_" + which])) return no("BUTTONS_NOT_TAUGHT", label + " has not been taught yet. See README.");

  const { tabs, hits } = await locate(which);
  if (!tabs) return no("MIGHTYCALL_TAB_NOT_FOUND", "Open MightyCall in this Chrome profile.");
  if (!hits.length) {
    // The other party may have ended the call first, which removes MightyCall's
    // Hang Up control. Only reconcile this after the user's explicit dashboard
    // Hang Up click and only when a single MightyCall tab reports an idle phone.
    if (which === "hangup" && tabs === 1) {
      const [mcTab] = await chrome.tabs.query({ url: MC_URLS });
      const phone = mcTab ? await getWebPhoneStatus(mcTab.id) : { available: false };
      if (phone.available && ["ready", "registered"].includes(phone.phoneStatus)) {
        return {
          ok: true, code: "ALREADY_ENDED", alreadyEnded: true, webPhone: phone,
          message: "MightyCall confirms the phone is idle. The other party has already ended this call; the dashboard can now close the call session."
        };
      }
      return no("BUTTON_NOT_SHOWING", "MightyCall has no visible Hang Up button, but its phone is not confirmed idle. Nothing was changed.");
    }
    return no("BUTTON_NOT_SHOWING", "No " + label + " button is showing in MightyCall. Nothing was clicked.");
  }
  if (hits.length > 1 || hits[0].count > 1) return no("AMBIGUOUS_BUTTON", "More than one " + label + " button matches. Nothing was clicked.");

  const target = { tabId: hits[0].tabId, frameIds: [hits[0].frameId] };
  const [clicked] = await run(target, "click", which);
  if (!clicked?.clicked) return no("CLICK_FAILED", "Could not click " + label + ". Check MightyCall.");
  // Success is reported only once the button has left the screen.
  for (let i = 0; i < 6; i++) {
    await sleep(300);
    const [now] = await run(target, "count", which).catch(() => []);
    if (now && !now.count) {
      if (which === "answer") {
        const phone = await getWebPhoneStatus(target.tabId);
        if (!phone.available) {
          return no("ANSWER_NOT_CONFIRMED", "The Answer button disappeared, but the extension could not read MightyCall WebPhone status. Nothing is marked connected.");
        }
        if (!["call_started", "busy"].includes(phone.phoneStatus)) {
          return no("ANSWER_NOT_CONFIRMED", "The Answer button disappeared, but WebPhone is not in an active call state (status: " + phone.phoneStatus + ").");
        }
        return { ok: true, code: "CONFIRMED", message: label + " done.", webPhone: phone };
      }
      return { ok: true, code: "CONFIRMED", message: label + " done." };
    }
  }
  return no("NOT_CONFIRMED", label + " was clicked but the button is still showing. Check MightyCall.");
}

// ---------------------------------------------------------------------------
// Audio capture: chrome.tabCapture (needs the toolbar-icon click on the MightyCall tab) ->
// stream id -> offscreen document -> Deepgram. The microphone is captured in the offscreen document.
// ---------------------------------------------------------------------------
let creatingOffscreen = null;
const offscreenContexts = () => chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });

async function ensureOffscreen() {
  if ((await offscreenContexts()).length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["USER_MEDIA"],
      justification: "Capture MightyCall tab audio and the microphone for live call transcription."
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}
async function closeOffscreen() {
  try { if ((await offscreenContexts()).length) await chrome.offscreen.closeDocument(); } catch { /* already closed */ }
}
const sendToOffscreen = (msg, ms) => timeout(chrome.runtime.sendMessage({ target: "offscreen", ...msg }), ms);

// Drop stale state: an "active" session whose offscreen document is gone, or a token prepared long ago.
async function reconcileTranscription() {
  if ((await sess.get("tx_active")) && !(await offscreenContexts()).length) { await sess.remove("tx_active"); await clearBadges(); }
  const p = await sess.get("tx_prepared");
  if (p && Date.now() - p.at > PREPARED_MAX_AGE_MS) { await sess.remove("tx_prepared"); await clearBadges(); }
}

async function onMightyCallIconClick(tab) {
  const active = await sess.get("tx_active");
  if (active) { await badge(tab.id, active.captureTabId === tab.id ? "REC" : "NO"); return; }
  const prepared = await sess.get("tx_prepared");
  if (!prepared) { await badge(tab.id, "NO"); return; }
  await startTranscription(tab, prepared);
}

async function startTranscription(tab, prepared) {
  const dash = prepared.dashboardTabId;
  const fail = async (code, message) => {
    await sess.remove(["tx_prepared", "tx_active"]);
    await closeOffscreen();
    await clearBadges();
    await badge(tab.id, "ERR", "#b91c1c");
    if (/^DEEPGRAM/.test(code) && Date.now() - prepared.at > 40000) message += " The Deepgram token only lives about a minute: press Start transcript again and click the icon right away.";
    await emit(dash, { type: "TRANSCRIPTION_ERROR", code, message });
    if (code === "MIC_PERMISSION" || code === "MIC_NOT_FOUND") chrome.tabs.create({ url: chrome.runtime.getURL("mic-setup.html") });
  };

  // The dashboard that asked must still be open and still be the paired deployment.
  let dashTab = null;
  try { dashTab = await chrome.tabs.get(dash); } catch { /* closed */ }
  const { paired } = await chrome.storage.local.get("paired");
  if (!dashTab || !paired || deploymentId(dashTab.url) !== paired) {
    await sess.remove("tx_prepared"); await clearBadges(); await badge(tab.id, "NO"); return;
  }

  await sess.remove("tx_prepared");            // the token is single-use and now lives only in this call
  await sess.set({ tx_active: { dashboardTabId: dash, captureTabId: tab.id, leadRow: prepared.leadRow, startedAt: Date.now() } });
  let res;
  try {
    await ensureOffscreen();
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });   // MightyCall tab only
    res = await sendToOffscreen({ type: "START", streamId, token: prepared.token }, 15000);
  } catch (e) {
    return fail("CAPTURE_FAILED", "Could not capture the MightyCall tab audio: " + e.message);
  }
  if (!res?.ok) return fail(res?.code || "START_FAILED", res?.error || "Audio capture did not start.");
  await clearBadges();
  await badge(tab.id, "REC", "#b91c1c");
  await emit(dash, { type: "TRANSCRIPTION_STARTED", captureTabId: tab.id });
}

let stopping = null;
function stopTranscription(reason) {
  if (!stopping) {
    stopping = (async () => {
      try { await sendToOffscreen({ type: "STOP", reason }, 6000); } catch (e) { log("-", "stop notice", e.message); }
      await sess.remove("tx_active");
      await closeOffscreen();
      await clearBadges();
    })().finally(() => { stopping = null; });
  }
  return stopping;
}

async function relayOffscreenEvent(payload) {
  if (!payload || typeof payload.type !== "string") return;
  const active = await sess.get("tx_active");
  if (!active) return;
  await emit(active.dashboardTabId, payload);
  // Not awaited on purpose: the offscreen document is waiting for this very reply before it finishes stopping.
  if (payload.type === "TRANSCRIPTION_ERROR") stopTranscription("error").then(() => badge(active.captureTabId, "ERR", "#b91c1c")).catch(() => {});
}

// If the dashboard that owns a transcript is closed or reloaded, stop recording: nobody can receive it.
async function dashboardGone(tabId) {
  const a = await sess.get("tx_active");
  if (a?.dashboardTabId === tabId) await stopTranscription("dashboard closed");
  const p = await sess.get("tx_prepared");
  if (p?.dashboardTabId === tabId) { await sess.remove("tx_prepared"); await clearBadges(); }
}
chrome.tabs.onRemoved.addListener(id => { dashboardGone(id).catch(() => {}); });
chrome.tabs.onUpdated.addListener((id, info) => { if (info.status === "loading") dashboardGone(id).catch(() => {}); });
