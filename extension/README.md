# Elvin Smart Dialer Bridge 2.4.4

> **v2.4.4: Netlify + reliable Mac button-training shortcut bridge.** The dashboard now runs on Netlify (`https://<your-site>.netlify.app`). The bridge loads on `*.netlify.app`
> pages and pairs with the *exact origin* you click the icon on, so no other Netlify site can ever drive your calls.
> The old Apps Script hosts still work during the migration. **Custom domain?** Add it in three places:
> `manifest.json` (`matches` + `host_permissions`), `dashboard-content.js` (`isDashboardHost`) and `service-worker.js` (`NETLIFY_HOST`).
> After updating, open `chrome://extensions`, click **Reload** on the extension, reload the dashboard, then pair it again.


2.2.0 plus live-call audio capture for Deepgram transcripts.
Answer and Hang Up are unchanged: they still click MightyCall's own buttons using the DOM signatures
you taught (`btn_answer`, `btn_hangup`). No screen coordinates, no SDK, no auto-answer.

## Fresh install for each employee

1. Extract this ZIP into a permanent folder on that computer. Do not move the folder after loading it.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the extracted folder containing `manifest.json`.
3. Confirm version **2.4.4**. Pin the extension to Chrome's toolbar.
4. Sign in to MightyCall and open the dashboard at `https://elvin-smart-dialer.netlify.app`.
5. While on the dashboard, click the Elvin extension icon once. This pairs that Chrome profile with the dashboard.
6. Train Answer during a test call: switch to MightyCall, press **Alt+Shift+A** (Option+Shift+A on Mac), then click the visible Answer button within 60 seconds.
7. While that test call is connected, press **Alt+Shift+H** (Option+Shift+H on Mac), then click the visible Hang Up button within 60 seconds.
8. Wait for the "button saved" notice and the green **OK** extension badge after each training action. Reload the dashboard tab.
9. Allow microphone access from Extension options only if the employee will use live transcripts.

Each employee's Chrome profile stores its own pairing and taught button signatures. Do not copy another employee's Chrome storage. If the extension folder is moved later, its ID and saved training may change.

## Update safely (do NOT remove the extension)
1. Open `chrome://extensions`, turn on Developer mode, and find **Elvin Smart Dialer Bridge**.
   Click **Details** and note the **ID** and the **Loaded from** folder.
2. Copy the files from this package **into that same folder**, replacing the old ones.
   (Unpacked extensions get their ID from their folder path. Same folder = same ID = saved training kept.
   A different folder, or Remove + Load unpacked from somewhere else, makes a NEW extension with empty storage.)
3. Back on `chrome://extensions` press the **reload** arrow on the extension. Confirm version **2.4.3** and the **same ID** as step 1.
   Chrome may say the extension wants new permissions (tab capture, offscreen). Accept.
4. Reload the MightyCall tab, then the dashboard tab. Click the extension icon once on the dashboard (badge "OK").
5. Check the dashboard pill reads "Extension v2.4.3 + MightyCall ready".
No other change is needed.

## If Answer / Hang Up say "not taught" after updating
That means this install has an empty `chrome.storage.local`. It happens when the extension ID changed (see above).
Chrome keeps storage per ID and deletes it when an extension is removed, so it cannot be recreated from here.
Two options:

**A. Copy it across (only if the OLD extension is still installed in Chrome)**
1. `chrome://extensions` > old extension > **service worker** (opens DevTools). In its Console run:
   `chrome.storage.local.get(["btn_answer","btn_hangup"]).then(v => { copy(JSON.stringify(v)); console.log(v); })`
2. `chrome://extensions` > new extension > **service worker** > Console (type `allow pasting` first if Chrome asks), then run:
   `chrome.storage.local.set(` *paste here* `)`
3. Click the icon on the dashboard to pair, then reload the dashboard. CHECK should now show both taught.

**B. Teach again (30 seconds, with a safe test call)**
1. Dial a test lead. While MightyCall rings, click an empty spot in its phone panel, press **Option/Alt+Shift+A**, click **Answer**. Wait for "Answer button saved".
2. During that call press **Option/Alt+Shift+H**, click **Hang Up**. Wait for "Hang Up button saved".
If no "saved" message appears, the phone panel may be in a frame on another domain. Note its address.

The dashboard's CHECK response includes `extensionId` and a `message` naming whichever button is missing.

## One-time microphone setup
Chrome asks for microphone access per extension, and the audio page cannot show that prompt.
The first time you start a transcript, a setup tab opens. Click Allow. Or open it any time from
`chrome://extensions` > Details > **Extension options**.

## Using live transcripts
1. Dial, then Answer from the dashboard as usual.
2. Click **Start transcript** on the dashboard (only with required consent).
   MightyCall tabs show a **TX** badge on the extension icon.
3. Switch to the MightyCall tab that carries the call and click the Elvin icon **once, within about 30 seconds**.
   The badge becomes **REC** and the dashboard shows "Live". Chrome requires this click: it is the only way a
   tab's audio can be captured without a screen-share picker.
4. Talk. "Customer:" is the MightyCall tab audio, "Agent:" is your microphone. Use a headset, or the
   customer's voice leaks into your microphone and shows up twice.
5. Hang Up (or press Stop). The extension flushes Deepgram's last words, stops the microphone, and the dashboard
   then generates the description with Groq as before. Review it, then Save to Sheet.
Recording also stops by itself if the dashboard tab is closed/reloaded, if audio ends, or after 90 minutes.
Deepgram and Groq master keys stay in the Supabase edge-function secrets. The extension only ever receives a short-lived Deepgram token.

## Permissions added in 2.3.0
- `tabCapture`: capture the audio of the MightyCall tab you clicked the icon on (never the dashboard).
- `offscreen`: a hidden page that holds the audio streams and Deepgram connections while the service worker sleeps.
- `options_page`: the microphone setup page (not a permission).
Nothing else changed: same name, same host permissions, same content-script matches.

## Messages (unchanged channels)
`ELVIN_SMART_DIALER_PAGE`, `ELVIN_SMART_DIALER_EXTENSION`, `ELVIN_SMART_DIALER_EXTENSION_EVENT`.
Existing actions: `CHECK_EXTENSION`, `ANSWER_COORDS`, `HANGUP_COORDS`, `HANG_UP` (names are legacy, they use DOM signatures).
New actions: `PREPARE_TRANSCRIPTION` (token + lead row), `STOP_TRANSCRIPTION`.
New events: `TRANSCRIPTION_STARTED`, `TRANSCRIPT_RESULT`, `TRANSCRIPTION_ERROR`, `TRANSCRIPTION_STOPPED`.

## Test checklist (live, in this order)
1. CHECK shows `answerTaught` and `hangUpTaught` true, code `READY`, and the version/ID you expect.
2. With no call, Answer and Hang Up click nothing.
3. Dial, Answer from the dashboard with MightyCall in a background tab. Audio works both ways.
4. Start transcript, click the icon on the MightyCall tab: badge REC, dashboard "Live".
5. You still HEAR the customer in your headset while recording (tab audio is passed through).
6. Speak and have the other side speak: both appear, labelled Agent/Customer.
7. Hang Up from the dashboard: transcript stops, last words are included, Generate description works, Save to Sheet hits the right row.
8. Repeat 3-7 several times, including after reloading MightyCall and after reloading the dashboard.
9. Start a transcript and do NOT click the icon for over a minute: expect a clear "token expired, press Start again" error.
10. Open two MightyCall tabs: confirm the transcript follows only the tab whose icon you clicked.
11. Deny the microphone once to confirm the setup tab and error message appear.

## Limits
- The extension cannot read who is calling. Press Answer only for the call you just dialed.
- The Deepgram token from the edge function lives about 60 seconds, so the icon click must follow Start promptly.
- If MightyCall's audio does not play in the tab Chrome captures (for example a call handled in another app), there is nothing to capture.

## If the other person hangs up first

MightyCall may remove its Hang Up control as soon as the remote party disconnects. In that case, click **Hang Up** once on the dashboard. Version 2.4.3 checks that the single open MightyCall tab reports an idle/registered WebPhone before treating the call as already ended. It does not require another login or another button-training step. If multiple MightyCall tabs are open, or WebPhone still reports an active/unknown state, it will not mark the call ended automatically.
