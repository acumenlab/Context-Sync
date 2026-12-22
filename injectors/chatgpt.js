// injectors/chatgpt.js
// Runs on chatgpt.com
// Storage: chrome.storage.LOCAL (session is unreliable in content scripts)

const PENDING_INJECT_KEY = "pending_context_inject";

// ── Wait for ChatGPT's ProseMirror input to mount
async function waitForChatGPTInput(maxRetries = 60) {
  for (let i = 0; i < maxRetries; i++) {
    const el = findChatGPTInput();
    if (el) return el;
    await new Promise(r => setTimeout(r, 300));
  }
  return null;
}

function findChatGPTInput() {
  const visible = (el) => !!el && (el.offsetParent !== null || el.getClientRects().length > 0);
  // Current signed-in composer: ProseMirror contenteditable inside the form
  // (the legacy #prompt-textarea id is gone from the live editor).
  const scoped = [
    'form [contenteditable="true"].ProseMirror',
    'form [contenteditable="true"][role="textbox"]',
    'form [data-composer-markdown][contenteditable="true"]',
  ];
  for (const sel of scoped) {
    const el = document.querySelector(sel);
    if (visible(el)) return el;
  }
  // Legacy id first among remaining, then any visible editor.
  const pm = document.querySelector('#prompt-textarea');
  if (visible(pm)) return pm;
  const pm2 = document.querySelector('div.ProseMirror[contenteditable="true"]');
  if (visible(pm2)) return pm2;
  const ce = document.querySelector('div[contenteditable="true"][data-id="root"]');
  if (visible(ce)) return ce;
  // Fallback: any visible contenteditable
  for (const el of document.querySelectorAll('[contenteditable="true"]')) {
    if (visible(el)) return el;
  }
  return null;
}

function injectIntoChatGPT(el, context) {
  el.focus();
  if (el.tagName === "TEXTAREA") {
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    nativeSetter ? nativeSetter.call(el, context) : (el.value = context);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    // ProseMirror: use execCommand insertText (correct for React synthetic events)
    el.focus();
    document.execCommand("selectAll", false, null);
    document.execCommand("delete", false, null);
    document.execCommand("insertText", false, context);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: context }));
  }
}

async function tryInjectContext() {
  let pending;
  try {
    const result = await chrome.storage.local.get([PENDING_INJECT_KEY]);
    pending = result[PENDING_INJECT_KEY];
  } catch (e) { return; }

  if (!pending) return;
  if (pending.target !== "chatgpt") return;
  if (Date.now() - pending.ts > 60000) {
    await chrome.storage.local.remove([PENDING_INJECT_KEY]); return;
  }

  const input = await waitForChatGPTInput();
  if (!input) { showBanner("Could not find ChatGPT input field.", true); return; }

  try { await chrome.storage.local.remove([PENDING_INJECT_KEY]); } catch (_) { }

  injectIntoChatGPT(input, pending.context);
  await new Promise(r => setTimeout(r, 500));
  const probe = pending.context.replace(/\s+/g, " ").trim().slice(0, 20);
  const have = (input.value ?? input.innerText ?? input.textContent ?? "").replace(/\s+/g, " ");
  if (probe && !have.includes(probe)) { showBanner("Injection did not land in the editor — please paste manually.", true); return; }
  showBanner("✓ Context injected — review and send.");
}


// BLOCK B — ChatGPT conversation scraper
// ChatGPT has shipped several transcript markups (verified Oct–Dec 2026):
// the 2026 app-shell rebuild dropped [data-message-author-role] entirely and
// keys each unit as [data-*-search-unit-key="<turn>:<i>:user|assistant"]
// inside [data-turn-key] wrappers, with h4[data-conversation-role] labels.
// Try current markup first, legacy last; first tier yielding messages wins.
const CC_STRIP_SELECTORS =
  'button, svg, script, style, noscript, template, video, audio, iframe, embed, object, canvas,' +
  ' form, input, textarea, select, [contenteditable="true"],' +
  ' [aria-hidden="true"], [hidden], .sr-only, .turn-action-controls, [data-markdown-copy="exclude"],' +
  ' [data-conversation-role]';

function ccSerializeText(node) {
  const BLOCK = new Set(["P", "DIV", "LI", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6",
    "BLOCKQUOTE", "TR", "SECTION", "ARTICLE", "TABLE", "FIGCAPTION"]);
  let out = "";
  const walk = (n) => {
    if (n.nodeType === 3) { out += n.textContent; return; }
    if (n.nodeType !== 1) return;
    if (n.tagName === "BR") { out += "\n"; return; }
    if (n.tagName === "HR") { out += "\n\n"; return; }
    const block = BLOCK.has(n.tagName);
    if (n.tagName === "PRE") { out += "\n"; for (const c of n.childNodes) walk(c); out += "\n"; return; }
    for (const c of n.childNodes) walk(c);
    if (block) out += "\n";
  };
  walk(node);
  return out;
}

function ccExtractText(rootEl) {
  if (!rootEl) return "";
  const clone = rootEl.cloneNode(true);
  clone.querySelectorAll(CC_STRIP_SELECTORS).forEach((n) => n.remove());
  // Prefer a dedicated content container when present and non-trivial.
  const contentSel =
    '.whitespace-pre-wrap, .markdown, .prose, [class*="markdown"], [class*="MarkdownRoot"],' +
    ' [data-message-content], [data-markdown-text-style], [data-testid*="message-content"]';
  let target = clone;
  const contentEl = clone.querySelector?.(contentSel);
  if (contentEl && ccSerializeText(contentEl).trim().length >= 1) {
    // Only narrow to the content node if it holds most of the candidate text,
    // so multi-part answers (text + code) are not truncated.
    const whole = ccSerializeText(clone).trim().length;
    const part = ccSerializeText(contentEl).trim().length;
    if (part >= whole * 0.6 || whole === 0) target = contentEl;
  }
  return ccSerializeText(target)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function ccIsComposerChrome(el) {
  return !!el.closest?.('form, [contenteditable="true"], textarea, [data-thread-composer-backdrop], #cc-ask-ai-panel, #cc-banner');
}

function ccUnitRole(el) {
  for (const attr of ["data-content-search-unit-key", "data-chatgpt-search-unit-key"]) {
    const v = el.getAttribute?.(attr);
    if (!v) continue;
    if (v.endsWith(":user")) return "user";
    if (v.endsWith(":assistant")) return "assistant";
    return null; // key present but not a user/assistant unit (reasoning, tool, …)
  }
  return null;
}

function ccToMessages(candidates, now) {
  // Drop nested duplicates (an outer same-role candidate contains the inner).
  const kept = candidates.filter((c, i) =>
    !candidates.some((o, j) => j !== i && o.type === c.type && o.el.contains?.(c.el) && o.el !== c.el));
  const messages = [];
  for (const { type, el } of kept) {
    if (ccIsComposerChrome(el)) continue;
    const content = ccExtractText(el);
    if (content) messages.push({ type, content, format: "text", timestamp: now });
  }
  return messages;
}

function scrapeCurrentConversation() {
  const now = new Date().toISOString();

  // Tier 1 — current app-shell units: role lives in the unit key's suffix.
  const unitCandidates = [];
  document.querySelectorAll("[data-content-search-unit-key], [data-chatgpt-search-unit-key]").forEach((el) => {
    const role = ccUnitRole(el);
    if (role && !ccIsComposerChrome(el)) unitCandidates.push({ type: role, el });
  });
  let messages = ccToMessages(unitCandidates, now);
  if (messages.length) return messages;

  // Tier 2 — sr-only role headings (h4[data-conversation-role]); scope to the
  // smallest ancestor that does not also contain the other role's heading.
  const headingCandidates = [];
  document.querySelectorAll("[data-conversation-role]").forEach((h) => {
    const role = h.getAttribute("data-conversation-role");
    if (role !== "user" && role !== "assistant") return;
    let scope = h.parentElement;
    while (scope && scope.querySelector?.("[data-conversation-role]:not([data-conversation-role='" + role + "'])")) {
      scope = scope.parentElement;
    }
    if (scope && !ccIsComposerChrome(scope)) headingCandidates.push({ type: role, el: scope });
  });
  messages = ccToMessages(headingCandidates, now);
  if (messages.length) return messages;

  // Tier 3 — intermediate turn wrappers.
  const turnCandidates = [];
  document.querySelectorAll('[data-turn="user"], [data-turn="assistant"]').forEach((el) => {
    if (!ccIsComposerChrome(el)) turnCandidates.push({ type: el.getAttribute("data-turn"), el });
  });
  messages = ccToMessages(turnCandidates, now);
  if (messages.length) return messages;

  // Tier 4 — legacy role attributes (older builds).
  const legacyCandidates = [];
  document.querySelectorAll("[data-message-author-role]").forEach((el) => {
    const role = el.getAttribute("data-message-author-role");
    if ((role === "user" || role === "assistant") && !ccIsComposerChrome(el)) {
      legacyCandidates.push({ type: role, el });
    }
  });
  messages = ccToMessages(legacyCandidates, now);
  if (messages.length) return messages;

  console.warn(
    "[ContextSync] ChatGPT scrape found 0 messages — selector drift likely. Counts: " +
    `unitKeys=${document.querySelectorAll("[data-content-search-unit-key], [data-chatgpt-search-unit-key]").length}, ` +
    `turnKey=${document.querySelectorAll("[data-turn-key]").length}, ` +
    `roleHeadings=${document.querySelectorAll("[data-conversation-role]").length}, ` +
    `turnAttr=${document.querySelectorAll("[data-turn]").length}, ` +
    `legacyRole=${document.querySelectorAll("[data-message-author-role]").length}`
  );
  return messages;
}

function isChatGPTConversationUrl() {
  const path = window.location.pathname.replace(/\/+$/, "");
  return /\/c\/(?!new(?:\/|$))[^/?#]+/.test(path);
}

function hasChatGPTMessageNodes() {
  return !!document.querySelector(
    '[data-content-search-unit-key], [data-chatgpt-search-unit-key],' +
    '[data-conversation-role], [data-turn], [data-message-author-role]'
  );
}

function hasChatGPTMessages() {
  // URL check prevents stale transcript nodes from a previous conversation
  // from keeping/exporting Export on a brand-new empty chat.
  return isChatGPTConversationUrl() && hasChatGPTMessageNodes();
}

// BLOCK C — Shared UI helpers
function showBanner(msg, isError = false) {
  document.getElementById("cc-banner")?.remove();
  const b = document.createElement("div");
  b.id = "cc-banner";
  Object.assign(b.style, {
    position: "fixed", top: "16px", left: "50%",
    transform: "translateX(-50%) translateY(-8px)",
    background: "#18181b", color: "#fafafa",
    fontFamily: "system-ui, sans-serif", fontSize: "13px", fontWeight: "500",
    padding: "10px 20px", borderRadius: "999px",
    border: `1px solid ${isError ? "#f43f5e" : "#3f3f46"}`,
    boxShadow: "0 8px 32px rgba(0,0,0,0.6)",
    zIndex: "2147483647", display: "flex", alignItems: "center", gap: "8px",
    opacity: "0", transition: "opacity 0.2s, transform 0.2s", whiteSpace: "nowrap",
  });
  b.innerHTML = isError
    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f43f5e" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>${msg}`
    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>${msg}`;
  document.body.appendChild(b);
  requestAnimationFrame(() => { b.style.opacity = "1"; b.style.transform = "translateX(-50%) translateY(0)"; });
  setTimeout(() => { b.style.opacity = "0"; setTimeout(() => b.remove(), 300); }, 3500);
}

function downloadCurrentChat() {
  const messages = scrapeCurrentConversation();
  if (!messages.length) { showBanner("No conversation found to download.", true); return; }
  const title = messages.find(m => m.type === "user")?.content?.slice(0, 60) || "conversation";
  const data = {
    id: `scraped_${Date.now()}`,
    title, url: window.location.href, messages,
    savedAt: new Date().toISOString(),
    source: "chatgpt", version: 1,
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${title.replace(/[^\w\d]+/g, "_").slice(0, 50)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function fallbackCopy(text) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy");
    ta.remove(); return ok;
  } catch { return false; }
}

function copyCurrentChat() {
  const messages = scrapeCurrentConversation();
  if (!messages.length) { showBanner("No conversation found to copy.", true); return; }
  const title = messages.find(m => m.type === "user")?.content?.slice(0, 60) || "conversation";
  const lines = [
    `[ChatGPT conversation: "${title}"]`,
    `[Copied: ${new Date().toLocaleString()}]`,
    "",
  ];
  for (const msg of messages) {
    lines.push(`${msg.type === "user" ? "User" : "ChatGPT"}: ${msg.content}`, "");
  }
  const text = lines.join("\n");
  (navigator.clipboard?.writeText(text) ?? Promise.reject(new Error("Clipboard API unavailable"))).then(
    () => showBanner("Conversation copied to clipboard"),
    () => {
      if (fallbackCopy(text)) showBanner("Conversation copied to clipboard");
      else showBanner("Copy failed — clipboard unavailable. Use Download instead.", true);
    }
  );
}

function sendFromThisPage(target) {
  if (!isChatGPTConversationUrl()) {
    showBanner("No conversation found on this page.", true);
    return;
  }
  const messages = scrapeCurrentConversation();
  if (!messages.length) { showBanner("No conversation found on this page.", true); return; }
  const title = messages.find(m => m.type === "user")?.content?.slice(0, 60) || "Untitled";
  const lines = [
    `[Context from ChatGPT conversation: "${title}"]`,
    `[Scraped: ${new Date().toLocaleString()}]`,
    "",
  ];
  for (const msg of messages) {
    lines.push(`${msg.type === "user" ? "User" : "ChatGPT"}: ${msg.content}`, "");
  }
  lines.push("---", "I'm continuing this conversation. What are your thoughts?");

  const context = lines.join("\n");
  // Route via background (tabs.create): window.open inside an async storage
  // callback loses user activation and is silently popup-blocked in Firefox.
  chrome.runtime.sendMessage({ action: "openAIWithContext", target, context }, (res) => {
    if (chrome.runtime.lastError || !res?.ok) showBanner("Failed to open target tab.", true);
  });
}

// AI options for ChatGPT panel (excludes ChatGPT itself)
const CC_AI_OPTIONS = [
  {
    id: "claude", label: "Claude", color: "#d97706", bg: "rgba(217,119,6,0.12)",
    svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M14.5 2C11 2 8.5 4.5 8.5 7.5c0 1.5.5 2.8 1.4 3.8L4 17.5l1.5 1.5 5.9-6.2c1 .9 2.3 1.4 3.6 1.4C18 14.2 20.5 11.7 20.5 8.5S18 2 14.5 2zm0 2c2.2 0 4 1.8 4 4s-1.8 4-4 4-4-1.8-4-4 1.8-4 4-4z" fill="#d97706"/></svg>`
  },
  {
    id: "gemini", label: "Gemini", color: "#4285F4", bg: "rgba(66,133,244,0.12)",
    svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 2C9.5 7.5 6.5 9.5 2 12c4.5 2.5 7.5 4.5 10 10 2.5-5.5 5.5-7.5 10-10-4.5-2.5-7.5-4.5-10-10z" fill="#4285F4"/></svg>`
  },
  {
    id: "deepseek", label: "DeepSeek", color: "#1A6BFF", bg: "rgba(26,107,255,0.12)",
    svg: `<svg width="14" height="14" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#1A6BFF"/><circle cx="12" cy="12" r="5" fill="white"/><circle cx="12" cy="12" r="2.5" fill="#1A6BFF"/></svg>`
  },
];

function ensureStyles() {
  if (document.getElementById("cc-styles")) return;
  const s = document.createElement("style");
  s.id = "cc-styles";
  s.textContent = `
    #cc-ask-ai-btn {
      display: inline-flex !important;
      align-items: center !important;
      gap: 5px !important;
      padding: 0 10px !important;
      height: 32px !important;
      background: transparent !important;
      border: 1px solid rgba(255,255,255,0.15) !important;
      border-radius: 8px !important;
      color: rgba(255,255,255,0.65) !important;
      cursor: pointer !important;
      font-family: system-ui, sans-serif !important;
      font-size: 12px !important;
      font-weight: 600 !important;
      transition: background 0.15s, border-color 0.15s, color 0.15s !important;
      flex-shrink: 0 !important;
      white-space: nowrap !important;
      outline: none !important;
      box-shadow: none !important;
      vertical-align: middle !important;
    }
    #cc-ask-ai-btn:hover {
      background: rgba(255,255,255,0.07) !important;
      border-color: rgba(255,255,255,0.3) !important;
      color: rgba(255,255,255,0.9) !important;
    }
    #cc-ask-ai-btn.cc-active {
      background: rgba(255,255,255,0.1) !important;
      border-color: rgba(255,255,255,0.35) !important;
      color: rgba(255,255,255,0.95) !important;
    }
    #cc-ask-ai-panel {
      position: fixed !important;
      background: #18181b !important;
      border: 1px solid rgba(255,255,255,0.1) !important;
      border-radius: 14px !important;
      padding: 8px !important;
      box-shadow: 0 8px 32px rgba(0,0,0,0.6), 0 0 0 1px rgba(0,0,0,0.1) !important;
      z-index: 2147483647 !important;
      display: none !important;
      flex-direction: column !important;
      gap: 3px !important;
      min-width: 210px !important;
      font-family: system-ui, sans-serif !important;
    }
    #cc-ask-ai-panel.cc-open {
      display: flex !important;
      animation: cc-pop 0.16s cubic-bezier(0.16,1,0.3,1) !important;
    }
    @keyframes cc-pop {
      from { opacity:0; transform:translateY(6px) scale(0.97); }
      to   { opacity:1; transform:translateY(0) scale(1); }
    }
    .cc-panel-hdr {
      font-size: 10px !important;
      font-weight: 700 !important;
      color: rgba(255,255,255,0.35) !important;
      text-transform: uppercase !important;
      letter-spacing: 0.8px !important;
      padding: 3px 8px 8px !important;
      border-bottom: 1px solid rgba(255,255,255,0.07) !important;
      margin-bottom: 2px !important;
    }
    .cc-ai-opt {
      display: flex !important;
      align-items: center !important;
      gap: 10px !important;
      width: 100% !important;
      padding: 8px 10px !important;
      background: transparent !important;
      border: none !important;
      border-radius: 8px !important;
      cursor: pointer !important;
      font-family: system-ui, sans-serif !important;
      transition: background 0.12s, transform 0.1s !important;
      text-align: left !important;
    }
    .cc-ai-opt:hover { background: rgba(255,255,255,0.06) !important; transform: translateX(2px) !important; }
    .cc-ai-opt:active { transform: scale(0.97) !important; }
    .cc-ai-ico {
      width: 28px !important; height: 28px !important;
      border-radius: 8px !important;
      display: flex !important; align-items: center !important; justify-content: center !important;
      flex-shrink: 0 !important;
    }
    .cc-ai-lbl { font-size: 13px !important; font-weight: 600 !important; color: rgba(255,255,255,0.9) !important; display:block !important; }
    .cc-ai-sub { font-size: 10px !important; color: rgba(255,255,255,0.4) !important; display:block !important; margin-top:1px !important; }
    .cc-arr { margin-left: auto !important; color: rgba(255,255,255,0.35) !important; flex-shrink: 0 !important; }
    .cc-divider { height: 1px !important; background: rgba(255,255,255,0.07) !important; margin: 3px 0 !important; }
    .cc-action-row {
      display: flex !important;
      gap: 4px !important;
      padding: 2px 2px 2px !important;
    }
    .cc-action-btn {
      flex: 1 !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      gap: 6px !important;
      padding: 7px 10px !important;
      background: transparent !important;
      border: 1px solid rgba(255,255,255,0.08) !important;
      border-radius: 8px !important;
      color: rgba(255,255,255,0.55) !important;
      cursor: pointer !important;
      font-family: system-ui, sans-serif !important;
      font-size: 11px !important;
      font-weight: 500 !important;
      transition: background 0.12s, color 0.12s, border-color 0.12s !important;
      white-space: nowrap !important;
    }
    .cc-action-btn:hover {
      background: rgba(255,255,255,0.07) !important;
      border-color: rgba(255,255,255,0.18) !important;
      color: rgba(255,255,255,0.9) !important;
    }
    .cc-action-btn:active { opacity: 0.75 !important; }
    #cc-ask-ai-btn.cc-floating { position: fixed !important; right: 16px !important; bottom: 96px !important; z-index: 2147483647 !important; background: #27272a !important; color: #fafafa !important; box-shadow: 0 4px 16px rgba(0,0,0,0.35) !important; }
  `;
  document.head.appendChild(s);
}

let _panel = null;
let _panelOpen = false;

function buildPanel() {
  const panel = document.createElement("div");
  panel.id = "cc-ask-ai-panel";

  const hdr = document.createElement("div");
  hdr.className = "cc-panel-hdr";
  hdr.textContent = "Send context to";
  panel.appendChild(hdr);

  for (const ai of CC_AI_OPTIONS) {
    const opt = document.createElement("button");
    opt.className = "cc-ai-opt";
    opt.type = "button";
    opt.innerHTML = `
      <span class="cc-ai-ico" style="background:${ai.bg}">${ai.svg}</span>
      <span>
        <span class="cc-ai-lbl">${ai.label}</span>
        <span class="cc-ai-sub">Open &amp; inject context</span>
      </span>
      <svg class="cc-arr" width="11" height="11" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>
      </svg>
    `;
    opt.addEventListener("mousedown", (e) => {
      e.preventDefault();
      closePanel();
      sendFromThisPage(ai.id);
    });
    panel.appendChild(opt);
  }

  const divider = document.createElement("div");
  divider.className = "cc-divider";
  panel.appendChild(divider);

  // ── Copy + Download inline row ──────────────────────────────────────────
  const actionRow = document.createElement("div");
  actionRow.className = "cc-action-row";

  const copyBtn = document.createElement("button");
  copyBtn.className = "cc-action-btn";
  copyBtn.type = "button";
  copyBtn.title = "Copy conversation to clipboard";
  copyBtn.innerHTML = `
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
    </svg>
    Copy
  `;
  copyBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    closePanel();
    copyCurrentChat();
  });

  const dlBtn = document.createElement("button");
  dlBtn.className = "cc-action-btn";
  dlBtn.type = "button";
  dlBtn.title = "Download conversation as JSON";
  dlBtn.innerHTML = `
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 3v12"/><path d="m7 10 5 5 5-5"/>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
    </svg>
    Download
  `;
  dlBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    closePanel();
    downloadCurrentChat();
  });

  actionRow.appendChild(copyBtn);
  actionRow.appendChild(dlBtn);
  panel.appendChild(actionRow);

  document.body.appendChild(panel);
  return panel;
}

function openPanel(btn) {
  if (!_panel) _panel = buildPanel();
  const r = btn.getBoundingClientRect();
  const panelH = 220;
  if (r.top > panelH + 10) {
    _panel.style.bottom = `${window.innerHeight - r.top + 8}px`;
    _panel.style.top = "auto";
  } else {
    _panel.style.top = `${r.bottom + 8}px`;
    _panel.style.bottom = "auto";
  }
  _panel.style.left = `${Math.min(r.left, window.innerWidth - 220)}px`;
  _panel.classList.add("cc-open");
  btn.classList.add("cc-active");
  _panelOpen = true;
}

function closePanel() {
  _panel?.classList.remove("cc-open");
  document.getElementById("cc-ask-ai-btn")?.classList.remove("cc-active");
  _panelOpen = false;
}

function createAskAIButton() {
  const btn = document.createElement("button");
  btn.id = "cc-ask-ai-btn";
  btn.type = "button";
  btn.title = "Send this conversation to another AI";
  btn.innerHTML = `
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>
    </svg>
    Export
  `;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    _panelOpen ? closePanel() : openPanel(btn);
  });
  if (!createAskAIButton._outsideBound) {
    createAskAIButton._outsideBound = true;
    document.addEventListener("click", (e) => {
      if (_panelOpen && !_panel?.contains(e.target) && !e.target.closest?.("#cc-ask-ai-btn")) closePanel();
    });
  }
  return btn;
}

// ChatGPT toolbar injection
function ccVisibleBtn() {
  const b = document.getElementById("cc-ask-ai-btn");
  if (!b || !b.isConnected) return null;
  return b.getClientRects().length > 0 ? b : null;
}

function findComposerForm() {
  const inp = findChatGPTInput();
  return inp?.closest?.("form") || null;
}

function findChatGPTSlot() {
  const liveBtn = (b) => !!b && b.isConnected && b.getClientRects().length > 0
    && b.getAttribute("aria-disabled") !== "true";
  let plusBtn = document.querySelector('button[data-testid="composer-plus-btn"]');
  if (!liveBtn(plusBtn)) {
    plusBtn = [...document.querySelectorAll("button[aria-label]")].find(b => liveBtn(b)
      && /add (photos|files|more)|attach|upload/i.test(b.getAttribute("aria-label") || ""));
  }
  if (!liveBtn(plusBtn)) {
    // Current composer: action buttons live in the editor's form; pick the
    // attach/plus-style button, never send/stop/voice controls.
    const form = findComposerForm();
    if (form) {
      const btns = [...form.querySelectorAll("button")].filter(liveBtn);
      plusBtn = btns.find(b => /add|attach|upload|plus|more/i.test(
        `${b.getAttribute("aria-label") || ""} ${b.getAttribute("data-testid") || ""}`))
        || btns.find(b => !/send|stop|voice|dictat|mic/i.test(
          `${b.getAttribute("aria-label") || ""} ${b.getAttribute("data-testid") || ""}`))
        || null;
    }
  }
  if (!liveBtn(plusBtn)) return null;
  return plusBtn.closest("span") || plusBtn.parentElement;
}

function injectFloatingButton() {
  if (!hasChatGPTMessages()) return false;
  if (ccVisibleBtn()) return true;
  document.getElementById("cc-ask-ai-btn")?.remove(); // stale/detached node
  ensureStyles();
  const btn = createAskAIButton();
  btn.classList.add("cc-floating");
  document.body.appendChild(btn);
  console.warn("[ContextSync] ChatGPT toolbar slot not found; Export mounted as floating fallback button.");
  return true;
}

function injectChatGPTButton() {
  if (!hasChatGPTMessages()) return false;
  const existing = ccVisibleBtn();
  const slot = findChatGPTSlot();
  if (!slot) return false;
  if (existing && !existing.classList.contains("cc-floating")) return true;
  existing?.remove(); // upgrade floating -> toolbar (no duplicates)
  ensureStyles();
  const btn = createAskAIButton();
  slot.parentElement?.insertBefore(btn, slot.nextSibling) || slot.parentElement?.appendChild(btn);
  return !!ccVisibleBtn();
}

// BLOCK D — Keep button alive
let _chatgptObserver = null;
let _injectAttempts = 0;
let _injectTimer = null;

function scheduleEnsureButton(delay) {
  clearTimeout(_injectTimer);
  _injectTimer = setTimeout(ensureChatGPTButton, delay);
}

function ensureChatGPTButton() {
  _injectTimer = null;
  if (!hasChatGPTMessages()) {
    document.getElementById("cc-ask-ai-btn")?.remove();
    if (_panelOpen) closePanel();
    watchForButtonRemoval();
    return;
  }
  const existing = ccVisibleBtn();
  if (existing && !existing.classList.contains("cc-floating")) {
    watchForButtonRemoval();
    return;
  }
  if (injectChatGPTButton()) { watchForButtonRemoval(); return; }
  if (_injectAttempts++ < 30) {
    scheduleEnsureButton(500);
    return;
  }
  // No toolbar slot after ~15 s: floating fallback, but keep trying (slower)
  // so a late-appearing composer slot upgrades it without a reload.
  if (!existing) injectFloatingButton();
  watchForButtonRemoval();
  scheduleEnsureButton(2000);
}

function retryInjectButton() {
  ensureChatGPTButton();
}

function watchForButtonRemoval() {
  if (_chatgptObserver) return;
  _chatgptObserver = new MutationObserver(() => {
    const btn = ccVisibleBtn();
    if (!hasChatGPTMessages()) {
      btn?.remove();
      if (_panelOpen) closePanel();
      return;
    }
    if (!btn) {
      _injectAttempts = 0;
      scheduleEnsureButton(300);
    } else if (btn.classList.contains("cc-floating")) {
      // Composer may have just mounted; try to upgrade (debounced).
      scheduleEnsureButton(1000);
    }
  });
  _chatgptObserver.observe(document.body, { childList: true, subtree: true });
}

// BLOCK E — Auto-save for popup display
const CC_STORAGE_KEY = "claude_conversations";

function scrapeAndSave() {
  const messages = scrapeCurrentConversation();
  if (!messages.length) return Promise.resolve({ ok: false, reason: "no messages" });
  const title = messages.find(m => m.type === "user")?.content?.slice(0, 60) || "ChatGPT conversation";
  const convId = `chatgpt_${window.location.href}`;
  const entry = {
    id: convId, title, url: window.location.href,
    messages, savedAt: new Date().toISOString(),
    source: "chatgpt", version: 1,
  };
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: "upsertConversation", conversation: entry }, (res) => {
      if (chrome.runtime.lastError || !res?.ok) { resolve({ ok: false, reason: res?.error || chrome.runtime.lastError?.message }); return; }
      resolve({ ok: true });
    });
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.action === "scrapeNow") {
    scrapeAndSave().then(sendResponse);
    return true;
  }
});

// BLOCK F — Entry point + SPA navigation (mirrors content.js)
// chatgpt.com navigates without reload (sidebar / new chat / first-send
// redirect to /c/<id>); without re-init the Export button is stranded on
// the previous conversation's composer until a manual reload.
let _lastHref = window.location.href;
let _navStarted = false;
function handleChatGPTNav() {
  if (window.location.href === _lastHref) return;
  _lastHref = window.location.href;
  _chatgptObserver?.disconnect();
  _chatgptObserver = null;
  clearTimeout(_injectTimer);
  _injectTimer = null;
  document.getElementById("cc-ask-ai-btn")?.remove();
  document.getElementById("cc-ask-ai-panel")?.remove();
  _panel = null;
  _panelOpen = false;
  _injectAttempts = 0;
  init();
}
function startNavWatch() {
  if (_navStarted) return;
  _navStarted = true;
  const navObserver = new MutationObserver(handleChatGPTNav);
  navObserver.observe(document.documentElement, { childList: true, subtree: false });
  // pushState navigations often produce no childList mutation on
  // documentElement, so also poll the URL (covers SPA nav the observer misses).
  setInterval(handleChatGPTNav, 1000);
}

function init() {
  startNavWatch();
  tryInjectContext();
  retryInjectButton();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}