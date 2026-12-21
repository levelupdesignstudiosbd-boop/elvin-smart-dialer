"use strict";
// One-time helper. Offscreen documents cannot show Chrome's permission prompt, so it is shown here instead.
// The permission belongs to this extension. Nothing is recorded or sent from this page.
const status = document.getElementById("status");
const say = (text, cls) => { status.textContent = text; status.className = cls || ""; };

async function allow() {
  say("Chrome should be asking for microphone access. Choose Allow.");
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(t => t.stop());
    say("Microphone allowed. You can close this tab, then press Start transcript on the dashboard again.", "ok");
  } catch (e) {
    say("Microphone was not allowed (" + (e.name || e.message) + "). Click the button to try again, or allow it in chrome://settings/content/microphone.", "bad");
  }
}
document.getElementById("allow").addEventListener("click", allow);
allow();
