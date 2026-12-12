"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(__dirname + "/server.js", "utf8");

function fixture(project = "acd-ai-community-staging", {
  consent = new Map(), liveTokens = new Map(),
  onChat, onVoice, failConsentRead = false,
} = {}) {
  const handlers = new Map();
  const providerCalls = [];
  const voiceTools = [];
  const redirectPolicies = [];
  const stateKey = (projectId, uid, scope) => JSON.stringify([projectId, uid, scope]);

  const db = {
    async connect() {
      return { query: db.query, release() {} };
    },
    async query(sql, params = []) {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
      const [projectId, uid, scope] = params;
      if (/SELECT scope, notice_version, granted, revision/.test(sql)) {
        if (failConsentRead) throw new Error("Fixture ledger unavailable");
        const rows = [...consent.values()].filter((row) =>
          row.projectId === projectId && row.uid === uid
          && (!scope || scope.includes(row.scope)));
        return { rows };
      }
      if (/INSERT INTO ai_provider_consents/.test(sql) ||
          /UPDATE ai_provider_consents/.test(sql)) {
        const [projectId, uid, scope, notice_version, granted, expected] = params;
        const key = stateKey(projectId, uid, scope);
        const previous = consent.get(key);
        if ((previous?.revision ?? 0) !== expected) return { rows: [] };
        const row = { projectId, uid, scope, notice_version, granted,
          revision: previous?.notice_version === notice_version &&
            previous?.granted === granted ? previous.revision : expected + 1 };
        consent.set(key, row);
        return { rows: [row] };
      }
      if (/INSERT INTO voice_live_sessions/.test(sql)) {
        const [hash, uid, , projectId, revision, noticeVersion] = params;
        const row = consent.get(stateKey(projectId, uid, "voiceRealtime"));
        if (!row?.granted || row.revision !== revision ||
            row.notice_version !== noticeVersion) return { rowCount: 0 };
        liveTokens.set(hash, { uid, projectId, revision });
        return { rowCount: 1 };
      }
      if (/FROM voice_live_sessions/.test(sql)) {
        const [hash, uid, projectId, revision] = params;
        const row = liveTokens.get(hash);
        if (/DELETE FROM/.test(sql)) {
          if (row?.uid !== uid || (row.projectId && row.projectId !== projectId)) {
            return { rowCount: 0 };
          }
          liveTokens.delete(hash);
          return { rowCount: 1 };
        }
        return { rowCount: row?.uid === uid && row.projectId === projectId &&
          row.revision === revision ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const express = () => ({
    set() {},
    use() {},
    get(path, handler) { handlers.set("GET " + path, handler); },
    post(path, handler) { handlers.set("POST " + path, handler); },
  });
  express.json = () => () => {};
  const provider = () => {
    providerCalls.push("chat");
    return onChat ? onChat() :
      { choices: [{ message: { content: '{"verdict":"Option A"}' } }] };
  };
  const imports = {
    express,
    cors: () => () => {},
    dotenv: { config() {} },
    openai: class {
      constructor(options) { redirectPolicies.push(options.fetchOptions?.redirect); }
      chat = { completions: { create: provider } };
      responses = { create: () => {
        providerCalls.push("decisionWebSearch");
        return { output_text: "Decision advice" };
      } };
    },
    pg: { Pool: class { constructor() { return db; } } },
    "firebase-admin/app": { getApps: () => [{}] },
    "firebase-admin/auth": {},
    "firebase-admin/firestore": {},
  };
  const context = vm.createContext({
    require(name) { return imports[name] ?? require(name); },
    process: { env: { FIREBASE_PROJECT_ID: project, OPENAI_API_KEY: "fixture" }, on() {} },
    setTimeout,
    clearTimeout,
    AbortController,
    AbortSignal,
    console: { log() {}, error() {} },
    fetch: async (url, options) => {
      redirectPolicies.push(options.redirect);
      if (url === "https://api.openai.com/v1/realtime/client_secrets") {
        providerCalls.push("voiceRealtime");
        voiceTools.push(JSON.parse(options.body).session.tools.map((tool) => tool.name));
        return { ok: true, json: onVoice ?? (async () => ({ value: "stub-secret" })) };
      }
      if (url === "https://api.openai.com/v1/responses") {
        providerCalls.push("voiceWebSearch");
        return { ok: true, json: async () => ({ output: [{ type: "message",
          content: [{ type: "output_text", text: "Weather advice" }] }] }) };
      }
      throw new Error("Unexpected synthetic request");
    },
  });
  assert.match(source, /void startServer\(\);\s*$/);
  vm.runInContext(source.replace(/void startServer\(\);\s*$/, ""), context);
  vm.runInContext(`
    requireVoiceUser = async (req, res, { includeClaims = false } = {}) => {
      const uid = req.headers.authorization?.replace(/^Bearer /, "");
      if (!uid) {
        res.status(401).json({error: "Authentication required"});
        return null;
      }
      return includeClaims ? {uid, isAnonymous:uid === "anonymous"} : uid;
    };
    voiceHasPro = async () => true;
  `, context);

  async function send(method, path, body, { uid = "owner", witness, query } = {}) {
    const handler = handlers.get(method + " " + path);
    assert.ok(handler, `Missing ${method} ${path}`);
    const headers = {};
    if (uid) headers.authorization = "Bearer " + uid;
    if (witness) headers["x-speakside-ai-consent"] = JSON.stringify(witness);
    const req = { body, query, headers, get: (name) => headers[name.toLowerCase()] };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      set() { return this; },
      setHeader() {},
      json(payload) { this.body = JSON.parse(JSON.stringify(payload)); return this; },
    };
    await handler(req, res);
    return res;
  }
  return { send, providerCalls, consent, liveTokens, voiceTools, redirectPolicies };
}

test("provider consent routes require the same signed-in account as the app", async () => {
  const api = fixture();
  const owner = { uid: "anonymous" };
  const permission = { scope: "homeAnalyze", granted: true, noticeVersion: 1, expectedRevision: 0 };

  const status = await api.send("GET", "/ai/provider-consent", undefined, owner);
  const update = await api.send("POST", "/ai/provider-consent", permission, owner);

  assert.equal(status.statusCode, 403);
  assert.equal(update.statusCode, 403);
  assert.equal(update.body.code, "AI_PROVIDER_ACCOUNT_REQUIRED");
  assert.equal(api.consent.size, 0);
  assert.deepEqual(api.providerCalls, []);
});

test("provider requests require the original signed-in account", async () => {
  const api = fixture();
  for (const [path, body] of [
    ["/analyze", { optionA: "Synthetic A", optionB: "Synthetic B" }],
    ["/decision-chat", {}],
    ["/voice/session", {}],
    ["/voice/live-tool", {}],
  ]) {
    const response = await api.send("POST", path, body, { uid: "anonymous" });
    assert.equal(response.statusCode, 403, path);
    assert.equal(response.body.code, "AI_PROVIDER_ACCOUNT_REQUIRED", path);
  }
  assert.deepEqual(api.providerCalls, []);
});

test("Analyze cannot send its options to a provider without a current grant", async () => {
  const api = fixture();
  const response = await api.send("POST", "/analyze", { optionA: "Launch", optionB: "Wait" });
  assert.equal(response.statusCode, 403);
  assert.equal(response.body.code, "AI_PROVIDER_CONSENT_REQUIRED");
  assert.equal(response.body.scope, "homeAnalyze");
  assert.deepEqual(api.providerCalls, []);
});

function deferred() {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
}

function change(api, scope, granted, expectedRevision = 0, options = {}) {
  return api.send("POST", "/ai/provider-consent",
    { scope, granted, noticeVersion: 1, expectedRevision }, options);
}

test("consent is explicit, project and owner scoped, and exact revisions cannot be replayed", async () => {
  const api = fixture();
  const secondary = fixture("acd-ai", { consent: api.consent });
  assert.equal((await api.send("GET", "/ai/provider-consent", {}, { uid: null })).statusCode, 401);
  assert.deepEqual((await api.send("GET", "/ai/provider-consent")).body.scopes.homeAnalyze,
    { granted: false, revision: 0 });
  assert.equal(api.consent.size, 0);
  assert.equal((await api.send("POST", "/ai/provider-consent", {
    scope: "homeAnalyze", granted: true, noticeVersion: 0, expectedRevision: 0,
  })).statusCode, 400);
  const grant = await change(api, "homeAnalyze", true);
  assert.equal(grant.statusCode, 200);
  assert.deepEqual(grant.body.scopes.homeAnalyze, { granted: true, revision: 1 });

  const content = { optionA: "Launch", optionB: "Wait" };
  const opts = { witness: { homeAnalyze: 1 } };
  assert.equal((await api.send("POST", "/analyze", content, {
    ...opts, uid: "other-owner",
  })).statusCode, 403);
  assert.equal((await secondary.send("POST", "/analyze", content, opts)).statusCode, 403);
  assert.equal((await api.send("POST", "/analyze", content, opts)).statusCode, 200);
  assert.deepEqual(api.providerCalls, ["chat"]);

  const revoke = await change(api, "homeAnalyze", false, 1);
  assert.deepEqual(revoke.body.scopes.homeAnalyze, { granted: false, revision: 2 });
  const stale = await change(api, "homeAnalyze", true, 1);
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.body.code, "AI_PROVIDER_CONSENT_CONFLICT");
  assert.equal((await api.send("POST", "/analyze", content, opts)).statusCode, 403);
  assert.deepEqual((await change(api, "homeAnalyze", true, 2)).body.scopes.homeAnalyze,
    { granted: true, revision: 3 });
  assert.equal((await api.send("POST", "/analyze", content, opts)).statusCode, 403);
  assert.deepEqual(api.providerCalls, ["chat"]);
});

test("Decision Chat requires its own permission and live search separately requires an exact witness", async () => {
  const api = fixture();
  const body = { optionA: "Launch", optionB: "Wait", message: "Find current prices", analysis: {} };
  await change(api, "homeAnalyze", true);
  const denied = await api.send("POST", "/decision-chat", body, { witness: { homeAnalyze: 1 } });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.scope, "decisionChat");

  await change(api, "decisionChat", true);
  await change(api, "decisionWebSearch", true);
  const baseOnly = await api.send("POST", "/decision-chat", body, { witness: { decisionChat: 1 } });
  assert.equal(baseOnly.statusCode, 200);
  assert.equal(baseOnly.body.webUsed, false);
  assert.deepEqual(api.providerCalls, ["chat"]);

  const search = await api.send("POST", "/decision-chat", body,
    { witness: { decisionChat: 1, decisionWebSearch: 1 } });
  assert.equal(search.statusCode, 200);
  assert.deepEqual(api.providerCalls, ["chat", "decisionWebSearch"]);
});

test("provider transports refuse redirects for consent-bound requests", async () => {
  const api = fixture();
  await change(api, "voiceRealtime", true);
  await change(api, "voiceWebSearch", true);
  const options = { witness: { voiceRealtime: 1, voiceWebSearch: 1 } };
  const created = await api.send("POST", "/voice/session", { language: "ro" }, options);
  assert.equal(created.statusCode, 200);
  const tool = await api.send("POST", "/voice/live-tool", {
    tool: "get_live_weather",
    arguments: { location: "fixture" },
    live_session_token: created.body.live_session_token,
  }, options);
  assert.equal(tool.statusCode, 200);
  assert.deepEqual(api.redirectPolicies, ["error", "error", "error"]);
});

test("Voice Realtime grants cannot imply live tools or revive an old token after consent changes", async () => {
  const api = fixture();
  assert.equal((await api.send("GET", "/voice/status")).statusCode, 200);
  const denied = await api.send("POST", "/voice/session", { language: "ro" });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.scope, "voiceRealtime");
  assert.deepEqual(api.providerCalls, []);

  await change(api, "voiceRealtime", true);
  const mint = { witness: { voiceRealtime: 1 } };
  const created = await api.send("POST", "/voice/session", { language: "ro" }, mint);
  assert.equal(created.statusCode, 200);
  assert.equal(created.body.client_secret, "stub-secret");
  assert.deepEqual(api.voiceTools, [["get_local_datetime"]]);
  const token = created.body.live_session_token;
  const tool = { tool: "get_live_weather", arguments: { location: "fixture" },
    live_session_token: token };
  const missingTool = await api.send("POST", "/voice/live-tool", tool, mint);
  assert.equal(missingTool.body.scope, "voiceWebSearch");
  assert.deepEqual(api.providerCalls, ["voiceRealtime"]);

  await change(api, "voiceWebSearch", true);
  const live = { witness: { voiceRealtime: 1, voiceWebSearch: 1 } };
  assert.equal((await api.send("POST", "/voice/live-tool", tool, live)).statusCode, 200);
  assert.deepEqual(api.providerCalls, ["voiceRealtime", "voiceWebSearch"]);

  await change(api, "voiceRealtime", false, 1);
  const status = await api.send("GET", "/voice/status", {}, mint);
  assert.equal(status.statusCode, 403);
  assert.equal(status.body.scope, "voiceRealtime");
  assert.equal((await api.send("POST", "/voice/live-tool", tool, live)).statusCode, 403);

  await change(api, "voiceRealtime", true, 2);
  const revived = await api.send("POST", "/voice/live-tool", tool,
    { witness: { voiceRealtime: 3, voiceWebSearch: 1 } });
  assert.equal(revived.body.error, "VOICE_LIVE_SESSION_INVALID");
  assert.deepEqual(api.providerCalls, ["voiceRealtime", "voiceWebSearch"]);

  assert.equal((await api.send("POST", "/voice/live-end", {
    live_session_token: token,
  }, { uid: "other-owner" })).statusCode, 200);
  assert.equal(api.liveTokens.size, 1);
  assert.equal((await api.send("POST", "/voice/live-end", { live_session_token: token })).statusCode, 200);
  assert.equal(api.liveTokens.size, 0);
  assert.equal((await api.send("POST", "/voice/session", { language: "ro" },
    { witness: { voiceRealtime: 3, voiceWebSearch: 1 } })).statusCode, 200);
  assert.deepEqual(api.voiceTools.at(-1), ["get_local_datetime", "get_live_weather", "search_live_web"]);
});

test("revocation during provider processing drops the old reply or Realtime secret", async () => {
  const chatDispatched = deferred();
  const chatResult = deferred();
  const voiceRead = deferred();
  const voiceResult = deferred();
  const api = fixture(undefined, {
    onChat() {
      chatDispatched.resolve();
      return chatResult.promise;
    },
    onVoice() {
      voiceRead.resolve();
      return voiceResult.promise;
    },
  });
  await change(api, "homeAnalyze", true);
  await change(api, "voiceRealtime", true);

  const analysis = api.send("POST", "/analyze", { optionA: "Launch", optionB: "Wait" },
    { witness: { homeAnalyze: 1 } });
  await chatDispatched.promise;
  assert.equal((await change(api, "homeAnalyze", false, 1)).statusCode, 200);
  chatResult.resolve({ choices: [{ message: { content: '{"verdict":"Option A"}' } }] });
  const deniedAnalysis = await analysis;
  assert.equal(deniedAnalysis.statusCode, 403);
  assert.equal(deniedAnalysis.body.verdict, undefined);

  const mint = api.send("POST", "/voice/session", { language: "ro" },
    { witness: { voiceRealtime: 1 } });
  await voiceRead.promise;
  assert.equal((await change(api, "voiceRealtime", false, 1)).statusCode, 200);
  voiceResult.resolve({ value: "stub-secret" });
  const deniedMint = await mint;
  assert.equal(deniedMint.statusCode, 403);
  assert.equal(deniedMint.body.client_secret, undefined);
  assert.equal(api.liveTokens.size, 0);
});

test("an unavailable consent authority fails closed without fallback or provider dispatch", async () => {
  const api = fixture(undefined, { failConsentRead: true });
  const response = await api.send("POST", "/analyze", { optionA: "Launch", optionB: "Wait" },
    { witness: { homeAnalyze: 1 } });
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.code, "AI_PROVIDER_CONSENT_UNAVAILABLE");
  assert.deepEqual(api.providerCalls, []);
});
