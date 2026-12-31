if (window.ElvinApi) {
(() => {
const PAGE_CHANNEL = "ELVIN_SMART_DIALER_PAGE";
const EXT_CHANNEL = "ELVIN_SMART_DIALER_EXTENSION";
const EVENT_CHANNEL = "ELVIN_SMART_DIALER_EXTENSION_EVENT";
const state = {
view: 'dialer',
userProfile: null,
callerIdError: '',
extensionTimer: null,
queueRefreshTimer: null,
queueRefreshInFlight: false,
lead: null,
busy: false,
callStarted: false,
callEnded: false,
noteTimer: null,
extReady: false,
extensionDetected: false,
mightyCallTabFound: false,
extensionVersion: "",
extensionChecking: false,
agentAccepted: false,
lastEvent: "",
transcriptActive: false,
transcriptStopping: false,
transcriptPrepared: false,
transcriptText: "",
transcriptInterim: "",
transcriptStartedAt: null,
previousNotesBeforeTranscript: "",
aiSummaryPendingSave: false,
descriptionOutcome: "",
captureLeadAudio: false,
skippedRows: [],
queuePreview: [],
undoActionAvailable: false,
correctedOutcomeRow: null,
callerIds: [],
selectedCallerId: "",
callerIdsLoading: true,
selectedLeadPhone: "",
phoneNumberColors: {},
pendingDisposition: "",
queueMode: "new",
contactDirty: false,
notesDirty: false,
queueAdvancing: false,
importPreview: null,
importBusy: false,
theme: "light"
};
const $ = id => document.getElementById(id);
const esc = value => String(value == null ? "" : value).replace(/[&<>"']/g, ch => ({
"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
}[ch]));
function toast(message) {
const el = $("toast");
el.textContent = message;
el.classList.add("show");
clearTimeout(toast.timer);
toast.timer = setTimeout(() => el.classList.remove("show"), 3800);
}
function setBusy(on) {
state.busy = on;
if (on) closePhoneColorPopover();
$("app").classList.toggle("busy", on);
updateButtons();
}
function setCallPill(text, mode = "") {
$("callPill").textContent = text;
$("callPill").className = "pill" + (mode ? " " + mode : "");
}
function serverCall(fn, ...args) { return window.ElvinApi.call(fn, ...args); }
function setLabel(button, text) { (button.querySelector('.lbl') || button).textContent = text; }
function extensionCall(action, extra = {}) {
return new Promise((resolve, reject) => {
const requestId = "req-" + Date.now() + "-" + Math.random().toString(16).slice(2);
let settled = false;
const timeout = setTimeout(() => {
if (settled) return;
settled = true;
window.removeEventListener("message", handler);
reject(new Error(
"No reply from the Chrome extension bridge. Verify that the extension is enabled in this Chrome profile, load the extension subfolder containing manifest.json, then reload this dashboard tab."
));
}, 7000);
function handler(event) {
if (event.source !== window) return;
const data = event.data;
if (!data || data.channel !== EXT_CHANNEL || data.requestId !== requestId) return;
if (settled) return;
settled = true;
clearTimeout(timeout);
window.removeEventListener("message", handler);
resolve(data.response || {
ok: false,
bridgeReached: true,
error: "The extension bridge replied without a response payload."
});
}
window.addEventListener("message", handler);
try {
window.postMessage({ channel: PAGE_CHANNEL, action, requestId, ...extra }, "*");
} catch (err) {
if (settled) return;
settled = true;
clearTimeout(timeout);
window.removeEventListener("message", handler);
reject(new Error("Dashboard could not send the extension request: " + (err.message || String(err))));
}
});
}
function refreshStats(data) {
$("total").textContent = data.totalLeads || 0;
$("dialed").textContent = data.dialed || 0;
$("remaining").textContent = data.remaining || 0;
}
function getDescriptionSource() {
const manualNotes = String($("notes") ? $("notes").value : "").trim();
return manualNotes || String(state.transcriptText || "").trim();
}
function updateButtons() {
const hasLead = Boolean(state.lead);
const modeLocked = state.busy || state.callStarted || state.callEnded ||
Boolean(state.pendingDisposition) || state.aiSummaryPendingSave || state.transcriptStopping;
const newModeButton = $("newDialingModeBtn");
const voicemailModeButton = $("voicemailDialingModeBtn");
if (newModeButton) {
newModeButton.classList.toggle("active", state.queueMode === "new");
newModeButton.setAttribute("aria-pressed", state.queueMode === "new" ? "true" : "false");
newModeButton.disabled = modeLocked || state.queueMode === "new";
}
if (voicemailModeButton) {
voicemailModeButton.classList.toggle("active", state.queueMode === "voicemail");
voicemailModeButton.setAttribute("aria-pressed", state.queueMode === "voicemail" ? "true" : "false");
voicemailModeButton.disabled = modeLocked || state.queueMode === "voicemail";
}
const canDial = hasLead && state.extReady && Boolean(state.selectedCallerId) &&
Boolean(state.selectedLeadPhone) && !state.callerIdsLoading && !state.busy &&
!state.callStarted && !state.pendingDisposition && !state.aiSummaryPendingSave &&
!state.transcriptStopping;
const dial = $("dialBtn");
if (dial) dial.disabled = !canDial;
const callerSelect = $("callerIdSelect");
if (callerSelect) callerSelect.disabled = state.callerIdsLoading || state.busy || state.callStarted ||
Boolean(state.pendingDisposition) || state.aiSummaryPendingSave || !state.callerIds.length;
document.querySelectorAll("[data-lead-phone]").forEach(button => {
const optionIsValid = Array.isArray(state.lead && state.lead.phoneOptions) &&
state.lead.phoneOptions.some(item => String(item.number || "").trim() === button.dataset.leadPhone && item.normalized);
button.disabled = !optionIsValid || state.busy || state.callStarted ||
state.aiSummaryPendingSave;
button.classList.toggle("selected", button.dataset.leadPhone === state.selectedLeadPhone);
});
const answer = $("answerBtn");
if (answer) answer.disabled = !state.callStarted || state.agentAccepted || state.busy;
const hang = $("hangBtn");
if (hang) hang.disabled = !state.callStarted || state.busy;
const finished = $("callFinishedBtn");
if (finished) finished.disabled = !state.callStarted || state.busy;
// The recorder is a day-long session: it can be started before the first call.
const startTranscript = $("startTranscriptBtn");
if (startTranscript) startTranscript.disabled = !state.extReady || state.busy || state.transcriptActive || state.transcriptPrepared;
const stopTranscript = $("stopTranscriptBtn");
if (stopTranscript) stopTranscript.disabled = (!state.transcriptActive && !state.transcriptPrepared) || state.busy;
const hasDescriptionSource = getDescriptionSource().length >= 20;
const outcomeSelect = $("descriptionOutcomeSelect");
if (outcomeSelect) {
// Keep the options visible/selectable even before a transcript exists.
// A selected outcome is optional; generation is enabled when manual notes or transcript are ready.
outcomeSelect.disabled = !hasLead || state.busy || state.aiSummaryPendingSave;
outcomeSelect.hidden = !hasLead;
outcomeSelect.value = state.descriptionOutcome || "";
}
const manualOutcomeSave = $("saveManualOutcomeBtn");
if (manualOutcomeSave) {
manualOutcomeSave.hidden = !hasLead || !state.descriptionOutcome || state.aiSummaryPendingSave;
manualOutcomeSave.disabled = !state.descriptionOutcome || state.callStarted || state.busy;
}
const workflow = $("descriptionWorkflow");
if (workflow) workflow.classList.toggle("has-manual-outcome", Boolean(state.descriptionOutcome) && !state.aiSummaryPendingSave);
const generate = $("generateDescriptionBtn");
if (generate) {
generate.hidden = !hasLead || state.aiSummaryPendingSave;
generate.disabled = state.callStarted || !hasDescriptionSource || state.busy;
}
const saveDescription = $("saveDescriptionBtn");
if (saveDescription) {
saveDescription.hidden = !state.aiSummaryPendingSave;
saveDescription.disabled = !state.aiSummaryPendingSave || state.callStarted || state.busy;
setLabel(saveDescription, state.descriptionOutcome ? "Save & Next" : "Save description");
}
const canDisposition = hasLead && !state.busy && (state.callStarted || state.callEnded) && !state.aiSummaryPendingSave;
const choices = $("outcomeChoiceGroup");
if (choices) choices.hidden = Boolean(state.pendingDisposition);
["voicemailBtn", "voicemail2Btn", "voicemail3Btn", "wrongNumberBtn"].forEach(id => {
const button = $(id);
if (button) button.disabled = !canDisposition;
});
const saveAndNext = $("saveAndNextBtn");
if (saveAndNext) {
saveAndNext.hidden = !state.pendingDisposition;
saveAndNext.disabled = !state.pendingDisposition || !canDisposition;
saveAndNext.classList.toggle("is-loading", Boolean(state.busy && state.pendingDisposition));
setLabel(saveAndNext, state.busy && state.pendingDisposition
? "Saving & loading next…"
: state.pendingDisposition
? "Save & Next · " + state.pendingDisposition
: "Save & Next");
}
const next = $("nextBtn");
if (next) {
next.disabled = !hasLead || state.busy || state.callStarted || state.aiSummaryPendingSave || Boolean(state.pendingDisposition);
next.classList.toggle("is-loading", Boolean(state.queueAdvancing));
setLabel(next, state.queueAdvancing ? "Loading next…" : "Next");
}
const undo = $("undoActionBtn");
const currentCallNeedsOutcome = state.callEnded && Number(state.lead && state.lead.rowNumber) !== Number(state.correctedOutcomeRow);
if (undo) undo.disabled = (!state.undoActionAvailable && !state.pendingDisposition) || state.busy || state.aiSummaryPendingSave || (state.callStarted && !state.pendingDisposition) || currentCallNeedsOutcome;
const saveLeadChanges = $("saveLeadChangesBtn");
if (saveLeadChanges) saveLeadChanges.disabled = !state.contactDirty || state.busy || state.callStarted;
document.querySelectorAll("[data-phone-color-trigger]").forEach(button => {
button.disabled = state.busy || state.callStarted;
});
}
function renderLead(lead) {
closePhoneColorPopover();
clearTimeout(state.noteTimer);
state.noteTimer = null;
state.notesDirty = false;
state.contactDirty = false;
state.lead = lead || null;
const leadPhoneOptions = lead && Array.isArray(lead.phoneOptions) ? lead.phoneOptions :
(lead && lead.phoneNumber ? [{ number: lead.phoneNumber, label: lead.companyNumber ? "Company Number" : "Owner Number 1", type: lead.companyNumber ? "Company" : "Owner" }] : []);
const firstValidPhone = leadPhoneOptions.find(item => item.normalized) || null;
state.selectedLeadPhone = firstValidPhone ? String(firstValidPhone.number || "") : "";
state.phoneNumberColors = Object.assign({}, lead && lead.phoneNumberColors ? lead.phoneNumberColors : {});
state.pendingDisposition = "";
state.callStarted = false;
state.callEnded = false;
state.agentAccepted = false;
state.captureLeadAudio = false;
state.transcriptText = "";
state.transcriptInterim = "";
state.aiSummaryPendingSave = false;
state.descriptionOutcome = "";
state.transcriptStartedAt = null;
state.previousNotesBeforeTranscript = lead && lead.notes ? String(lead.notes) : "";

const tStatus = $("transcriptStatus");
if (tStatus) {
tStatus.textContent = state.transcriptActive
? "Ready for next call"
: state.transcriptPrepared ? "Ready to activate" : "Transcript off";
}
const aStatus = $("aiStatus");
if (aStatus) aStatus.textContent = state.transcriptActive
? "Transcript ready. It records only an answered call."
: "After the call: choose an outcome, review, and save.";
const has = Boolean(lead);
$("notes").disabled = !has;
$("notes").value = has ? (lead.notes || lead.description || "") : "";
$("noteStatus").textContent = has ? "Loaded" : "No lead selected";
$("leadStatus").textContent = has ? (lead.status || "Ready") : "Queue empty";
if (!has) {
$("leadContent").className = "empty";
$("leadContent").innerHTML = "<div><b>No eligible leads</b>All eligible leads have been processed or skipped. Add leads to your Google Sheet tab, then press Import new leads under Up next.</div>";
updateButtons();
return;
}
const safeLink = (value, label) => {
const raw = String(value || "").trim();
if (!raw) return "Not provided";
const href = /^https?:\/\//i.test(raw) ? raw : "https://" + raw;
return '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + esc(label || raw) + '</a>';
};
const contactMarkup = lead.contactName ? '<div class="contact">' + esc(lead.contactName) + '</div>' : "";
const phoneOptions = leadPhoneOptions;
const phoneChoicesMarkup = phoneOptions.length ? phoneOptions.map((item, index) => {
const colorKey = item.normalized || String(item.number || '').trim();
const savedColor = state.phoneNumberColors[colorKey] || '';
const label = item.label || (index === 0 ? 'Company Number' : 'Owner Number ' + index);
const lineLabel = 'Line ' + (index + 1) + ' · ' + label;
return `
<div class="phone-choice-wrap">
<button type="button" class="phone-choice-main ${item.number === state.selectedLeadPhone ? 'selected' : ''}" data-lead-phone="${esc(item.number)}" ${item.normalized ? '' : 'disabled'}>
<span>${esc(lineLabel)}${item.normalized ? '' : ' · Invalid format'}</span>
<strong>${esc(item.normalized || item.number)}</strong>
</button>
<button type="button" class="phone-color-trigger" data-phone-color-trigger="${esc(item.number)}" data-color-name="${esc(savedColor)}" title="${savedColor ? 'Colour: ' + savedColor : 'Mark number colour'}" aria-label="Choose colour for ${esc(item.label || item.number)}" aria-haspopup="true" aria-expanded="false"></button>
</div>`;
}).join("") : '<div class="small">No valid phone numbers listed for this lead.</div>';
$("leadContent").className = "";
$("leadContent").innerHTML = `
<h2 class="lead-name">${esc(lead.companyName || "Company not provided")}</h2>
${contactMarkup}
<div class="well">
<span class="field-label">Select lead number to dial</span>
<div class="phone-choice-list">${phoneChoicesMarkup}</div>
<div class="caller-id-status" id="leadPhoneStatus">${state.selectedLeadPhone ? 'Selected: ' + esc(state.selectedLeadPhone) : 'This lead has no valid phone number.'}</div>
</div>
<div class="info-grid">
<div class="info-box"><div class="info-label"><svg class="icon"><use href="icons.svg#i-buildings"/></svg>Industry</div><div class="info-value">${esc(lead.industry || "Not provided")}</div></div>
<div class="info-box"><div class="info-label"><svg class="icon"><use href="icons.svg#i-map-pin"/></svg>Location</div><div class="info-value">${esc(lead.location || lead.city || "Not provided")}</div></div>
<div class="info-box"><div class="info-label"><svg class="icon"><use href="icons.svg#i-globe"/></svg>Website</div><div class="info-value">${safeLink(lead.website)}</div></div>
<div class="info-box"><div class="info-label"><svg class="icon"><use href="icons.svg#i-linkedin-logo"/></svg>LinkedIn</div><div class="info-value">${safeLink(lead.linkedinUrl)}</div></div>
<div class="info-box"><label class="info-label" for="leadEmailInput"><svg class="icon"><use href="icons.svg#i-envelope-simple"/></svg>Email · editable</label><input class="info-edit-input" id="leadEmailInput" type="text" inputmode="email" autocomplete="email" maxlength="320" value="${esc(lead.email || "")}" placeholder="Not provided — ask during call"></div>
<div class="info-box"><label class="info-label" for="personOnCallInput"><svg class="icon"><use href="icons.svg#i-user"/></svg>Person on call · editable</label><input class="info-edit-input" id="personOnCallInput" type="text" maxlength="250" value="${esc(lead.personOnCall || "")}" placeholder="Enter the person you spoke with"></div>
</div>
<div class="note-row">
<div class="small" id="contactEditStatus">Details saved.</div>
<button type="button" class="btn sm" id="saveLeadChangesBtn"><svg class="icon"><use href="icons.svg#i-floppy-disk"/></svg>Save changes</button>
</div>
<div class="call-status"><span class="dot" id="callDot"></span><span id="leadCallMessage">Ready. Review the company and press Dial manually.</span></div>
<div class="well">
<label class="field-label" for="callerIdSelect">Call from · MightyCall business number</label>
<select id="callerIdSelect" class="caller-id-select" disabled>
<option value="">Loading your MightyCall numbers…</option>
</select>
<div class="caller-id-status" id="callerIdStatus">Loading available outbound caller IDs…</div>
<div class="caller-id-status" id="callRouteStatus">Exact dial route will be shown here.</div>
</div>
<div class="actions">
<button class="btn btn-go lg" id="dialBtn" aria-keyshortcuts="Alt+Shift+D" title="Dial (Alt+Shift+D)"><span class="lbl">Dial</span><span class="cap"><svg class="icon"><use href="icons.svg#i-phone"/></svg></span></button>
<button class="btn btn-info lg" id="answerBtn" aria-keyshortcuts="Alt+Shift+A" title="Answer (Alt+Shift+A)" disabled><span class="lbl">Answer</span><span class="cap"><svg class="icon"><use href="icons.svg#i-phone-incoming"/></svg></span></button>
<button class="btn btn-bad lg" id="hangBtn" aria-keyshortcuts="Alt+Shift+H" title="Hang up (Alt+Shift+H)" disabled><span class="lbl">Hang Up</span><span class="cap"><svg class="icon"><use href="icons.svg#i-phone-disconnect"/></svg></span></button>
<button type="button" class="btn btn-ink lg" id="callFinishedBtn" aria-label="Call Finished" title="Call Finished · client has disconnected" disabled><span class="lbl">Call Finished</span></button>
</div>
<div class="outcome-actions" id="outcomeChoiceGroup">
<button class="btn btn-warn" id="voicemailBtn" disabled>Voicemail</button>
<button class="btn btn-warn" id="voicemail2Btn" disabled>Voicemail 2</button>
<button class="btn btn-warn" id="voicemail3Btn" disabled>Voicemail 3</button>
<button class="btn btn-bad" id="wrongNumberBtn" disabled>Wrong Number</button>
<button class="btn" id="nextBtn" disabled><span class="lbl">Next</span><svg class="icon"><use href="icons.svg#i-arrow-right"/></svg></button>
</div>
<div class="outcome-actions">
<button class="btn btn-ink lg btn-save-next" id="saveAndNextBtn" hidden disabled><span class="lbl">Save & Next</span><span class="cap"><svg class="icon"><use href="icons.svg#i-check"/></svg></span></button>
</div>`;
$("leadContent").classList.remove("swap"); void $("leadContent").offsetWidth; $("leadContent").classList.add("swap");
$("callerIdSelect").addEventListener("change", changeCallerId);
renderCallerIdSelect();
document.querySelectorAll("[data-lead-phone]").forEach(button => {
button.addEventListener("click", () => selectLeadPhone(button.dataset.leadPhone));
});
document.querySelectorAll("[data-phone-color-trigger]").forEach(button => {
button.addEventListener("click", event => {
event.preventDefault();
event.stopPropagation();
togglePhoneColorPopover(button);
});
});
["leadEmailInput", "personOnCallInput"].forEach(id => {
const input = $(id);
if (input) input.addEventListener("input", () => {
state.contactDirty = true;
const status = $("contactEditStatus");
if (status) status.textContent = "Unsaved changes";
updateButtons();
});
});
$("dialBtn").addEventListener("click", dialCurrentLead);
$("answerBtn").addEventListener("click", answerCall);
$("hangBtn").addEventListener("click", hangUpOnly);
$("callFinishedBtn").addEventListener("click", finishCallFromLead);
$("voicemailBtn").addEventListener("click", () => selectDisposition("Voicemail"));
$("voicemail2Btn").addEventListener("click", () => selectDisposition("Voicemail 2"));
$("voicemail3Btn").addEventListener("click", () => selectDisposition("Voicemail 3"));
$("wrongNumberBtn").addEventListener("click", () => selectDisposition("Wrong Number"));
$("saveAndNextBtn").addEventListener("click", saveSelectedOutcomeAndNext);
$("nextBtn").addEventListener("click", moveToNextLead);
$("saveLeadChangesBtn").addEventListener("click", saveCurrentLeadChanges);
updateButtons();
}
function selectLeadPhone(phone) {
if (!state.lead || state.busy || state.callStarted ||
state.aiSummaryPendingSave || state.transcriptStopping) return;
// A picker belongs to one number only. Close it before changing the active dial target.
closePhoneColorPopover();
const selected = String(phone || '').trim();
const options = Array.isArray(state.lead.phoneOptions) ? state.lead.phoneOptions : [];
if (!options.some(item => String(item.number || '').trim() === selected && item.normalized)) return;
const cancelledPendingOutcome = Boolean(state.pendingDisposition);
if (cancelledPendingOutcome) state.pendingDisposition = "";
state.selectedLeadPhone = selected;
document.querySelectorAll('[data-lead-phone]').forEach(button => {
button.classList.toggle('selected', button.dataset.leadPhone === selected);
});
const status = $('leadPhoneStatus');
if (status) status.textContent = 'Selected: ' + selected + ' · Dial will call this line only.';
if (cancelledPendingOutcome) {
setLeadCallMessage("Previous outcome selection cleared. Dial this number or choose an outcome after the call.");
}
updateCallRouteStatus();
updateButtons();
}
function closePhoneColorPopover() {
const popover = $("phoneColorPopover");
if (!popover) return;
popover.hidden = true;
document.querySelectorAll("[data-phone-color-trigger]").forEach(button => button.setAttribute("aria-expanded", "false"));
state.openColorPhone = "";
state.colorAnchor = null;
}
function positionPhoneColorPopover() {
const popover = $("phoneColorPopover");
const anchor = state.colorAnchor;
if (!popover || popover.hidden || !anchor || !anchor.isConnected) {
closePhoneColorPopover();
return;
}
const rect = anchor.getBoundingClientRect();
const box = popover.getBoundingClientRect();
const margin = 10;
let left = rect.right - box.width;
left = Math.max(margin, Math.min(left, window.innerWidth - box.width - margin));
let top = rect.bottom + 8;
if (top + box.height > window.innerHeight - margin) top = rect.top - box.height - 8;
top = Math.max(margin, Math.min(top, window.innerHeight - box.height - margin));
popover.style.left = Math.round(left) + "px";
popover.style.top = Math.round(top) + "px";
}
function togglePhoneColorPopover(anchor) {
const popover = $("phoneColorPopover");
if (!popover || !anchor) return;
const number = String(anchor.dataset.phoneColorTrigger || "").trim();
if (!number) return;
if (!popover.hidden && state.openColorPhone === number) {
closePhoneColorPopover();
return;
}
closePhoneColorPopover();
state.openColorPhone = number;
state.colorAnchor = anchor;
anchor.setAttribute("aria-expanded", "true");
const wrap = anchor.closest(".phone-choice-wrap");
const label = wrap && wrap.querySelector(".phone-choice-main span")
? wrap.querySelector(".phone-choice-main span").textContent
: "Phone number";
popover.querySelector(".phone-color-popover-label").textContent = label + " · COLOUR";
const key = ((state.lead && state.lead.phoneOptions) || []).map(item => ({
number: item.number,
key: item.normalized || String(item.number || "").trim()
})).find(item => item.number === number);
const saved = key ? (state.phoneNumberColors[key.key] || "") : "";
popover.querySelectorAll("[data-global-phone-color]").forEach(button => {
button.setAttribute("aria-pressed", String(button.dataset.globalPhoneColor === saved));
});
popover.hidden = false;
positionPhoneColorPopover();
}
function bindPhoneColorPopover() {
const popover = $("phoneColorPopover");
if (!popover) return;
popover.querySelectorAll("[data-global-phone-color]").forEach(button => {
button.addEventListener("click", event => {
event.preventDefault();
event.stopPropagation();
const targetPhone = state.openColorPhone;
const color = button.dataset.globalPhoneColor;
if (targetPhone) setLeadPhoneColor(targetPhone, color);
closePhoneColorPopover();
});
});
document.addEventListener("pointerdown", event => {
if (popover.hidden) return;
if (popover.contains(event.target) || event.target.closest("[data-phone-color-trigger]")) return;
closePhoneColorPopover();
});
document.addEventListener("keydown", event => {
if (event.key === "Escape" && !popover.hidden) {
event.preventDefault();
const anchor = state.colorAnchor;
closePhoneColorPopover();
if (anchor && anchor.isConnected) anchor.focus();
}
});
window.addEventListener("resize", closePhoneColorPopover);
window.addEventListener("scroll", closePhoneColorPopover, true);
}
function setLeadPhoneColor(phone, colorName) {
const allowed = { orange: '#F59E0B', green: '#16A34A', red: '#DC2626', blue: '#2563EB' };
if (!state.lead || (colorName !== 'clear' && !allowed[colorName])) return;
const option = (state.lead.phoneOptions || []).find(item => String(item.number || '').trim() === String(phone || '').trim());
if (!option) return;
const key = option.normalized || String(option.number || '').trim();
if (colorName === 'clear') delete state.phoneNumberColors[key];
else state.phoneNumberColors[key] = colorName;
state.contactDirty = true;
document.querySelectorAll('[data-phone-color-trigger]').forEach(dot => {
if (dot.dataset.phoneColorTrigger === phone) {
dot.dataset.colorName = colorName === 'clear' ? '' : colorName;
dot.title = colorName === 'clear' ? 'No colour selected' : 'Selected colour: ' + colorName;
}
});
const status = $('contactEditStatus');
if (status) status.textContent = colorName === 'clear' ? 'Colour cleared — save to sync.' : 'Colour changed to ' + colorName + ' — save to sync.';
updateButtons();
}
function selectDisposition(disposition) {
if (!state.lead || state.busy || !(state.callStarted || state.callEnded)) return;
state.pendingDisposition = disposition;
updateButtons();
const status = $('leadCallMessage');
if (status) status.textContent = disposition + ' selected. Press Save & Next to save all changes and load the next lead.';
}
let sheetPushPromise = null;
let sheetPushRequested = false;
function pushSavedChangesToSheet(rowNumber) {
sheetPushRequested = true;
if (!sheetPushPromise) {
sheetPushPromise = (async () => {
  let result = null;
  do {
    sheetPushRequested = false;
    result = await serverCall("smartDialerPushMyChanges");
  } while (sheetPushRequested && !(result && result.busy));
  const errors = result && result.summary && result.summary.errors ? result.summary.errors : {};
  const synced = result && result.success && !result.busy && !Object.keys(errors).length;
  if (state.lead && Number(state.lead.rowNumber) === Number(rowNumber) && $("contactEditStatus")) {
    $("contactEditStatus").textContent = synced ? "Saved to Google Sheet." : "Saved · Sheet sync queued.";
  }
  return result;
})().catch(err => {
  console.warn("Immediate Google Sheets sync failed:", err.message || err);
  if (state.lead && Number(state.lead.rowNumber) === Number(rowNumber) && $("contactEditStatus")) {
    $("contactEditStatus").textContent = "Saved · Sheet sync pending.";
  }
  return { success: false, error: err.message || String(err) };
}).finally(() => {
  sheetPushPromise = null;
  if (sheetPushRequested) void pushSavedChangesToSheet(rowNumber);
});
}
return sheetPushPromise;
}

async function saveLeadContactEdits(rowNumber) {
const email = String($('leadEmailInput') ? $('leadEmailInput').value : (state.lead && state.lead.email) || '').trim();
const personOnCall = String($('personOnCallInput') ? $('personOnCallInput').value : (state.lead && state.lead.personOnCall) || '').trim();
const result = await serverCall('smartDialerSaveLeadContactDetails', rowNumber, email, personOnCall, state.phoneNumberColors || {});
state.phoneNumberColors = Object.assign({}, result.phoneNumberColors || {});
state.contactDirty = false;
if (state.lead && Number(state.lead.rowNumber) === Number(rowNumber)) {
state.lead.email = email;
state.lead.personOnCall = personOnCall;
state.lead.phoneNumberColors = Object.assign({}, state.phoneNumberColors);
}
if ($('contactEditStatus')) $('contactEditStatus').textContent = 'Saved · syncing Google Sheet…';
void pushSavedChangesToSheet(rowNumber);
updateButtons();
return result;
}
async function saveCurrentLeadChanges() {
if (!state.lead || state.busy || state.callStarted || !state.contactDirty) return;
setBusy(true);
try {
await saveLeadContactEdits(state.lead.rowNumber);
toast('Lead details and phone colours saved. Google Sheets sync started.');
} catch (err) {
if ($('contactEditStatus')) $('contactEditStatus').textContent = 'Save failed: ' + (err.message || 'Unknown error');
toast(err.message || 'Could not save lead changes.');
} finally {
setBusy(false);
updateButtons();
}
}
function updateCallRouteStatus() {
const el = $("callRouteStatus");
if (!el) return;
const option = (state.lead && Array.isArray(state.lead.phoneOptions) ? state.lead.phoneOptions : [])
.find(item => String(item.number || "").trim() === state.selectedLeadPhone);
const from = state.selectedCallerId || "Choose an outbound line";
const to = option ? (option.normalized || option.number) : "Choose a lead line";
el.textContent = "Exact route · From " + from + " → To " + to;
}
function renderCallerIdSelect() {
const select = $("callerIdSelect");
const status = $("callerIdStatus");
if (!select) return;
select.innerHTML = "";
if (state.callerIdsLoading) {
const option = document.createElement("option");
option.value = "";
option.textContent = "Loading your MightyCall numbers…";
select.appendChild(option);
} else if (!state.callerIds.length) {
const option = document.createElement("option");
option.value = "";
option.textContent = "No numbers assigned to you yet";
select.appendChild(option);
} else {
if (!state.selectedCallerId) {
const placeholder = document.createElement("option");
placeholder.value = "";
placeholder.textContent = "Select outbound line";
placeholder.disabled = true;
placeholder.selected = true;
select.appendChild(placeholder);
}
state.callerIds.forEach(item => {
const option = document.createElement("option");
option.value = item.number;
let label = item.label ? item.label + " — " + item.number : item.number;
if (item.isPrimary) label += " · Primary";
if (!item.canCall) label += " · Not enabled for outbound";
option.textContent = label;
option.disabled = !item.canCall;
select.appendChild(option);
});
select.value = state.selectedCallerId || "";
}
const available = state.callerIds.filter(item => item.canCall).length;
if (status) {
if (state.callerIdsLoading) status.textContent = "Loading available outbound caller IDs…";
else if (!state.callerIds.length) status.textContent = state.callerIdError || "No caller IDs are assigned to this profile yet. Contact your supervisor.";
else if (!available) status.textContent = "Numbers found, but none are currently enabled for outbound calling.";
else if (!state.selectedCallerId) status.textContent = "Choose the exact outbound caller-ID line before dialing.";
else status.textContent = available + " outbound number" + (available === 1 ? "" : "s") + " available. Selection is saved automatically.";
}
updateCallRouteStatus();
updateButtons();
}
async function loadCallerIds() {
state.callerIdsLoading = true;
renderCallerIdSelect();
state.callerIdError = '';
try {
const result = await serverCall("smartDialerGetCallerIds");
if (!result || !Array.isArray(result.numbers)) {
throw new Error("MightyCall returned an unexpected caller-ID list.");
}
state.callerIds = result.numbers;
if (!state.callerIds.length && result.message) throw new Error(result.message);
const available = state.callerIds.filter(item => item.canCall);
const selected = String(result.selectedNumber || "");
state.selectedCallerId = available.some(item => item.number === selected)
? selected
: (available.find(item => item.isPrimary) ? available.find(item => item.isPrimary).number : "");
if (!available.length) throw new Error("No enabled outbound caller ID is available in your MightyCall account.");
renderCallerIdSelect();
} catch (err) {
state.callerIds = [];
state.selectedCallerId = "";
state.callerIdError = err.message || "Could not load caller IDs.";
renderCallerIdSelect();
toast("Caller ID loading failed: " + state.callerIdError);
} finally {
state.callerIdsLoading = false;
renderCallerIdSelect();
}
}
async function changeCallerId() {
const select = $("callerIdSelect");
if (!select || state.busy || state.callStarted || state.pendingDisposition || state.aiSummaryPendingSave) {
renderCallerIdSelect();
return;
}
const requested = String(select.value || "");
if (!requested) {
renderCallerIdSelect();
return;
}
const previous = state.selectedCallerId;
setBusy(true);
if ($("callerIdStatus")) $("callerIdStatus").textContent = "Saving selected caller ID…";
try {
const result = await serverCall("smartDialerSetCallerId", requested);
state.selectedCallerId = String(result.selectedNumber || requested);
renderCallerIdSelect();
toast("Next call will use " + state.selectedCallerId + ".");
} catch (err) {
state.selectedCallerId = previous;
renderCallerIdSelect();
toast(err.message || "Could not save caller ID selection.");
} finally {
setBusy(false);
renderCallerIdSelect();
}
}
function setLeadCallMessage(message, active = false) {
const msg = $("leadCallMessage");
const dot = $("callDot");
if (msg) msg.textContent = message;
if (dot) dot.className = "dot" + (active ? " green" : "");
}
async function checkExtension() {
if (state.extensionChecking) return;
state.extensionChecking = true;
const pill = $("extensionPill");
pill.textContent = "Checking extension bridge…";
pill.className = "pill warn";
try {
const response = await extensionCall("CHECK_EXTENSION");
state.extensionDetected = Boolean(response && response.bridgeReached);
state.extensionVersion = response && response.extensionVersion
? String(response.extensionVersion)
: "";
state.mightyCallTabFound = Boolean(response && response.mightyCallTabFound);
state.extReady = Boolean(response && response.ok && response.paired && state.mightyCallTabFound && response.webPhoneReady !== false);
if (!state.extensionDetected) {
pill.textContent = "Extension response invalid";
pill.title = (response && response.error) || "The extension replied without bridge confirmation.";
pill.className = "pill warn";
$("queueStatus").textContent = pill.title;
} else if (!response.ok) {
const detail = response.error || "The extension bridge is present, but its service worker did not complete the check.";
pill.textContent = "Bridge found · Worker error";
pill.title = detail;
pill.className = "pill warn";
$("queueStatus").textContent = detail;
} else if (!response.paired) {
pill.textContent = "Extension detected · Pair dashboard";
pill.title = "Click the Elvin extension icon on this dashboard tab and choose Pair this dashboard, then reload.";
pill.className = "pill warn";
$("queueStatus").textContent = pill.title;
} else if (!state.mightyCallTabFound) {
pill.textContent = "Extension v" + (state.extensionVersion || "loaded") + " detected · Open MightyCall";
pill.title = "The extension bridge and service worker responded. No MightyCall tab was found in this Chrome profile.";
pill.className = "pill warn";
$("queueStatus").textContent = pill.title;
} else if (response.webPhoneReady === false) {
const phoneStatus = response.webPhone && response.webPhone.phoneStatus || "unknown";
const userStatus = response.webPhone && response.webPhone.userStatus || "unknown";
pill.textContent = "MightyCall WebPhone not ready";
pill.title = "WebPhone status: " + phoneStatus + ". Set the WebPhone to Ready/Registered and make sure the account is permitted to place outbound calls.";
pill.className = "pill warn";
$("queueStatus").textContent = pill.title;
} else if (response.webPhoneReady === true) {
pill.textContent = response.webPhone && response.webPhone.userStatus === "dnd"
? "WebPhone ready · DND (outbound allowed)"
: "Extension v" + (state.extensionVersion || "loaded") + " + WebPhone ready";
pill.title = "MightyCall WebPhone is registered. DND affects incoming routing, not outbound calling.";
pill.className = "pill ok";
} else {
pill.textContent = "Extension v" + (state.extensionVersion || "loaded") + " + MightyCall tab · phone unverified";
pill.title = "The tab is open, but the WebPhone SDK did not expose its status. The dashboard cannot confirm that the agent line can ring.";
pill.className = "pill warn";
}
updateButtons();
} catch (err) {
state.extensionDetected = false;
state.mightyCallTabFound = false;
state.extReady = false;
pill.textContent = "Extension bridge not responding";
pill.title = err.message;
pill.className = "pill warn";
$("queueStatus").textContent = err.message;
updateButtons();
} finally {
state.extensionChecking = false;
}
}
async function loadState(afterRow = 0) {
try {
const data = await serverCall("smartDialerGetState", afterRow, state.queueMode);
state.undoActionAvailable = Boolean(data.undoAvailable);
refreshStats(data);
$("sheetPill").textContent = "Database connected";
$("sheetPill").className = "pill ok";
renderLead(data.currentLead);
renderQueue(data.leads || []);
const modeLabel = state.queueMode === "voicemail" ? "Voicemail Dialing" : "New Dialing";
$("queueStatus").textContent = data.totalLeads
? modeLabel + " queue ready — review the lead and press Dial manually."
: state.queueMode === "voicemail"
? "No leads have a Lead Status containing Voicemail / Voice Mail."
: "No leads with a blank Lead Status are available. Add new leads or switch to Voicemail Dialing.";
updateButtons();
return true;
} catch (err) {
$("sheetPill").textContent = "Database error";
$("sheetPill").className = "pill warn";
toast(err.message);
return false;
}
}
function renderQueue(leads) {
// Backend already filters this list by the active queue mode and current
// sheet position. Cache the compact preview so selecting a preview row can
// advance the visible list without another server round trip.
state.queuePreview = Array.isArray(leads) ? leads.slice() : [];
const activeRow = state.lead ? Number(state.lead.rowNumber) : 0;
const eligible = state.queuePreview.filter(lead => lead && lead.phoneNumber && Number(lead.rowNumber) !== activeRow);
$("queueList").innerHTML = eligible.slice(0, 3).map(lead => `
<div class="queue-item" data-row="${Number(lead.rowNumber)}">
<strong>${esc(lead.companyName || "Unnamed company")}</strong>
<span>${esc(lead.status || "Blank status")}${lead.status ? " · " : ""}${esc(lead.contactName || "")}${lead.contactName ? " · " : ""}${esc(lead.phoneNumber)}</span>
</div>`).join("") || '<div class="small">No eligible leads in this mode.</div>';
$("queueList").querySelectorAll("[data-row]").forEach(el => {
el.addEventListener("click", () => selectLead(Number(el.dataset.row)));
});
}
async function changeQueueMode(mode) {
const nextMode = mode === "voicemail" ? "voicemail" : "new";
if (nextMode === state.queueMode) return;
if (state.busy || state.callStarted || state.callEnded || state.pendingDisposition || state.aiSummaryPendingSave || state.transcriptStopping) {
toast("Finish and save the current call before switching lead queues.");
return;
}
setBusy(true);
const oldMode = state.queueMode;
try {
// Preserve any edits made to the current lead before switching the queue.
if (state.lead && state.contactDirty) {
await saveLeadContactEdits(state.lead.rowNumber);
}
if (state.lead && state.notesDirty) await flushPendingNotes();
state.queueMode = nextMode;
state.skippedRows = [];
const loaded = await loadState(0);
if (!loaded) {
state.queueMode = oldMode;
await loadState(0);
return;
}
toast("Switched to " + (nextMode === "voicemail" ? "Voicemail Dialing" : "New Dialing") + ". No call was placed.");
} catch (err) {
state.queueMode = oldMode;
toast(err.message || "Could not switch lead queue.");
updateButtons();
} finally {
setBusy(false);
updateButtons();
}
}
async function selectLead(row) {
if (state.callStarted || state.callEnded || state.pendingDisposition || state.aiSummaryPendingSave) {
toast("Finish saving this call or use Next before opening another lead.");
return;
}
try {
if (state.lead && state.contactDirty) await saveLeadContactEdits(state.lead.rowNumber);
if (state.lead && state.notesDirty) await flushPendingNotes();
const lead = await serverCall("smartDialerGetLead", row, state.queueMode);
const previewIndex = state.queuePreview.findIndex(item => Number(item.rowNumber) === Number(row));
if (previewIndex >= 0) state.queuePreview = state.queuePreview.slice(previewIndex + 1);
renderLead(lead);
renderQueue(state.queuePreview);
if (Number(row) === Number(state.correctedOutcomeRow)) {
state.callEnded = true;
state.transcriptText = String(lead.notes || '').trim();
state.previousNotesBeforeTranscript = String(lead.notes || '');
const message = $("leadCallMessage");
if (message) message.textContent = "Previous outcome was undone. Choose the corrected outcome and save — no redial is needed.";
const aiStatus = $("aiStatus");
if (aiStatus) aiStatus.textContent = "This lead is ready for a corrected outcome. The previous call was already completed.";
}
setCallPill(Number(row) === Number(state.correctedOutcomeRow) ? "Ready to correct outcome" : "Lead selected", Number(row) === Number(state.correctedOutcomeRow) ? "warn" : "ok");
updateButtons();
} catch (err) {
toast(err.message);
}
}
async function dialCurrentLead() {
if (!state.lead || state.busy || state.callStarted || state.pendingDisposition ||
state.aiSummaryPendingSave || state.transcriptStopping) return;
const continuingSameLead = Boolean(state.callEnded);
const previousLeadNotes = continuingSameLead
? String($("notes").value || state.transcriptText || "").trim()
: "";
await checkExtension();
if (!state.extReady) {
toast("MightyCall WebPhone is offline, inactive, or busy. Set WebPhone to Ready/Registered and retry. DND does not block outbound calls.");
return;
}
setBusy(true);
state.captureLeadAudio = false;
if (state.lead && Number(state.lead.rowNumber) === Number(state.correctedOutcomeRow)) state.correctedOutcomeRow = null;
state.aiSummaryPendingSave = false;
state.descriptionOutcome = "";
setCallPill("Starting call…", "warn");
if (state.transcriptActive) $("aiStatus").textContent = "Daily Deepgram session is running. Audio will be attached to this lead after Answer.";
try {
if (!state.selectedLeadPhone) throw new Error('Select a Company Number or Owner Number before dialing.');
if (state.contactDirty) await saveLeadContactEdits(state.lead.rowNumber);
if (state.notesDirty) await flushPendingNotes();
const result = await serverCall("smartDialerStartCall", state.lead.rowNumber, state.selectedCallerId, state.selectedLeadPhone, state.queueMode);
// Start a fresh transcript only for the first number. Later calls on this same
// lead append to the existing notes instead of overwriting an earlier call.
if (continuingSameLead) {
state.transcriptText = previousLeadNotes
? previousLeadNotes + "\n\n[Additional call to " + state.selectedLeadPhone + "]\n"
: "";
} else {
state.transcriptText = "";
$("notes").value = "";
}
state.transcriptInterim = "";
state.notesDirty = Boolean(state.transcriptText.trim());
state.callStarted = true;
state.callEnded = false;
if (state.transcriptText.trim()) renderLiveTranscript();
state.agentAccepted = false;
state.lastEvent = "CALL_REQUESTED";
setCallPill("Waiting for agent connection", "warn");
setLeadCallMessage("Request accepted for From " + (result.fromNumber || state.selectedCallerId) + " to " + (result.toNumber || state.selectedLeadPhone) + ". Waiting for MightyCall to confirm the agent line. No connection is assumed yet.", true);
updateButtons();

toast(result.message || "MightyCall accepted the request. Waiting for agent connection confirmation.");
} catch (err) {
setCallPill("Call not started", "warn");
setLeadCallMessage("Call did not start. Check the MightyCall connection and caller ID.");
updateButtons();
toast(err.message);
} finally {
setBusy(false);
}
}
async function answerCall() {
if (!state.callStarted || state.agentAccepted || state.busy) return;
setBusy(true);
try {
const result = await extensionCall("ANSWER_COORDS");
if (!result || !result.ok) throw new Error(result && result.error ? result.error : "Answer click failed.");
state.agentAccepted = true;
state.captureLeadAudio = Boolean(state.transcriptActive);
setCallPill("Call connected", "ok");
setLeadCallMessage("Call answered. " + (state.transcriptActive ? "Deepgram is capturing this call." : "Start the daily transcript session from the top bar when ready."), true);
if ($("transcriptStatus")) $("transcriptStatus").textContent = state.transcriptActive ? "Deepgram running · capturing this call" : "Transcript off";
if (state.transcriptActive) $("aiStatus").textContent = "Capturing audio for this answered call.";

updateButtons();
toast("Answer command sent once. You can now start the live transcript after required consent.");
} catch (err) {
toast(err.message);
} finally {
setBusy(false);
}
}
async function hangUpOnly() {
if (!state.callStarted || state.busy) return;
setBusy(true);
try {
const result = await extensionCall("HANGUP_COORDS");
if (!result || !result.ok) throw new Error(result && result.error ? result.error : "Could not send Hang Up to MightyCall.");
await serverCall("smartDialerEndCall", state.lead.rowNumber);
await markCallEnded();
toast("Call ended. You can choose another number on this lead or press Next when finished.");
} catch (err) {
toast(err.message);
} finally {
setBusy(false);
updateButtons();
}
}
async function finishCallFromLead() {
if (!state.lead || !state.callStarted || state.busy) return;
setBusy(true);
try {
await flushPendingNotes();
await serverCall("smartDialerEndCall", state.lead.rowNumber);
await markCallEnded("You confirmed the client disconnected. Dashboard controls are ready.");
// markCallEnded folds in the final transcript tail; persist that final text before unlocking the card.
await flushPendingNotes();
toast("Call finished. You can update colours, notes, or choose the next action.");
} catch (err) {
toast(err.message || "Could not mark this call as finished.");
} finally {
setBusy(false);
updateButtons();
}
}
async function saveNotes(showMessage = true) {
if (!state.lead) return;
clearTimeout(state.noteTimer);
try {
await serverCall("smartDialerSaveNotes", state.lead.rowNumber, $("notes").value);
void pushSavedChangesToSheet(state.lead.rowNumber);
state.aiSummaryPendingSave = false;
state.notesDirty = false;
$("noteStatus").textContent = "Saved";
$("aiStatus").textContent = "Notes saved to this lead's Notes cell.";
if (showMessage) toast("Notes saved.");
} catch (err) {
$("noteStatus").textContent = "Save failed";
toast(err.message);
throw err;
}
}
function scheduleNotesSave() {
if (!state.lead) return;
state.notesDirty = true;
updateButtons();
if (state.transcriptActive || state.aiSummaryPendingSave || (state.callEnded && state.transcriptText.trim())) {
$("noteStatus").textContent = "Unsaved call notes";
return;
}
$("noteStatus").textContent = "Saving…";
clearTimeout(state.noteTimer);
state.noteTimer = setTimeout(() => saveNotes(false).catch(() => {}), 700);
}
async function flushPendingNotes() {
if (!state.lead || !state.notesDirty) return;
clearTimeout(state.noteTimer);
state.noteTimer = null;
await saveNotes(false);
}
async function saveSelectedOutcomeAndNext() {
if (!state.lead || state.busy || !state.pendingDisposition) return;
setBusy(true);
const oldLead = state.lead;
const disposition = state.pendingDisposition;
try {
if (state.callStarted) {
const ended = await extensionCall("HANGUP_COORDS");
if (!ended || !ended.ok) throw new Error(ended && ended.error ? ended.error : "MightyCall Hang Up was not confirmed. The lead was not changed.");
await markCallEnded();
}
if (!state.callEnded) throw new Error("Use a disposition only after the call has ended or after it is sent to voicemail.");
clearTimeout(state.noteTimer);
state.noteTimer = null;
const transcriptToSave = state.notesDirty
? String($("notes").value || "").trim()
: (String(state.transcriptText || "").trim() || null);
if ($("queueStatus")) $("queueStatus").textContent = "Saving outcome and preparing the next lead…";
const excludedForPass = Array.from(new Set((state.skippedRows || []).map(Number).concat([Number(oldLead.rowNumber)])));
const dispositionResult = await serverCall(
"smartDialerSetDisposition",
oldLead.rowNumber,
disposition,
String($("leadEmailInput") ? $("leadEmailInput").value : oldLead.email || "").trim(),
String($("personOnCallInput") ? $("personOnCallInput").value : oldLead.personOnCall || "").trim(),
state.phoneNumberColors || {},
transcriptToSave || null,
state.queueMode,
excludedForPass
);
void pushSavedChangesToSheet(oldLead.rowNumber);
state.contactDirty = false;
state.notesDirty = false;
if (state.lead && Number(state.lead.rowNumber) === Number(oldLead.rowNumber)) {
state.lead.email = dispositionResult.email || "";
state.lead.personOnCall = dispositionResult.personOnCall || "";
state.lead.phoneNumberColors = Object.assign({}, dispositionResult.phoneNumberColors || {});
}
if (Number(state.correctedOutcomeRow) === Number(oldLead.rowNumber)) state.correctedOutcomeRow = null;
// In Voicemail Dialing the saved outcome still matches this queue; exclude
// the current row so it is not immediately shown again in the same pass.
state.skippedRows = [];
state.captureLeadAudio = false;
state.undoActionAvailable = Boolean(dispositionResult.undoAvailable);
setCallPill(disposition, "ok");
refreshStats(dispositionResult);
renderLead(dispositionResult.nextLead || null);
renderQueue(dispositionResult.leads || []);
if (!dispositionResult.nextLead) {
toast(disposition + " saved. No more eligible leads remain.");
$("queueStatus").textContent = "Campaign queue completed.";
return;
}
$("queueStatus").textContent = "Next lead ready. Press Dial when you're ready.";
toast(disposition + " saved. Next lead is ready — press Dial manually.");
} catch (err) {
toast(err.message || "Could not save lead outcome.");
} finally {
setBusy(false);
updateButtons();
}
}
async function moveToNextLead() {
if (!state.lead || state.busy || state.callStarted || state.aiSummaryPendingSave || state.pendingDisposition) return;
clearTimeout(state.noteTimer);
state.noteTimer = null;
state.queueAdvancing = true;
setBusy(true);
const oldLead = state.lead;
const excludedForPass = Array.from(new Set((state.skippedRows || []).map(Number).concat([Number(oldLead.rowNumber)])));
const email = String($("leadEmailInput") ? $("leadEmailInput").value : oldLead.email || "").trim();
const personOnCall = String($("personOnCallInput") ? $("personOnCallInput").value : oldLead.personOnCall || "").trim();
const noteText = String($("notes").value || "");
try {
if ($("queueStatus")) $("queueStatus").textContent = "Saving edits and loading next lead…";
const result = await serverCall(
"smartDialerAdvanceQueue",
oldLead.rowNumber,
email,
personOnCall,
state.phoneNumberColors || {},
noteText,
state.contactDirty,
state.notesDirty,
state.queueMode,
excludedForPass
);
state.skippedRows = [];
if (result.contactSaved || result.noteSaved) void pushSavedChangesToSheet(oldLead.rowNumber);
if (result.contactSaved) state.contactDirty = false;
if (result.noteSaved) {
state.notesDirty = false;
state.aiSummaryPendingSave = false;
if ($("noteStatus")) $("noteStatus").textContent = "Saved";
}
if (result.contactSaved && $("contactEditStatus")) $("contactEditStatus").textContent = "Details saved.";
refreshStats(result);
renderLead(result.currentLead || null);
renderQueue(result.leads || []);
if (!result.currentLead) {
toast("No other eligible leads are available in this pass.");
$("queueStatus").textContent = "No more leads in the current pass. Refresh to start another pass.";
return;
}
$("queueStatus").textContent = "Next lead ready. Press Dial when you're ready.";
toast("Next lead loaded. No status changed and no call was placed.");
} catch (err) {
toast(err.message || "Could not load the next lead.");
} finally {
state.queueAdvancing = false;
setBusy(false);
updateButtons();
}
}
async function importMyLeads() {
if (state.importing || state.busy) return;
state.importing = true;
const button = $("importLeadsBtn");
button.disabled = true;
button.classList.add("is-loading");
try {
const result = await serverCall("smartDialerImportMyLeads");
// Keep an active call/review card intact; otherwise reload from the current row so changed statuses take effect.
if (state.callStarted || state.callEnded) await refreshStatsOnly();
else await loadState(state.lead ? Number(state.lead.rowNumber) - 1 : 0);
const imported = Number(result.imported) || 0;
const updated = Number(result.updated) || 0;
const matched = Number(result.matched) || 0;
const archived = Number(result.archived) || 0;
const changes = [];
if (imported) changes.push(imported + " new lead" + (imported === 1 ? "" : "s") + " imported");
if (updated) changes.push(updated + " existing lead" + (updated === 1 ? "" : "s") + " updated from Sheets");
if (matched) changes.push(matched + " cleared Lead ID" + (matched === 1 ? " restored" : "s restored"));
if (archived) changes.push(archived + " removed duplicate/old row" + (archived === 1 ? " archived" : "s archived"));
if (result.busy) changes.push("Sheet sync is already running; try refresh again shortly");
toast(changes.length ? changes.join(" · ") : "Your Google Sheet is already up to date.");
} catch (err) {
toast(err.message || "Could not import leads.");
} finally {
state.importing = false;
button.disabled = false;
button.classList.remove("is-loading");
updateButtons();
}
}
async function undoLastAction() {
if (state.busy || state.aiSummaryPendingSave) return;
// If an outcome was only selected but not saved yet, Undo simply cancels that pending choice.
if (state.pendingDisposition) {
state.pendingDisposition = "";
const message = $("leadCallMessage");
if (message) message.textContent = "Pending outcome selection cancelled. Choose the correct outcome.";
setCallPill("Outcome selection cleared", "warn");
updateButtons();
toast("Pending outcome cancelled. Nothing was saved.");
return;
}
if (!state.undoActionAvailable || state.callStarted) return;
setBusy(true);
try {
// Undo the saved outcome and immediately bring that exact lead into the main
// lead card so the agent can correct it without searching the queue or redialing.
const result = await serverCall("smartDialerUndoLastAction");
if (!result || !result.success || !result.rowNumber || !result.lead) {
throw new Error("The server did not return the restored lead after Undo.");
}
const undoneRow = Number(result.rowNumber);
state.undoActionAvailable = false;
state.correctedOutcomeRow = undoneRow;
state.skippedRows = state.skippedRows.filter(row => Number(row) !== undoneRow);
// Always show the undone lead as the active lead at the top of the dashboard.
// It is marked call-ended so the corrected outcome can be saved without redialing.
renderLead(result.lead);
state.callEnded = true;
state.transcriptText = String(result.lead.notes || '').trim();
state.previousNotesBeforeTranscript = String(result.lead.notes || '');
setCallPill("Ready to correct outcome", "warn");
const message = $("leadCallMessage");
if (message) message.textContent = "Last action undone. This lead is now open above. Choose the correct outcome and save — no redial is needed.";
const aiStatus = $("aiStatus");
if (aiStatus) aiStatus.textContent = state.transcriptText.length >= 20
? "Saved transcript retained. Choose the correct outcome or generate a new description."
: "Previous outcome restored. Choose the correct outcome and save it.";
// Refresh the queue counters/list after the main lead has been switched to
// the restored record. The current lead is hidden from the upcoming list.
let queueRefreshed = true;
try { await refreshStatsOnly(); } catch (refreshError) { queueRefreshed = false; }
const company = result.companyName ? " (" + result.companyName + ")" : "";
const status = result.restoredStatus || "Blank";
toast("Undid " + (result.action || "last action") + company + ". Restored status: " + status + ". The corrected lead is now open on the dashboard; choose the right outcome without redialing.");
updateButtons();
} catch (err) {
toast(err.message || "Could not undo the last saved action.");
} finally {
setBusy(false);
updateButtons();
}
}
async function refreshStatsOnly() {
const currentRow = state.lead ? state.lead.rowNumber : 0;
const data = await serverCall("smartDialerGetState", currentRow, state.queueMode);
state.undoActionAvailable = Boolean(data.undoAvailable);
refreshStats(data);
renderQueue(data.leads || []);
}

// Pick up leads imported from Google Sheets without replacing the lead currently on screen.
const QUEUE_AUTO_REFRESH_MS = 5000;
function canAutoRefreshQueue() {
// This refresh only updates stats and the upcoming queue; it never replaces the active lead.
return Boolean(state.userProfile) && document.visibilityState === "visible" &&
!state.busy && !state.callStarted && !state.queueAdvancing && !state.importing && !state.transcriptStopping;
}
async function refreshQueueAutomatically() {
if (!canAutoRefreshQueue() || state.queueRefreshInFlight) return;
state.queueRefreshInFlight = true;
try {
if (!state.lead) {
await loadState(0);
return;
}
const currentRow = Number(state.lead.rowNumber);
const data = await serverCall("smartDialerGetState", currentRow, state.queueMode);
// A call or lead switch may have started while the request was in flight. Do not repaint then.
if (!canAutoRefreshQueue() || !state.lead || Number(state.lead.rowNumber) !== currentRow) return;
state.undoActionAvailable = Boolean(data.undoAvailable);
refreshStats(data);
renderQueue(data.leads || []);
} catch (err) {
console.warn("Automatic lead queue refresh failed:", err.message || err);
} finally {
state.queueRefreshInFlight = false;
}
}
function startQueueAutoRefresh() {
if (state.queueRefreshTimer) clearInterval(state.queueRefreshTimer);
void refreshQueueAutomatically();
state.queueRefreshTimer = setInterval(() => { void refreshQueueAutomatically(); }, QUEUE_AUTO_REFRESH_MS);
}
function stopQueueAutoRefresh() {
if (state.queueRefreshTimer) clearInterval(state.queueRefreshTimer);
state.queueRefreshTimer = null;
}

async function markCallEnded(completionMessage = "You ended this call from the dashboard. Mark this number's colour, select another number, or press Next when this lead is complete.") {
if (!state.lead || (!state.callStarted && state.callEnded)) return;
// Allow a short tail for Deepgram to return the final utterance, without stopping the day-long stream.
if (state.transcriptActive && state.captureLeadAudio) {
await new Promise(resolve => setTimeout(resolve, 900));
}
state.captureLeadAudio = false;
if (state.transcriptInterim) {
state.transcriptText = (state.transcriptText ? state.transcriptText + " " : "") + state.transcriptInterim;
state.transcriptInterim = "";
}
if (state.transcriptText.trim()) renderLiveTranscript();
state.callStarted = false;
state.callEnded = true;
state.agentAccepted = false;

void pushSavedChangesToSheet(state.lead.rowNumber);
setCallPill("Call ended", "ok");
setLeadCallMessage(completionMessage);
if ($("transcriptStatus")) {
$("transcriptStatus").textContent = state.transcriptActive
? "Deepgram running · waiting for next call"
: "Stopped";
}
if ($("aiStatus")) $("aiStatus").textContent = state.transcriptText.trim().length >= 20
? "Transcript ready. Select an outcome, generate the CRM description, then save it."
: "No transcript captured. Voicemail/Wrong Number can still be recorded, or add a manual note.";
updateButtons();
}
function downsampleFloat32(input, inputRate, outputRate) {
if (inputRate === outputRate) return input;
const ratio = inputRate / outputRate;
const length = Math.max(1, Math.floor(input.length / ratio));
const output = new Float32Array(length);
if (inputRate < outputRate) {
// Linear interpolation for an unusually low browser audio-context sample rate.
for (let i = 0; i < length; i++) {
const position = i * ratio;
const left = Math.floor(position);
const right = Math.min(left + 1, input.length - 1);
const fraction = position - left;
output[i] = (input[left] || 0) * (1 - fraction) + (input[right] || 0) * fraction;
}
return output;
}
for (let i = 0; i < length; i++) {
const start = Math.floor(i * ratio);
const end = Math.min(Math.floor((i + 1) * ratio), input.length);
let sum = 0;
for (let j = start; j < end; j++) sum += input[j];
output[i] = end > start ? sum / (end - start) : input[start] || 0;
}
return output;
}
function floatToPcm16(floatData) {
const pcm = new Int16Array(floatData.length);
for (let i = 0; i < floatData.length; i++) {
const sample = Math.max(-1, Math.min(1, floatData[i]));
pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
}
return pcm;
}
function renderLiveTranscript() {
const text = state.transcriptText + (state.transcriptInterim ? (state.transcriptText ? " " : "") + state.transcriptInterim : "");
if ($("notes").value !== text) state.notesDirty = true;
$("notes").value = text;
$("noteStatus").textContent = state.transcriptActive ? "Live transcript updating…" : "Transcript ready — generate description.";
}
async function startLiveTranscription() {
if (state.transcriptActive || state.transcriptPrepared || state.busy) return;
if (!state.extReady) {
await checkExtension();
if (!state.extReady) {
toast("Pair the dashboard and open MightyCall before starting transcription.");
return;
}
}
setBusy(true);
$("transcriptStatus").textContent = "Preparing Deepgram…";
$("aiStatus").textContent = "Requesting a short-lived Deepgram token for today's audio session…";
try {
const tokenResult = await serverCall("smartDialerCreateDeepgramToken");
if (!tokenResult || !tokenResult.accessToken) throw new Error("Apps Script did not return a Deepgram access token.");
const prepared = await extensionCall("PREPARE_TRANSCRIPTION", {
accessToken: tokenResult.accessToken,
leadRow: state.lead ? state.lead.rowNumber : 0,
daySession: true
});
if (!prepared || !prepared.ok) throw new Error(prepared && prepared.error ? prepared.error : "The Chrome extension could not prepare transcription.");
state.transcriptPrepared = true;
state.transcriptText = "";
state.transcriptInterim = "";
state.transcriptActive = false;
state.captureLeadAudio = false;
state.aiSummaryPendingSave = false;
state.descriptionOutcome = "";
$("notes").value = "";
$("transcriptStatus").textContent = "Ready · activate on MightyCall tab";
$("aiStatus").textContent = "Deepgram is ready. Switch to MightyCall and click the Elvin extension icon once. Keep that tab open for the day; use Stop only when you finish work.";
toast("Deepgram prepared. Activate the recorder once from the MightyCall tab.");
} catch (err) {
state.transcriptPrepared = false;
$("transcriptStatus").textContent = "Not started";
$("aiStatus").textContent = err.message || "Could not prepare transcription.";
toast(err.message || "Could not prepare transcription.");
} finally {
setBusy(false);
updateButtons();
}
}
async function stopLiveTranscription(callEnded) {
if (state.transcriptStopping) return;
const wasActive = state.transcriptActive;
const wasPrepared = state.transcriptPrepared;
state.transcriptStopping = true;
state.transcriptActive = false;
state.transcriptPrepared = false;
state.captureLeadAudio = false;
if (wasActive || wasPrepared) {
try {
const result = await extensionCall("STOP_TRANSCRIPTION");
if (result && result.ok === false && result.code !== "TRANSCRIPTION_NOT_RUNNING") {
console.warn("Transcription stop notice:", result.error || result.code);
}
} catch (err) {
console.warn("Could not send transcription stop command:", err.message);
}
}
if (state.transcriptInterim) {
state.transcriptText = (state.transcriptText ? state.transcriptText + " " : "") + state.transcriptInterim;
state.transcriptInterim = "";
}
if (state.transcriptText.trim()) {
renderLiveTranscript();
} else if (state.previousNotesBeforeTranscript && $("notes")) {
$("notes").value = state.previousNotesBeforeTranscript;
}
if ($("transcriptStatus")) $("transcriptStatus").textContent = callEnded ? "Stopped · call ended" : "Stopped";
if (callEnded && state.transcriptText.trim().length >= 20) {
$("aiStatus").textContent = "Transcript complete. Generate the CRM description, review it, then save.";
} else if (callEnded) {
$("aiStatus").textContent = "Call ended. No transcript was captured; add a note manually if needed.";
} else if (wasActive && state.callStarted) {
$("aiStatus").textContent = "Transcription stopped. You can start it again while the call is active.";
}
state.transcriptStopping = false;
updateButtons();
}
async function generateCallDescription() {
if (!state.lead || state.callStarted || state.busy) return;
const source = getDescriptionSource();
if (source.length < 20) {
toast("Add at least 20 characters of call notes or capture a transcript before generating.");
return;
}
setBusy(true);
$("aiStatus").textContent = "Groq is creating the CRM description…";
try {
// Save the representative's rough notes first so the original source remains in the lead Notes cell.
await flushPendingNotes();
const result = await serverCall("smartDialerGenerateCallDescription", source, state.descriptionOutcome);
if (!result || !result.description) throw new Error("Groq did not return a description.");
$("notes").value = result.description;
state.notesDirty = false;
state.aiSummaryPendingSave = true;
$("noteStatus").textContent = "Description generated — not saved yet.";
$("aiStatus").textContent = "Generated with " + (result.model || "Groq") + ". Review or edit it, then save.";
toast("Description generated. Review it and save it.");
} catch (err) {
$("aiStatus").textContent = err.message || "Groq could not generate the description.";
toast(err.message || "Groq summary failed.");
} finally {
setBusy(false);
updateButtons();
}
}
async function saveDescriptionToSheet() {
if (!state.lead || state.callStarted || !state.aiSummaryPendingSave || state.busy) return;
clearTimeout(state.noteTimer);
state.noteTimer = null;
setBusy(true);
const oldLead = state.lead;
try {
const description = String($("notes").value || "").trim();
if (!description) throw new Error("The generated description is empty.");

if (!state.descriptionOutcome) {
await serverCall("smartDialerSaveNotes", oldLead.rowNumber, description);
void pushSavedChangesToSheet(oldLead.rowNumber);
state.notesDirty = false;
state.aiSummaryPendingSave = false;
$("noteStatus").textContent = "Professional description saved.";
$("aiStatus").textContent = "Description saved to this lead's Notes cell. No outcome was selected, so the lead stays here.";
toast("Description saved. This lead was not advanced.");
return;
}

const result = await serverCall(
"smartDialerSaveDescriptionAndOutcome",
oldLead.rowNumber,
state.descriptionOutcome,
description,
String(state.transcriptText || "").trim(),
String($("leadEmailInput") ? $("leadEmailInput").value : oldLead.email || "").trim(),
String($("personOnCallInput") ? $("personOnCallInput").value : oldLead.personOnCall || "").trim(),
state.phoneNumberColors || {},
state.queueMode,
Array.from(new Set((state.skippedRows || []).map(Number).concat([Number(oldLead.rowNumber)])))
);
void pushSavedChangesToSheet(oldLead.rowNumber);
state.aiSummaryPendingSave = false;
state.captureLeadAudio = false;
state.skippedRows = [];
if (Number(state.correctedOutcomeRow) === Number(oldLead.rowNumber)) state.correctedOutcomeRow = null;
state.undoActionAvailable = Boolean(result.undoAvailable);
setCallPill(state.descriptionOutcome, "ok");
refreshStats(result);
renderLead(result.nextLead || null);
renderQueue(result.leads || []);
if (!result.nextLead) {
toast(result.message + " No more eligible leads remain.");
$("queueStatus").textContent = "Campaign queue completed.";
} else {
$("queueStatus").textContent = "Next lead ready. Press Dial when you're ready.";
toast(result.message + " Next lead is ready. Press Dial manually.");
}
} catch (err) {
toast(err.message || "Could not save the description.");
} finally {
setBusy(false);
updateButtons();
}
}

async function saveManualNotesAndOutcome() {
if (!state.lead || !state.descriptionOutcome || state.callStarted || state.busy || state.aiSummaryPendingSave) return;
clearTimeout(state.noteTimer);
state.noteTimer = null;
setBusy(true);
const oldLead = state.lead;
const outcome = state.descriptionOutcome;
const manualNotes = String($("notes") ? $("notes").value : "").trim();
const email = String($("leadEmailInput") ? $("leadEmailInput").value : oldLead.email || "").trim();
const personOnCall = String($("personOnCallInput") ? $("personOnCallInput").value : oldLead.personOnCall || "").trim();
try {
const result = await serverCall(
"smartDialerSaveManualNotesAndOutcome",
oldLead.rowNumber,
outcome,
manualNotes,
email,
personOnCall,
state.phoneNumberColors || {}
);
if (!result || !result.success) throw new Error("Manual Notes and Lead Status were not confirmed as saved.");
state.notesDirty = false;
state.contactDirty = false;
state.aiSummaryPendingSave = false;
state.descriptionOutcome = "";
oldLead.leadStatus = outcome;
oldLead.status = outcome;
oldLead.lastCallResult = outcome;
oldLead.notes = manualNotes;
if ($("leadStatus")) $("leadStatus").textContent = outcome;
oldLead.email = email;
oldLead.personOnCall = personOnCall;
oldLead.phoneNumberColors = Object.assign({}, result.phoneNumberColors || state.phoneNumberColors || {});
state.phoneNumberColors = Object.assign({}, oldLead.phoneNumberColors);
state.undoActionAvailable = Boolean(result.undoAvailable);
if (Number(state.correctedOutcomeRow) === Number(oldLead.rowNumber)) state.correctedOutcomeRow = null;
$("noteStatus").textContent = "Manual notes saved.";
$("aiStatus").textContent = "Lead Status and manual Notes saved to the lead. No AI description was generated and the same lead remains open.";
setCallPill(outcome, "ok");
const sync = await pushSavedChangesToSheet(oldLead.rowNumber);
const syncErrors = sync && sync.summary && sync.summary.errors ? sync.summary.errors : {};
const synced = Boolean(sync && sync.success && !sync.busy && !Object.keys(syncErrors).length);
toast(synced
? "Lead Status and manual Notes saved to Google Sheets. No description was generated; this lead remains open."
: "Lead Status and manual Notes saved in the dashboard. Google Sheets sync is pending.");
} catch (err) {
toast(err.message || "Could not save manual Notes and Lead Status.");
} finally {
setBusy(false);
updateButtons();
}
}
// Transcription events are relayed by the Chrome extension from its offscreen audio recorder.
window.addEventListener("message", async (event) => {
if (event.source !== window) return;
const data = event.data;
if (!data || data.channel !== EVENT_CHANNEL || !data.payload) return;
const payload = data.payload;
const type = payload.type || "";
state.lastEvent = type;
if (type === "TRANSCRIPTION_STARTED") {
state.transcriptActive = true;
state.transcriptPrepared = false;
state.captureLeadAudio = Boolean(state.callStarted && state.agentAccepted);
$("transcriptStatus").textContent = state.captureLeadAudio ? "Deepgram running · capturing call" : "Deepgram running · ready for calls";
$("aiStatus").textContent = "Daily audio session is active. Transcript is collected only while an answered call is in progress.";
updateButtons();
toast("Live transcription started.");
return;
}
if (type === "TRANSCRIPT_RESULT") {
if (!state.captureLeadAudio || !state.callStarted || !state.agentAccepted) return;
const phrase = String(payload.transcript || "").trim();
if (!phrase) return;
if (payload.isFinal) {
state.transcriptText = (state.transcriptText ? state.transcriptText + " " : "") + phrase;
state.transcriptInterim = "";
} else {
state.transcriptInterim = phrase;
}
renderLiveTranscript();
updateButtons();
return;
}
if (type === "TRANSCRIPTION_ERROR") {
state.transcriptActive = false;
state.transcriptPrepared = false;
state.captureLeadAudio = false;
$("transcriptStatus").textContent = "Transcription error";
$("aiStatus").textContent = payload.message || "Audio capture or Deepgram connection failed.";
updateButtons();
toast(payload.message || "Transcription failed.");
return;
}
if (type === "TRANSCRIPTION_STOPPED") {
state.transcriptActive = false;
state.transcriptPrepared = false;
state.captureLeadAudio = false;
if (state.transcriptInterim) {
state.transcriptText = (state.transcriptText ? state.transcriptText + " " : "") + state.transcriptInterim;
state.transcriptInterim = "";
}
if (state.transcriptText.trim()) renderLiveTranscript();
$("transcriptStatus").textContent = state.callEnded ? "Stopped · call ended" : "Stopped";
updateButtons();
}
});
function applyTheme(theme, persist = true) {
const chosen = theme === "dark" ? "dark" : "light";
state.theme = chosen;
document.body.dataset.theme = chosen;
const button = $("themeToggleBtn");
if (button) {
const use = button.querySelector("use");
if (use) use.setAttribute("href", "icons.svg#i-" + (chosen === "dark" ? "sun" : "moon"));
button.title = chosen === "dark" ? "Switch to day mode" : "Switch to night mode";
button.setAttribute("aria-label", button.title);
}
if (persist) {
try { localStorage.setItem("elvinSmartDialerTheme", chosen); } catch (_) {}
}
}
function initTheme() {
let saved = "light";
try { saved = localStorage.getItem("elvinSmartDialerTheme") || "light"; } catch (_) {}
applyTheme(saved, false);
}
function isTypingTarget(target) {
if (!target) return false;
const tag = String(target.tagName || "").toLowerCase();
return target.isContentEditable || ["input", "textarea", "select"].includes(tag);
}
function handleDialerShortcut(event) {
if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.repeat || isTypingTarget(event.target)) return;
if ($("app").style.display === "none" || state.view !== "dialer") return;
const key = String(event.key || "").toLowerCase();
// Answer and Hang Up remain assigned to the existing Chrome extension
// shortcuts. Do not bind them again here or one keystroke could fire twice.
const actions = {
d: "dialBtn", r: "refreshBtn", z: "undoActionBtn"
};
if (key === "s") {
const save = $("saveAndNextBtn");
const saveManualOutcome = $("saveManualOutcomeBtn");
const saveDescription = $("saveDescriptionBtn");
const saveLead = $("saveLeadChangesBtn");
const target = save && !save.hidden && !save.disabled ? save
: saveManualOutcome && !saveManualOutcome.hidden && !saveManualOutcome.disabled ? saveManualOutcome
: saveDescription && !saveDescription.hidden && !saveDescription.disabled ? saveDescription
: saveLead && !saveLead.disabled ? saveLead : null;
if (target) { event.preventDefault(); target.click(); }
return;
}
if (key === "t") {
const target = state.transcriptActive || state.transcriptPrepared ? $("stopTranscriptBtn") : $("startTranscriptBtn");
if (target && !target.disabled) { event.preventDefault(); target.click(); }
return;
}
const id = actions[key];
const target = id ? $(id) : null;
if (target && !target.disabled) { event.preventDefault(); target.click(); }
}
const isSupervisor = () => Boolean(state.userProfile) && ["admin", "supervisor"].includes(state.userProfile.role);
const initials = name => String(name || "?").trim().split(/\s+/).slice(0, 2).map(w => w[0]).join("").toUpperCase() || "?";
function revealIn(root) {
const items = root.querySelectorAll(".reveal");
items.forEach(el => el.classList.remove("in"));
requestAnimationFrame(() => requestAnimationFrame(() => items.forEach(el => el.classList.add("in"))));
}
function setMenu(open) {
$("mobileMenu").classList.toggle("open", open);
$("mobileMenu").setAttribute("aria-hidden", String(!open));
$("burgerBtn").setAttribute("aria-expanded", String(open));
document.body.classList.toggle("menu-open", open);
}
function showView(name) {
const view = name === "supervisor" && isSupervisor()
? "supervisor"
: name === "import-leads" ? "import-leads" : "dialer";
if (state.importBusy && view !== "import-leads") {
toast("Your leads are still being added to the assigned Sheet. Please wait for the import to finish.");
return;
}
if (view === "import-leads" && (state.callStarted || state.callEnded || state.busy || state.notesDirty || state.contactDirty)) {
toast("Finish the current call and save lead edits before opening Import Leads.");
return;
}
state.view = view;
$("view-dialer").hidden = view !== "dialer";
$("view-import-leads").hidden = view !== "import-leads";
$("view-supervisor").hidden = view !== "supervisor";
document.querySelectorAll(".tab").forEach(tab => tab.setAttribute("aria-selected", String(tab.dataset.view === view)));
setMenu(false);
revealIn($("view-" + view));
if (view === "supervisor") document.dispatchEvent(new CustomEvent("elvin:supervisor-open"));
}
function importSampleMarkup(lead, index) {
const phones = [];
const makePhonePreview = (label, number) => {
const normalized = window.ElvinLeadImport.normalizePhone(number);
return { label, display: normalized || number, invalid: !normalized };
};
if (lead.company_number) phones.push(makePhonePreview("Company Number", lead.company_number));
String(lead.owner_number || "").split(/[,;|\/\n]+/).map(v => v.trim()).filter(Boolean).forEach((number, i) => phones.push(makePhonePreview("Owner Number " + (i + 1), number)));
const fields = [
["Industry", lead.industry], ["Location", lead.location], ["Email", lead.email],
["Website", lead.website], ["LinkedIn", lead.linkedin_url], ["Status", lead.lead_status]
].filter(([, value]) => value);
return `
<article class="import-sample-card">
  <div class="import-sample-top">
    <div>
      <div class="import-sample-index">Preview lead ${index + 1}</div>
      <div class="import-sample-name">${esc(lead.company_name || "Company not provided")}</div>
      ${lead.contact_name ? '<div class="import-sample-contact">' + esc(lead.contact_name) + '</div>' : ''}
    </div>
    <span class="pill ok">Ready</span>
  </div>
  <div class="import-sample-phones">${phones.map(phone => '<div class="import-sample-phone' + (phone.invalid ? ' invalid' : '') + '"><span>' + esc(phone.label) + (phone.invalid ? ' · Invalid format' : '') + '</span><strong>' + esc(phone.display) + '</strong></div>').join("")}</div>
  ${fields.length ? '<div class="import-sample-fields">' + fields.map(([label, value]) => '<span><b>' + esc(label) + ':</b> ' + esc(value) + '</span>').join("") + '</div>' : ''}
</article>`;
}

function clearPastedPreview(message = "Copy cells from your sheet with headers, then paste above.") {
state.importPreview = null;
$("pastePreviewContent").hidden = true;
$("pastePreviewEmpty").hidden = false;
$("pastePreviewBadge").textContent = "Not ready";
$("pastePreviewBadge").className = "pill";
$("pastePreviewStats").innerHTML = "";
$("pastePreviewSamples").innerHTML = "";
$("pastePreviewWarnings").innerHTML = "";
$("pasteConfirmNote").textContent = "Only the leads shown as ready will be added to your assigned Sheet tab.";
$("confirmPasteLeadsBtn").disabled = true;
$("confirmPasteLeadsBtn").textContent = "Confirm & Import";
$("pasteLeadsStatus").textContent = message;
}

function sortPastedLeads() {
if (state.importBusy) return;
try {
const preview = window.ElvinLeadImport.parsePastedLeads($("pasteLeadsBox").value);
if (preview.rows.length > 500) throw new Error("This import has " + preview.rows.length + " ready leads. Import up to 500 at a time.");
state.importPreview = preview;
$("pastePreviewEmpty").hidden = true;
$("pastePreviewContent").hidden = false;
$("pastePreviewBadge").textContent = "Preview ready";
$("pastePreviewBadge").className = "pill ok";
$("pastePreviewStats").innerHTML = [
["Ready", preview.readyRows],
["Skipped · no valid phone", preview.skippedNoPhone],
["Blank rows", preview.blankRows]
].map(([label, value]) => '<div class="import-preview-stat"><span>' + esc(label) + '</span><strong>' + Number(value || 0) + '</strong></div>').join("");
$("pastePreviewSamples").innerHTML = preview.rows.slice(0, 2).map(importSampleMarkup).join("");
const warnings = [];
if (preview.skippedNoPhone) warnings.push(preview.skippedNoPhone + " row(s) were skipped because none of their numbers can be dialled by the current system.");
if (preview.invalidPhoneCount) warnings.push(preview.invalidPhoneCount + " phone line(s) have an invalid format; they will appear disabled in the dialer.");
if (preview.blankRows) warnings.push(preview.blankRows + " blank row(s) were ignored.");
if (preview.unmappedHeaders.length) warnings.push("Additional columns will be preserved in your Sheet but will not appear as dialer fields: " + preview.unmappedHeaders.join(", ") + ".");
$("pastePreviewWarnings").textContent = warnings.join(" ");
$("pasteConfirmNote").textContent = preview.readyRows + " leads will be appended to " + (state.userProfile?.sheetName || "your assigned Sheet tab") + ". Existing rows will not be replaced.";
$("confirmPasteLeadsBtn").disabled = false;
$("confirmPasteLeadsBtn").textContent = "Confirm & Import " + preview.readyRows + " Leads";
$("pasteLeadsStatus").textContent = preview.readyRows + " leads mapped successfully. Review the sample previews, then confirm.";
} catch (error) {
clearPastedPreview(error.message || "Could not read the pasted spreadsheet. Check that the header row is included.");
$("pastePreviewBadge").textContent = "Check paste";
$("pastePreviewBadge").className = "pill warn";
}
}

async function confirmPastedLeads() {
if (state.importBusy || !state.importPreview) return;
if (state.callStarted || state.callEnded || state.busy || state.notesDirty || state.contactDirty) {
toast("Finish the current call and save lead edits before importing.");
return;
}
const preview = state.importPreview;
const button = $("confirmPasteLeadsBtn");
state.importBusy = true;
button.disabled = true;
button.textContent = "Adding leads to your Sheet…";
$("pasteLeadsStatus").textContent = "Writing to " + (state.userProfile?.sheetName || "your assigned Sheet tab") + " and importing the rows.";
try {
const result = await serverCall("smartDialerAppendPastedLeads", {
batchId: preview.batchId,
rows: preview.rows,
});
if (!result || !result.success) throw new Error("The Sheet import was not confirmed.");
const previousMode = state.queueMode;
state.queueMode = "new";
state.skippedRows = [];
const queueLoaded = await loadState(0);
if (!queueLoaded) {
state.queueMode = previousMode;
updateButtons();
throw new Error("The leads were added to your Sheet, but the dashboard queue could not refresh. You can retry this same preview safely.");
}
state.importPreview = null;
$("pasteLeadsBox").value = "";
clearPastedPreview("Import completed. Your new leads are now in the assigned Sheet and dialing queue.");
state.importBusy = false;
showView("dialer");
const fresh = Number(result.imported) || 0;
const seen = Number(result.skippedExisting) || 0;
toast(fresh
? fresh + " new lead" + (fresh === 1 ? "" : "s") + " imported into " + result.sheetName + "."
: seen ? "This batch was already added. The dialing queue is up to date."
: "Import completed. The dialing queue is up to date.");
} catch (error) {
button.disabled = false;
button.textContent = "Confirm & Import " + preview.readyRows + " Leads";
$("pasteLeadsStatus").textContent = "Import was not confirmed: " + (error.message || "Please try again.");
toast(error.message || "Could not import the pasted leads.");
} finally {
state.importBusy = false;
}
}

async function populateProfiles() {
const select = $("loginUser");
if (select.options.length) return;
try {
const profiles = await window.ElvinApi.loginProfiles();
select.innerHTML = profiles.map(p => '<option value="' + esc(p.username) + '">' + esc(p.name) + ' — ' + esc(p.roleLabel) + '</option>').join("");
if (!profiles.length) $("loginError").textContent = "No profiles are set up yet. Run the user setup script.";
} catch (err) {
$("loginError").textContent = "Could not load profiles: " + (err.message || err);
}
}
function showLoginScreen(message = '') {
$('app').style.display = 'none';
setMenu(false);
$('loginScreen').hidden = false;
$('loginPassword').value = '';
$('loginError').textContent = message;
$('loginBtn').disabled = false;
setLabel($('loginBtn'), 'Sign in to Dialer');
populateProfiles();
}
function showDashboard(profile) {
state.userProfile = profile;
// Every signed-in profile starts with a clean view so a previous user's
// navigation history, queue mode, or caller IDs cannot leak into this one.
state.lead = null;
state.skippedRows = [];
state.queuePreview = [];
state.phoneNumberColors = {};
state.queueMode = 'new';
state.undoActionAvailable = false;
state.correctedOutcomeRow = null;
state.callerIds = [];
state.selectedCallerId = '';
state.callerIdsLoading = true;
state.pendingDisposition = '';
state.importPreview = null;
state.importBusy = false;
$('pasteLeadsBox').value = '';
$('pastePreviewContent').hidden = true;
$('pastePreviewEmpty').hidden = false;
$('pastePreviewBadge').textContent = 'Not ready';
$('pastePreviewBadge').className = 'pill';
$('pasteLeadsStatus').textContent = 'Copy cells from your sheet with headers, then paste above.';
$('loginScreen').hidden = true;
$('app').style.display = 'flex';
window.scrollTo(0, 0);
$('activeUserName').textContent = profile.name || 'User';
$('activeUserRole').textContent = profile.roleLabel || 'Team member';
$('activeSheetName').textContent = profile.sheetName || 'Assigned list';
$('pasteDestinationName').textContent = profile.sheetName || 'Assigned list';
$('userChipName').textContent = profile.name || 'User';
$('menuUserName').textContent = profile.name || '';
$('userInitials').textContent = initials(profile.name);
$('tabSupervisor').hidden = !isSupervisor();
$('menuSupervisorItem').hidden = !isSupervisor();
showView('dialer');
}
async function startDashboardSession(profile) {
showDashboard(profile);
await loadState(0);
await loadCallerIds();
await checkExtension();
if (state.extensionTimer) clearInterval(state.extensionTimer);
setTimeout(checkExtension, 2500);
state.extensionTimer = setInterval(checkExtension, 30000);
startQueueAutoRefresh();
}
async function handleLogin() {
const username = String($('loginUser').value || '');
const password = String($('loginPassword').value || '');
if (!username) { $('loginError').textContent = 'Choose your profile.'; return; }
if (!password) { $('loginError').textContent = 'Enter your password.'; return; }
$('loginBtn').disabled = true;
setLabel($('loginBtn'), 'Signing in…');
$('loginError').textContent = '';
try {
const profile = await window.ElvinApi.login(username, password);
$('loginPassword').value = '';
await startDashboardSession(profile);
} catch (err) {
showLoginScreen(err.message || 'Sign-in failed.');
}
}
function endSession() {

stopQueueAutoRefresh();
if (state.extensionTimer) clearInterval(state.extensionTimer);
state.extensionTimer = null;
state.userProfile = null;
}
async function handleLogout() {
if (state.transcriptActive || state.transcriptPrepared) {
try { await extensionCall('STOP_TRANSCRIPTION'); } catch (_) {}
}
endSession();
try { await window.ElvinApi.logout(); } catch (_) {}
showLoginScreen('You have been signed out.');
}
async function restoreDashboardSession() {
try {
const profile = await window.ElvinApi.restore();
if (!profile) { showLoginScreen(); return; }
await startDashboardSession(profile);
} catch (err) {
showLoginScreen('Your session expired. Please sign in again.');
}
}
window.ElvinApi.onSessionLost = () => {
if (!state.userProfile) return;
endSession();
showLoginScreen('Your session expired. Please sign in again.');
};
$("newDialingModeBtn").addEventListener("click", () => changeQueueMode("new"));
$("voicemailDialingModeBtn").addEventListener("click", () => changeQueueMode("voicemail"));
$("notes").addEventListener("input", scheduleNotesSave);
$("startTranscriptBtn").addEventListener("click", startLiveTranscription);
$("stopTranscriptBtn").addEventListener("click", () => stopLiveTranscription(false));
$("descriptionOutcomeSelect").addEventListener("change", () => {
state.descriptionOutcome = String($("descriptionOutcomeSelect").value || "");
updateButtons();
});
$("saveManualOutcomeBtn").addEventListener("click", saveManualNotesAndOutcome);
$("generateDescriptionBtn").addEventListener("click", generateCallDescription);
$("saveDescriptionBtn").addEventListener("click", saveDescriptionToSheet);
$("checkExtensionBtn").addEventListener("click", checkExtension);
$("refreshBtn").addEventListener("click", async () => {
if (state.busy) return;
if (state.contactDirty || state.notesDirty) {
toast("Save your unsaved lead edits first, then refresh.");
return;
}
try {
// Pull the current Sheet first; importMyLeads preserves an active call card and reloads the queue otherwise.
await importMyLeads();
} catch (err) {
toast(err.message || "Could not refresh leads.");
}
updateButtons();
});
$("undoActionBtn").addEventListener("click", undoLastAction);
bindPhoneColorPopover();
$("themeToggleBtn").addEventListener("click", () => applyTheme(state.theme === "dark" ? "light" : "dark"));
window.addEventListener("keydown", handleDialerShortcut);
initTheme();
$('loginBtn').addEventListener('click', handleLogin);
$('loginPassword').addEventListener('keydown', event => {
if (event.key === 'Enter') handleLogin();
});
$('loginUser').addEventListener('change', () => { $('loginError').textContent = ''; });
$('logoutBtn').addEventListener('click', handleLogout);
document.querySelectorAll("[data-view]").forEach(button => button.addEventListener("click", () => showView(button.dataset.view)));
$("burgerBtn").addEventListener("click", () => setMenu(!$("mobileMenu").classList.contains("open")));
$("menuThemeBtn").addEventListener("click", () => $("themeToggleBtn").click());
$("menuLogoutBtn").addEventListener("click", handleLogout);
window.addEventListener("keydown", event => { if (event.key === "Escape") setMenu(false); });
// A supervisor may change this agent's numbers at any time: pick the change up when the tab regains focus.
document.addEventListener("visibilitychange", () => {
if (document.visibilityState === "visible" && state.userProfile && !state.busy && !state.callStarted && !state.callEnded) {
loadCallerIds();
void refreshQueueAutomatically();
}
});
$("sortPasteLeadsBtn").addEventListener("click", sortPastedLeads);
$("confirmPasteLeadsBtn").addEventListener("click", confirmPastedLeads);
$("clearPasteLeadsBtn").addEventListener("click", () => {
if (state.importBusy) return;
$("pasteLeadsBox").value = "";
clearPastedPreview();
});
$("pasteLeadsBox").addEventListener("input", () => {
if (state.importPreview && !state.importBusy) clearPastedPreview("Paste changed. Press Sort & Preview to review the updated rows.");
});
$("importLeadsBtn").addEventListener("click", importMyLeads);
window.ElvinApp = { toast, esc, isSupervisor, revealIn, state };
restoreDashboardSession();
})();
}
