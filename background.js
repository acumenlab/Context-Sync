// background.js

const STORAGE_KEY = "claude_conversations";
const PENDING_INJECT_KEY = "pending_context_inject";

const GEMINI_API_KEY = ""; // keep as is
const GEMINI_API_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent";

// ── Gemini API call ─────────────────────────────────────────────
async function getGeminiApiKey() {
  // Prefer a user-supplied key from storage (set via popup); fall back to the
  // source constant for backwards compatibility. Never hard-code keys in source.
  try {
    const stored = await chrome.storage.local.get(["gemini_api_key"]);
    return stored?.gemini_api_key || GEMINI_API_KEY || "";
  } catch { return GEMINI_API_KEY || ""; }
}

async function callGemini(systemPrompt, userPrompt) {
  const apiKey = await getGeminiApiKey();
  if (!apiKey) {
    throw new Error("No Gemini API key");
  }

  const res = await fetch(`${GEMINI_API_URL}?key=${apiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 1024 },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(errText);
  }

  const data = await res.json();
  return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
}

// ── AI target URLs ──────────────────────────────────────────────
const AI_URLS = {
  claude:   "https://claude.ai/new",
  gemini:   "https://gemini.google.com/app",
  chatgpt:  "https://chatgpt.com/",
  deepseek: "https://chat.deepseek.com/",
};

// ── Message listener ────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.action) {

    // ── Compress a single message via Gemini ──────────────────────
    case "compressMessage": {
      const { type, content } = message;

      const systemPrompt =
        type === "assistant"
          ? "Compress assistant message (technical, lossless)."
          : "Compress user message (preserve intent).";

      callGemini(systemPrompt, content)
        .then((compressed) => {
          sendResponse({ ok: true, compressed: compressed || content });
        })
        .catch((err) => {
          sendResponse({ ok: false, compressed: null, error: err.message });
        });

      return true;
    }

    // ── Scrape active tab (any supported AI site) ─────────────────
    case "scrapeActiveTab": {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs[0];
        if (!tab?.url) { sendResponse({ ok: false, error: "No active tab" }); return; }

        const supported = ["claude.ai", "gemini.google.com", "chatgpt.com", "chat.deepseek.com"];
        const isSupported = supported.some(h => tab.url.includes(h));
        if (!isSupported) { sendResponse({ ok: false, error: "Unsupported site" }); return; }

        chrome.tabs.sendMessage(tab.id, { action: "scrapeNow" }, (response) => {
          if (chrome.runtime.lastError) {
            sendResponse({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          sendResponse({ ok: true, response });
        });
      });
      return true;
    }

    // ── Single-writer conversation storage ────────────────────────
    // All content scripts/popup mutate conversations through here so the
    // get-modify-set race between tabs cannot lose updates, the 50-cap is
    // applied in exactly one place, and quota errors are reported.
    case "upsertConversation": {
      const conv = message.conversation;
      if (!conv || typeof conv !== "object" || !conv.url || !Array.isArray(conv.messages)) {
        sendResponse({ ok: false, error: "Invalid conversation" });
        return true;
      }
      chrome.storage.local.get([STORAGE_KEY], (res) => {
        if (chrome.runtime.lastError) { sendResponse({ ok: false, error: chrome.runtime.lastError.message }); return; }
        const all = Array.isArray(res[STORAGE_KEY]) ? res[STORAGE_KEY] : [];
        const idx = all.findIndex(c => c.id === conv.id || (c.url === conv.url && (c.source || "") === (conv.source || "")));
        const entry = idx >= 0 ? { ...conv, id: all[idx].id } : conv;
        if (idx >= 0) all[idx] = entry; else all.push(entry);
        const trimmed = all
          .slice()
          .sort((a, b) => new Date(b.savedAt || 0) - new Date(a.savedAt || 0))
          .slice(0, 50);
        chrome.storage.local.set({ [STORAGE_KEY]: trimmed }, () => {
          if (chrome.runtime.lastError) { sendResponse({ ok: false, error: chrome.runtime.lastError.message }); return; }
          sendResponse({ ok: true, count: trimmed.length });
        });
      });
      return true;
    }

    case "deleteConversation": {
      chrome.storage.local.get([STORAGE_KEY], (res) => {
        const updated = (res[STORAGE_KEY] || []).filter(c => c.id !== message.id);
        chrome.storage.local.set({ [STORAGE_KEY]: updated }, () => {
          if (chrome.runtime.lastError) { sendResponse({ ok: false, error: chrome.runtime.lastError.message }); return; }
          sendResponse({ ok: true, count: updated.length });
        });
      });
      return true;
    }

    case "clearConversations": {
      chrome.storage.local.set({ [STORAGE_KEY]: [] }, () => {
        if (chrome.runtime.lastError) { sendResponse({ ok: false, error: chrome.runtime.lastError.message }); return; }
        sendResponse({ ok: true, count: 0 });
      });
      return true;
    }

    // ── Open target AI with context injected ─────────────────────
    case "openAIWithContext": {
      const { target, context } = message;

      if (!AI_URLS[target]) {
        sendResponse({ ok: false, error: "Unknown AI target" });
        return true;
      }

      // Store the pending context so the injector content script can pick it up
      // Using chrome.storage.local (not .session) for reliable cross-context access in MV3
      if (!context) { sendResponse({ ok: false, error: "Empty context" }); return true; }
      chrome.storage.local.set({ [PENDING_INJECT_KEY]: { target, context, ts: Date.now() } }, () => {
        if (chrome.runtime.lastError) { sendResponse({ ok: false, error: chrome.runtime.lastError.message }); return; }
        chrome.tabs.create({ url: AI_URLS[target] }, (tab) => {
          if (chrome.runtime.lastError || !tab) { sendResponse({ ok: false, error: chrome.runtime.lastError?.message || "Tab creation failed" }); return; }
          sendResponse({ ok: true, tabId: tab.id });
        });
      });

      return true;
    }

    default:
      break;
  }
});