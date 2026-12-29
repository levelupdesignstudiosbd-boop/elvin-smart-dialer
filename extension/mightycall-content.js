(() => {
  "use strict";
  // The worker can inject this file again into an already-open MightyCall tab.
  // Register this listener before the DOM guard so shortcut teaching still works.
  if (!window.__elvinTeachMessageListener) {
    window.__elvinTeachMessageListener = true;
    chrome.runtime.onMessage.addListener((message, sender, respond) => {
      if (message?.type !== "ELVIN_BEGIN_TEACH" ||
          !["answer", "hangup"].includes(message.which)) return;

      const which = message.which;
      chrome.storage.local.set({ teach: { which, until: Date.now() + 60000 } }).then(() => {
        const box = document.createElement("div");
        box.textContent = "Elvin: now click the " + (which === "answer" ? "Answer" : "Hang Up") + " button";
        box.style.cssText = "position:fixed;top:8px;left:8px;z-index:2147483647;background:#111;color:#fff;padding:8px 12px;font:14px sans-serif;border-radius:6px;pointer-events:none";
        document.documentElement.append(box);
        setTimeout(() => box.remove(), 4000);
        respond({ ok: true });
      }, error => respond({ ok: false, error: error.message }));

      return true;
    });
  }

  if (window.__elvinDom) return;
  const NOISE = /hover|focus|active|press|ripple|wave|pulse|anim/i;
  const classes = el => [...el.classList].filter(c => !NOISE.test(c)).sort().join(".");

  function icon(el) {
    return [...el.querySelectorAll("*")].filter(n => !n.closest('[class*="ripple"]')).slice(0, 20).map(n =>
      n.localName + ":" + classes(n) + ":" + (n.getAttribute("d") || n.getAttribute("href") || n.getAttribute("xlink:href") || n.getAttribute("src") || "").slice(0, 80)
    ).join("|");
  }

  // Prefer labels the app gives the button; otherwise use its classes, text and icon.
  function signature(el) {
    const named = ["data-testid", "data-test", "data-qa", "aria-label", "title", "id", "name"]
      .map(a => [a, el.getAttribute(a)]).filter(([a, v]) => v && !(a === "id" && /\d{3,}|:/.test(v)));
    const text = (el.textContent || "").trim().slice(0, 30);
    const body = named.length ? { named } : { cls: classes(el), text };
    return JSON.stringify({ tag: el.localName, ...body, icon: icon(el) });
  }

  function all(root, out = []) {
    for (const el of root.querySelectorAll("*")) {
      out.push(el);
      if (el.shadowRoot) all(el.shadowRoot, out);
    }
    return out;
  }

  const usable = el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
    el.getClientRects().length > 0 && !el.disabled && el.getAttribute("aria-disabled") !== "true";

  window.__elvinDom = async (op, which) => {
    const saved = (await chrome.storage.local.get("btn_" + which))["btn_" + which];
    const found = saved ? all(document).filter(el => el.localName === saved.tag && signature(el) === saved.sig && usable(el)) : [];
    if (op === "count") return { count: found.length };
    if (found.length !== 1) return { clicked: false };
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      const Kind = type.startsWith("pointer") ? PointerEvent : MouseEvent;
      found[0].dispatchEvent(new Kind(type, { bubbles: true, cancelable: true, composed: true, button: 0 }));
    }
    return { clicked: true };
  };

  function note(message) {
    const box = document.createElement("div");
    box.textContent = "Elvin: " + message;
    box.style.cssText = "position:fixed;top:8px;left:8px;z-index:2147483647;background:#111;color:#fff;padding:8px 12px;font:14px sans-serif;border-radius:6px;pointer-events:none";
    document.documentElement.append(box);
    setTimeout(() => box.remove(), 4000);
  }

  // Teaching: Alt+Shift+A or Alt+Shift+H, then click the real button within 60 seconds.
  window.addEventListener("keydown", e => {
    const which = { KeyA: "answer", KeyH: "hangup" }[e.code];
    if (!e.isTrusted || !e.altKey || !e.shiftKey || !which || !chrome.runtime?.id) return;
    chrome.storage.local.set({ teach: { which, until: Date.now() + 60000 } });
    note("now click the " + (which === "answer" ? "Answer" : "Hang Up") + " button");
  }, true);

  window.addEventListener("pointerdown", async e => {
    if (!e.isTrusted || !chrome.runtime?.id) return;
    const path = e.composedPath().filter(n => n instanceof Element && n !== document.body && n !== document.documentElement);
    const el = path.find(n => n.matches('button,a,[role="button"],input[type="button"]')) ||
      path.findLast(n => getComputedStyle(n).cursor === "pointer");
    if (!el) return;
    const entry = { tag: el.localName, sig: signature(el) };   // read before the page reacts
    const { teach } = await chrome.storage.local.get("teach");
    if (!teach || Date.now() > teach.until) return;
    await chrome.storage.local.remove("teach");
    const other = "btn_" + (teach.which === "answer" ? "hangup" : "answer");
    if ((await chrome.storage.local.get(other))[other]?.sig === entry.sig) return note("that looks identical to the other button. Not saved.");
    await chrome.storage.local.set({ ["btn_" + teach.which]: entry });
    note((teach.which === "answer" ? "Answer" : "Hang Up") + " button saved");
    chrome.runtime.sendMessage({ type: "ELVIN_TEACH_SAVED" }).catch(() => {});
  }, true);
})();
