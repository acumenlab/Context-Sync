// Headless tests for background.js message handlers (no browser needed).
// Run: npm test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadBackground({ fetchImpl } = {}) {
  let store = {};
  let listener = null;
  let failNextSet = false;
  const tabs = [];
  const chrome = {
    runtime: {
      lastError: null,
      onMessage: { addListener: (f) => { listener = f; } },
    },
    storage: {
      local: {
        // Deep-clone on get/set, mirroring real storage serialization semantics.
        get: (keys, cb) => {
          const out = {};
          for (const k of [].concat(keys)) if (k in store) out[k] = structuredClone(store[k]);
          cb?.(out);
          return Promise.resolve(out);
        },
        set: (obj, cb) => {
          if (failNextSet) {
            failNextSet = false;
            chrome.runtime.lastError = { message: "QUOTA_BYTES" };
            cb?.();
            chrome.runtime.lastError = null;
            return;
          }
          for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v);
          cb?.();
        },
        remove: (keys, cb) => { for (const k of [].concat(keys)) delete store[k]; cb?.(); },
      },
    },
    tabs: {
      create: (opts, cb) => { tabs.push(opts); cb({ id: 42 }); },
      query: (_q, cb) => cb([]),
      sendMessage: (_id, _m, cb) => cb({}),
    },
  };
  const ctx = vm.createContext({
    chrome, console, setTimeout,
    fetch: fetchImpl ?? (async () => { throw new Error("unexpected fetch"); }),
  });
  vm.runInContext(readFileSync(join(root, "background.js"), "utf8"), ctx);
  const send = (m) => new Promise((resolve) => listener(m, {}, resolve));
  return { send, store: () => store, tabs, failNextSet: () => { failNextSet = true; } };
}

const conv = (i, ts) => ({
  id: `id${i}`, title: `t${i}`, url: `https://claude.ai/chat/${i}`,
  messages: [{ type: "user", content: "hi" }],
  savedAt: new Date(ts).toISOString(), source: "claude", version: 1,
});

test("openAIWithContext: all targets store pending + open correct URL", async () => {
  const bg = loadBackground();
  const urls = { claude: "https://claude.ai/new", gemini: "https://gemini.google.com/app", chatgpt: "https://chatgpt.com/", deepseek: "https://chat.deepseek.com/" };
  for (const [target, url] of Object.entries(urls)) {
    const res = await bg.send({ action: "openAIWithContext", target, context: `CTX-${target}` });
    assert.equal(res.ok, true);
    assert.equal(bg.store().pending_context_inject.target, target);
    assert.equal(bg.store().pending_context_inject.context, `CTX-${target}`);
    assert.equal(bg.tabs.at(-1).url, url);
  }
});

test("openAIWithContext: unknown target and empty context rejected", async () => {
  const bg = loadBackground();
  assert.equal((await bg.send({ action: "openAIWithContext", target: "nope", context: "x" })).ok, false);
  assert.equal((await bg.send({ action: "openAIWithContext", target: "claude", context: "" })).ok, false);
  assert.equal(bg.tabs.length, 0);
});

test("upsertConversation: invalid rejected, 50-cap keeps newest, same url+source replaces preserving id", async () => {
  const bg = loadBackground();
  assert.equal((await bg.send({ action: "upsertConversation", conversation: { foo: 1 } })).ok, false);
  for (let i = 0; i < 55; i++) await bg.send({ action: "upsertConversation", conversation: conv(i, 1_000_000 + i * 1000) });
  let all = bg.store().claude_conversations;
  assert.equal(all.length, 50);
  assert.equal(all[0].id, "id54");
  await bg.send({ action: "upsertConversation", conversation: { ...conv(999, 2_000_000), url: "https://claude.ai/chat/54", id: "randomNEW" } });
  all = bg.store().claude_conversations;
  assert.equal(all.length, 50);
  assert.equal(all.find((c) => c.url.endsWith("/54")).id, "id54");
});

test("upsertConversation: quota failure surfaced, store not mutated (deep-clone semantics)", async () => {
  const bg = loadBackground();
  await bg.send({ action: "upsertConversation", conversation: conv(1, 1000) });
  bg.failNextSet();
  const res = await bg.send({ action: "upsertConversation", conversation: conv(2, 2000) });
  assert.equal(res.ok, false);
  assert.match(res.error, /QUOTA/);
  assert.equal(bg.store().claude_conversations.length, 1);
});

test("deleteConversation / clearConversations", async () => {
  const bg = loadBackground();
  await bg.send({ action: "upsertConversation", conversation: conv(1, 1000) });
  await bg.send({ action: "upsertConversation", conversation: conv(2, 2000) });
  await bg.send({ action: "deleteConversation", id: "id1" });
  assert.deepEqual(bg.store().claude_conversations.map((c) => c.id), ["id2"]);
  await bg.send({ action: "clearConversations" });
  assert.equal(bg.store().claude_conversations.length, 0);
});

test("compressMessage: no key -> no fetch; stored key -> fetch happens", async () => {
  let fetchCalls = 0;
  const bg = loadBackground({
    fetchImpl: async () => { fetchCalls++; return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "COMPRESSED" }] } }] }) }; },
  });
  const noKey = await bg.send({ action: "compressMessage", type: "user", content: "x".repeat(200) });
  assert.equal(noKey.ok, false);
  assert.match(noKey.error, /No Gemini API key/);
  assert.equal(fetchCalls, 0);
  bg.store().gemini_api_key = "TESTKEY";
  const withKey = await bg.send({ action: "compressMessage", type: "user", content: "hello ".repeat(30) });
  assert.equal(withKey.ok, true);
  assert.equal(withKey.compressed, "COMPRESSED");
  assert.equal(fetchCalls, 1);
});
