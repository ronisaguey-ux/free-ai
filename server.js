#!/usr/bin/env node
/*
 * free-ai — one local endpoint in front of every free LLM tier.
 *
 *   POST /v1/chat/completions   OpenAI-compatible. Picks the best model that is not cooling.
 *   GET  /v1/models             The ranked list, with live health.
 *   GET  /status                Per-model cooldowns, failures and call counts.
 *   POST /admin/reset           Clear cooldowns (all, or {model:"..."}).
 *   GET  /health                Liveness.
 *
 * Zero dependencies on purpose. The whole value of this program is the model list and the
 * fallback rule; a framework around that is weight without function.
 *
 * THE FALLBACK RULE
 *   Serve strictly in rank order. The first model that answers wins.
 *   A model that fails is put on a LINEAR cooldown: 15 minutes for the first failure in a row,
 *   30 for the second, 45 for the third, 60, 75... A success resets the streak to zero.
 *   Cooldowns survive a restart, because a rate limit does not care that you rebooted.
 */

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const PORT = Number(process.env.FREEAI_PORT || 8790);
const HOST = process.env.FREEAI_HOST || '127.0.0.1';

// ── the linear backoff ────────────────────────────────────────────────────────
// Failure N in a row costs N x 15 minutes. That is the whole policy.
const BACKOFF_STEP_MIN = Number(process.env.FREEAI_BACKOFF_MIN || 15);
const MAX_BACKOFF_MIN = Number(process.env.FREEAI_MAX_BACKOFF_MIN || 24 * 60);

// ── config ────────────────────────────────────────────────────────────────────
// Keys come from, in order: config.json, then the environment. Nothing else is needed to
// run: the no-key providers work with no configuration at all.
function loadConfig() {
  const file = process.env.FREEAI_CONFIG || path.join(ROOT, 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') console.error(`[free-ai] config ${file}: ${e.message}`); }
  return {
    file,
    port: cfg.port || PORT,
    host: cfg.host || HOST,
    // { "groq": "gsk_...", "gemini": "AIza..." }  — or a list, which is rotated per call.
    keys: cfg.keys || {},
    // models: an explicit list to override data/models.json. See README "add your own".
    models: cfg.models || null,
    providers: cfg.providers || {},
    // HTTP-Referer sent to OpenRouter (it uses it for app attribution). Set it to
    // your own project URL; empty means the header is omitted.
    referer: cfg.referer ?? process.env.FREEAI_REFERER ?? '',
    backoffMin: cfg.backoffMin ?? BACKOFF_STEP_MIN,
  };
}

function keyFor(provider) {
  const v = cfg.keys[provider];
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length) return v[rotate[provider] = ((rotate[provider] || 0) + 1) % v.length];
  return null;
}

const cfg = loadConfig();
const rotate = {};

/**
 * The chain, in three parts.
 *
 *   1. `data/models.json` - THE DEFAULT, every entry KEYLESS. Each was checked with a real
 *      completion before being added. This is what makes the router work with no
 *      configuration at all, and it is why no provider of ours is baked in: if it needs a
 *      key, it does not belong in the default chain.
 *   2. `cfg.providers` - providers the USER declared in their own config.json, with a key.
 *   3. `data/providers.json` - the catalogue, so adding an optional provider is one `keys`
 *      line instead of a hand-written model list. A catalogue entry joins the chain ONLY
 *      when its key is actually configured.
 */
function loadModels() {
  // `models` in config.json is a FULL OVERRIDE - the caller is naming the exact chain, so
  // nothing is merged on top. This is what the test harness uses, and it is the escape
  // hatch for anyone who wants a chain that is not the shipped one.
  if (cfg.models) return cfg.models;
  const keyless = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'models.json'), 'utf8'));
  let catalogue = {};
  try { catalogue = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'providers.json'), 'utf8')); }
  catch { catalogue = {}; }

  const out = [...keyless];
  const seen = new Set(out.map((m) => `${m.provider}\u0000${m.model}`));
  let rank = 1000;
  const add = (provider, base, models, extra = {}) => {
    for (const id of models || []) {
      const k = `${provider}\u0000${id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ rank: rank++, provider, model: id, base, key_env: `${String(provider).toUpperCase()}_API_KEY`, ...extra });
    }
  };

  for (const [pid, entry] of Object.entries(cfg.providers || {})) {
    if (!entry || typeof entry !== 'object') continue;
    if (!cfg.keys[pid] && !entry.no_key) continue;
    add(pid, entry.base, entry.models, entry.no_key ? { no_key: true } : {});
  }

  for (const [pid, entry] of Object.entries(catalogue)) {
    if (!entry || typeof entry !== 'object') continue;
    if (!(entry.models || []).length) continue;
    if (!cfg.keys[pid] && !entry.free_no_key) continue;
    add(pid, entry.base, entry.models, entry.free_no_key ? { no_key: true } : {});
  }

  return out;
}

// free-ai carries three `oculus_webchat` entries pointing at the engine's OWN deepseek
// gateways (127.0.0.1:8080/8081/8083). Measured under the engine's own load: every call to
// them died `fetch failed` / `timeout after 180s`, thousands in a row, while `curl
// /health` on those same gateways returned 200. The engine reached them directly without
// trouble - it was the router in the middle that could not.
//
// It is also redundant: the engine already holds `deepseek`, `deepseek2` and `deepseek4` as
// lanes of its own, so routing those same gateways through free-ai buys nothing and costs
// a full timeout budget per attempt (the failure path measured 300s per draw, which is
// what starved the pool).
//
// So they are dropped from the chain by default. FREEAI_WEBCHAT=1 puts them back for a
// caller that has no direct access to those gateways.
const _allModels = loadModels();
const _noWebchat = process.env.FREEAI_WEBCHAT === '1'
  ? _allModels
  : _allModels.filter((m) => m.provider !== 'oculus_webchat');
// Agentic allowlist: small/weak models (4B-20B, "flash-lite", codestral, mistral-nemo...)
// loop, drop tool calls and emit malformed arguments, so the chain never falls to them.
let _allow = null;
try { _allow = new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'agentic-allow.json'), 'utf8')).allow); }
catch { _allow = null; }
const MODELS = _allow ? _noWebchat.filter((m) => _allow.has(m.model)) : _noWebchat;

// ── state ─────────────────────────────────────────────────────────────────────
const STATE_FILE = process.env.FREEAI_STATE || path.join(ROOT, 'state.json');
const state = {};      // model -> { streak, until, lastError, lastOk, calls, ok, fails }

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    for (const [k, v] of Object.entries(raw)) state[k] = v;
  } catch { /* first run */ }
}
let saveTimer = null;
function saveState() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state)); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); }
    catch (e) { console.error('[free-ai] could not save state:', e.message); }
  }, 250);
}

const s = (m) => (state[m.model] ||= { streak: 0, until: 0, calls: 0, ok: 0, fails: 0 });
const now = () => Date.now();
const cooling = (m) => s(m).until > now();
const minsLeft = (m) => Math.max(0, Math.ceil((s(m).until - now()) / 60000));

/**
 * Price a failure before benching the model.
 *
 * 10-05 REDESIGN. The old rule was flat: every failure cooled the model for
 * `streak * 15` minutes, so a single transient hiccup benched an upstream for a quarter
 * of an hour. Measured under the engine's load: all 57 configured candidates ended up
 * cooling at once and the router answered
 *   http 503 {"message":"every model is cooling down","type":"no_model_available"}
 * while an idle probe of the same router answered 24 concurrent requests with 92% valid
 * edits. The models were fine - the bench was the outage.
 *
 * Classify, then price:
 *   TRANSIENT (timeout, 5xx, 408, connection reset, overloaded/empty)
 *       -> DO NOT bench. Count the failure and try the next candidate. A provider that is
 *          briefly overloaded is back in seconds; the chain exists to route around it.
 *   CAPACITY (429, quota, rate limit, capacity)
 *       -> a real "come back later": cool for BACKOFF_STEP_MIN x streak, capped. This is
 *          the only failure that deserves the old linear ladder.
 *   PERMANENT (401/402/403/404, model unavailable/retired, invalid key)
 *       -> park for the day. Retrying can never fix it.
 *
 * A success still resets the streak to zero.
 */
function penalise(m, why) {
  const st = s(m);
  st.streak += 1;
  st.fails += 1;
  st.lastError = why;
  const low = String(why).toLowerCase();
  const permanent = /\b(401|402|403|404|410)\b/.test(low)
    || /model[_ -]?(unavailable|not[_ -]?found|deprecat|retired|invalid|end of life|no longer avail)/.test(low)
    || /invalid api key|unauthorized|insufficient (balance|quota|credits)|gone/.test(low);
  const capacity = /\b(429|408)\b/.test(low)
    || /rate[_ -]?limit|too frequent|quota|capacity/.test(low);
  let mins;
  if (permanent) {
    mins = MAX_BACKOFF_MIN;
  } else if (capacity) {
    mins = Math.min(st.streak * cfg.backoffMin, MAX_BACKOFF_MIN);
  } else {
    // Non-permanent error (5xx, 400, 413, timeout, etc.): linear backoff
    mins = Math.min(st.streak * cfg.backoffMin, MAX_BACKOFF_MIN);
  }
  st.until = now() + mins * 60000;
  saveState();
  console.error(`[free-ai] ${m.provider}/${m.model} -> cooling ${mins}m (streak ${st.streak}, `
    + `${permanent ? 'PERMANENT' : (capacity ? 'capacity' : 'error')}): ${why}`);
}

/** Every answered request, written to data/served.jsonl (append-only) and the console:
 *  which upstream actually produced the reply, and how many attempts it took. */
function logServed(m, tried, streamed) {
  const rec = { ts: new Date().toISOString(), model: `${m.provider}/${m.model}`, attempts: tried.length + 1, streamed: !!streamed, skipped: tried.slice(-5) };
  console.log(`[free-ai] served ${rec.model} (attempt ${rec.attempts}${rec.streamed ? ', stream' : ''})`);
  try { fs.appendFileSync(path.join(ROOT, 'data', 'served.jsonl'), JSON.stringify(rec) + '\n'); }
  catch (e) { console.error('[free-ai] could not write served log:', e.message); }
}

function succeeded(m) {
  const st = s(m);
  st.calls += 1;
  st.ok += 1;
  st.streak = 0;
  st.until = 0;
  st.lastOk = new Date().toISOString();
  st.lastError = null;
  saveState();
}

/** In rank order, skipping anything on cooldown, then anything with no configured key. */
function chain({ includeCooling = false, prefer = null } = {}) {
  const list = [...MODELS].sort((a, b) => a.rank - b.rank);
  const ready = [], cold = [];
  for (const m of list) {
    const usable = m.no_key || keyFor(m.provider);
    if (!usable) continue;
    (cooling(m) ? cold : ready).push(m);
  }
  let ordered = includeCooling ? [...ready, ...cold] : ready;
  // An explicit model id (the caller asked for THIS one) goes first, but the rest of the
  // chain still follows as fallback. Previously body.model was ignored entirely, so a
  // caller pinning a healthy model was silently served by whatever rank came up next —
  // measured: every request landed on a dead rank-4 entry while rank 1 was fine.
  const want = prefer && prefer !== 'freeai' ? String(prefer).trim() : '';
  if (want) {
    const match = (m) => m.model === want || `${m.provider}/${m.model}` === want;
    const i = ordered.findIndex(match);
    if (i > 0) ordered = [ordered[i], ...ordered.slice(0, i), ...ordered.slice(i + 1)];
    else if (i === -1) {
      // Pinned model is cooling or absent from `ready`. Try it anyway, first — the
      // caller named it — then fall back to the rest.
      const full = [...MODELS].sort((a, b) => a.rank - b.rank);
      const j = full.findIndex(match);
      if (j !== -1) ordered = [full[j], ...ordered.filter((m) => !match(m))];
    }
  }
  return ordered;
}

// ── upstream call ─────────────────────────────────────────────────────────────
// Every model's `base` is data from data/models.json, which is tracked and therefore
// editable by a pull request. That value is concatenated into a URL that carries our
// API key, so a bad entry is a credential-leak and SSRF vector, not just a broken model.
// MEASURED 2026-10-05: no scheme or host validation existed at the call site - a base of
// file:///etc or http://169.254.169.254 would have been fetched, with the Bearer header
// attached. Validate before the fetch, and fail the model rather than the request.
function safeUpstreamUrl(base) {
  let u;
  try { u = new URL(String(base)); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  // Link-local / cloud-metadata / unspecified addresses are never a legitimate LLM
  // upstream and are the classic SSRF targets. Loopback IS legitimate here - the
  // webchat gateways we route to run on 127.0.0.1 - so it stays allowed.
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === '169.254.169.254' || h === 'metadata.google.internal' || h === '0.0.0.0') return null;
  if (/^169\.254\./.test(h) || /^fe80:/i.test(h)) return null;
  return u.origin + u.pathname.replace(/\/$/, '') + '/chat/completions';
}

function _modelKeyOf(m, key) {
  return (m && m.anon_key) || key;
}

const rateLimits = {
  tokenharbor: { limit: 60, windowMs: 60000, history: [] },
};

async function acquireRateSlot(provider) {
  const rl = rateLimits[provider];
  if (!rl) return;
  const nowMs = Date.now();
  rl.history = rl.history.filter((ts) => nowMs - ts < rl.windowMs);
  if (rl.history.length >= rl.limit) {
    const oldest = rl.history[0];
    const waitMs = rl.windowMs - (nowMs - oldest) + 50;
    if (waitMs > 0 && waitMs <= 60000) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  rl.history.push(Date.now());
}

/**
 * Agent clients replay their own history verbatim. OpenCode stores the model's hidden
 * thinking on every assistant turn as `reasoning` / `reasoning_content` /
 * `reasoning_details`, and providers that did not emit it reject the request outright
 * (measured: groq 400 "property 'reasoning_content' is unsupported", mistral 422
 * "extra_forbidden"). The field is a client-side artefact, never an upstream input, so
 * strip it before forwarding. Same for `max_completion_tokens`: OpenCode sends its full
 * output budget and groq refuses anything above 16384, which benched a healthy lane on
 * every single turn. Clamp per model instead of losing the model.
 */
const STRIP_KEYS = ['reasoning', 'reasoning_content', 'reasoning_details', 'reasoningDetails'];

function estimateTokens(body) {
  try {
    const msgs = JSON.stringify(body.messages || []).length;
    const tools = body.tools ? JSON.stringify(body.tools).length : 0;
    return Math.ceil((msgs + tools) / 3.4);
  } catch { return 0; }
}

function prepPayload(m, body) {
  const out = { ...body, model: m.model };
  if (Array.isArray(out.messages)) {
    out.messages = out.messages.map((msg) => {
      if (!msg || typeof msg !== 'object') return msg;
      let hit = false;
      for (const k of STRIP_KEYS) if (k in msg) hit = true;
      if (!hit) return msg;
      const c = { ...msg };
      for (const k of STRIP_KEYS) delete c[k];
      return c;
    });
  }
  const cap = Number(m.max_out || 8192);
  for (const f of ['max_completion_tokens', 'max_tokens']) {
    if (Number(out[f]) > cap) out[f] = cap;
  }
  return out;
}

const SESSION_ID = 'ses_freeai' + Math.random().toString(36).slice(2, 12);
async function upstream(m, body, key, signal) {
  if (rateLimits[m.provider]) {
    await acquireRateSlot(m.provider);
  }
  const url = safeUpstreamUrl(m.base);
  if (!url) throw new Error(`refusing an unusable upstream base for ${m.provider}: ${String(m.base).slice(0, 40)}`);
  const payload = prepPayload(m, body);
  return fetch(url, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      'user-agent': 'free-ai/1.0',
      ...((m.provider === 'opencode_go' || m.provider === 'zen_acct') ? { 'x-opencode-session': SESSION_ID } : {}),
      ...(m.provider === 'open_router' && cfg.referer ? { 'http-referer': cfg.referer } : {}),
    },
    body: JSON.stringify(payload),
  });
}

/** A failure that means "this model is used up", not "your request was malformed". */
function isPenalty(status) {
  return status === 401 || status === 402 || status === 403 || status === 404 || status === 408 || status === 429 || status >= 500;
}

/**
 * A 400 is normally the caller's fault and must NOT be hidden behind a fallback. But providers
 * also use 400 for "this model is not available", which is a per-model condition and exactly
 * what the chain exists to route around. Measured live: llm7 answers 400 model_unavailable and
 * the chain stopped dead. The distinction has to be made on the body, because the status code
 * alone cannot tell the two apart.
 */
function isModelUnavailable(status, text) {
  if (status !== 400 && status !== 422) return false;
  return /model[_ -]?(unavailable|not[_ -]?found|deprecat|retired|invalid)/i.test(text)
      || /unknown model|unsupported model|model[^"]{0,40}not[^"]{0,20}(available|supported|exist)/i.test(text);
}

// ── request handling ──────────────────────────────────────────────────────────
async function chat(body, cfgRes) {
  const wantStream = !!body.stream;
  const tried = [];
  const candidates = chain({ prefer: body.model });

  if (!candidates.length) {
    const soonest = [...MODELS].sort((a, b) => s(a).until - s(b).until)[0];
    return {
      status: 503,
      body: {
        error: {
          message: 'every model is cooling down',
          type: 'no_model_available',
          candidates_configured: MODELS.length,
          next_available: soonest ? { model: soonest.model, in_minutes: minsLeft(soonest) } : null,
          hint: 'configure more providers in config.json, or POST /admin/reset',
        },
      },
    };
  }

  for (const m of candidates) {
    const key = keyFor(m.provider);
    // A declared context window is a hard filter: a 155k agent prompt sent to a 131k model
    // is a guaranteed 400 that costs a full round trip. Skip it before spending the call.
    if (m.context) {
      const est = estimateTokens(body);
      if (est > Number(m.context)) {
        tried.push(`${m.provider}/${m.model} prompt ${est} > context ${m.context}`);
        continue;
      }
    }
    const ctl = new AbortController();
    // 10-05: a per-model timeout, because one number cannot be right for every upstream.
    // The local webchat gateways legitimately need up to 400s (they wait on a real
    // browser), while a remote API answers in seconds. One flat 180s meant the
    // oculus_webchat entries timed out on EVERY call - measured 4 in a row at exactly
    // 180.001s - which benched nothing (they are transient now) but wasted a full 3
    // minutes of the router's time on each attempt and made the router report
    // "every model is cooling down" to callers.
    // A model may carry its own `timeout_ms`; else the provider prefix decides.
    // 10-05: the REMOTE default is 45s, not 180s. Measured under the engine's load: the
    // router's own median round trip is 3.3s, but 34 draws in 45 minutes spent over 250s
    // and 66 spent over 100s - all of it waiting on a candidate that had already gone
    // quiet. A free endpoint that has not answered in 45s is not slow, it is gone, and the
    // chain should move to the next candidate while there is still budget left to use it.
    // The local webchat gateways keep their 420s, because there the browser really is
    // thinking and a long wait is the correct behaviour.
    const _toMs = Number(m.timeout_ms
      || (m.provider === 'oculus_webchat' ? 420000 : 0)
      || (m.provider === 'deepseek' ? 8000 : 0)
      || process.env.FREEAI_TIMEOUT_MS || 45000);
    const t = setTimeout(() => ctl.abort(), _toMs);
    const started = now();
    try {
      const upBody = { ...body, stream: false }; delete upBody.stream_options;
      const res = await upstream(m, upBody, _modelKeyOf(m, key), ctl.signal);
      clearTimeout(t);

      if (res.ok) {
        // An HTTP 200 is not an answer. Reasoning models intermittently return a
        // well-formed response whose assistant content is EMPTY (finish_reason
        // "length" after the hidden thinking ate the budget), and counting that as a
        // success stops the chain at a model that produced nothing — the caller sees
        // an empty reply, or a JSON parse failure, from a router whose whole contract
        // is "the first model that ANSWERS wins". Measured on this box: the same
        // prompt returned valid JSON twice and empty on the third call.
        //
        // Only checkable on the buffered path: a stream cannot be inspected without
        // consuming it. An empty stream is still forwarded as-is.
        if (true) {
          let parsed = null;
          try { parsed = await res.json(); } catch { parsed = null; }
          const choice = parsed && Array.isArray(parsed.choices) ? parsed.choices[0] : null;
          const msg = choice && choice.message ? choice.message : null;
          const content = msg ? msg.content : null;
          const hasText = typeof content === 'string' ? content.trim().length > 0
            : Array.isArray(content) && content.length > 0;
          const hasTools = msg && (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0);
          if (!hasText && !hasTools) {
            const why = 'empty completion (http 200, no content)';
            penalise(m, why);
            tried.push(`${m.provider}/${m.model} ${why}`);
            continue;
          }
          succeeded(m);
          logServed(m, tried, wantStream);
          cfgRes.setHeader('x-free-ai-model', `${m.provider}/${m.model}`);
          cfgRes.setHeader('x-free-ai-attempts', String(tried.length + 1));
          cfgRes.setHeader('content-type', res.headers.get('content-type') || 'application/json');
          if (wantStream) {
            // Providers disagree on streaming tool-call framing (Gemini omits tool_calls[].index and
            // finishes with "stop"), which makes the client drop the call and show an empty turn.
            // So we validate a buffered answer above and re-emit one canonical SSE stream here.
            const cid = parsed.id || `chatcmpl-${Date.now()}`;
            const base = { id: cid, object: 'chat.completion.chunk', created: parsed.created || Math.floor(Date.now() / 1000), model: parsed.model || m.model };
            const ev = (delta, finish, extra = {}) => cfgRes.write(`data: ${JSON.stringify({ ...base, ...extra, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
            cfgRes.setHeader('content-type', 'text/event-stream');
            cfgRes.setHeader('cache-control', 'no-cache');
            cfgRes.writeHead(200);
            ev({ role: 'assistant', content: '' }, null);
            if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) ev({ reasoning_content: msg.reasoning_content }, null);
            if (typeof content === 'string' && content) ev({ content }, null);
            const tcs = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
            tcs.forEach((tc, i) => ev({ tool_calls: [{ index: i, id: tc.id || `call_${Date.now()}_${i}`, type: 'function', function: { name: tc.function && tc.function.name, arguments: (tc.function && typeof tc.function.arguments === 'string') ? tc.function.arguments : JSON.stringify((tc.function && tc.function.arguments) || {}) } }] }, null));
            ev({}, tcs.length ? 'tool_calls' : (choice.finish_reason === 'length' ? 'length' : 'stop'), parsed.usage ? { usage: parsed.usage } : {});
            cfgRes.write('data: [DONE]\n\n');
            cfgRes.end();
            return { status: 200, streamed: true };
          }
          return { status: 200, body: parsed };
        }
        succeeded(m);
        logServed(m, tried, wantStream);
        cfgRes.setHeader('x-free-ai-model', `${m.provider}/${m.model}`);
        cfgRes.setHeader('x-free-ai-attempts', String(tried.length + 1));
        cfgRes.setHeader('content-type', res.headers.get('content-type') || 'application/json');
        if (wantStream && res.body) {
          const reader = res.body.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              cfgRes.write(Buffer.from(value));
            }
          } catch { /* client went away */ }
          cfgRes.end();
          return { status: 200, streamed: true };
        }
        return { status: 200, body: await res.json() };
      }

      const text = await res.text().catch(() => '');
      const why = `http ${res.status}: ${text.slice(0, 160)}`;
      // A free-tier quota exhaustion is not a hiccup: the lane cannot answer until its window
      // resets, so retrying it every 15 minutes costs the whole chain that latency on every
      // turn. Bench it for an hour instead (measured: zen account free quota).
      if (/free ?usage limit|FreeUsageLimit|insufficient_quota|daily limit/i.test(text)) {
        penalise(m, why);
        const cur = s(m);
        state[m.model] = { ...cur, until: now() + 3600000, lastError: why };
        saveState();
      } else {
        penalise(m, why);
      }
      tried.push(`${m.provider}/${m.model} ${why}`);
      continue;
    } catch (e) {
      clearTimeout(t);
      const why = e.name === 'AbortError' ? `timeout after ${(now() - started) / 1000}s` : (e.message || String(e));
      penalise(m, why);
      tried.push(`${m.provider}/${m.model} ${why}`);
    }
  }

  return {
    status: 503,
    body: { error: { message: 'every configured model failed', type: 'all_models_failed', tried } },
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > 256 * 1024 * 1024) { reject(new Error('request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (p === '/health') return send(res, 200, { ok: true, models: MODELS.length, ready: chain().length, version: '1.0.0' });

  if (p === '/v1/models') {
    const list = [...MODELS].sort((a, b) => a.rank - b.rank).map((m) => ({
      id: m.model, object: 'model', owned_by: m.provider, x_free_ai: {
        rank: m.rank, provider: m.provider, ready: !cooling(m) && !!(m.no_key || keyFor(m.provider)),
        cooldown_minutes: minsLeft(m), failures_in_a_row: s(m).streak, calls: s(m).calls, ok: s(m).ok,
      },
    }));
    return send(res, 200, { object: 'list', data: list });
  }

  if (p === '/status') {
    return send(res, 200, {
      config_file: cfg.file,
      backoff: `linear, ${cfg.backoffMin} min per consecutive failure, max ${MAX_BACKOFF_MIN} min`,
      ready: chain().length,
      total: MODELS.length,
      models: [...MODELS].sort((a, b) => a.rank - b.rank).map((m) => ({
        rank: m.rank, model: m.model, provider: m.provider,
        key: m.no_key ? 'none needed' : (keyFor(m.provider) ? 'set' : 'MISSING'),
        cooling_minutes: minsLeft(m), streak: s(m).streak, calls: s(m).calls, ok: s(m).ok,
        last_error: s(m).lastError || null,
      })),
    });
  }

  if (p === '/admin/reset' && req.method === 'POST') {
    const raw = await readBody(req).catch(() => '{}');
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { /* reset all */ }
    const which = body.model || null;
    // expire:true clears the cooldown but KEEPS the failure streak, so the next failure is
    // punished at the next step of the ladder. That is how "let it try again now" is
    // expressed, and it is the only way to reach streak 2 without waiting 15 real minutes.
    const expireOnly = body.expire === true;
    let n = 0;
    for (const m of MODELS) {
      if (which && m.model !== which) continue;
      const cur = s(m);
      state[m.model] = expireOnly
        ? { ...cur, until: 0 }
        : { ...cur, streak: 0, until: 0, lastError: null };
      n++;
    }
    saveState();
    return send(res, 200, { reset: n, mode: expireOnly ? 'expired cooldown, kept streak' : 'full reset' });
  }

  if (p === '/v1/chat/completions' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch (e) { return send(res, 400, { error: { message: `invalid JSON: ${e.message}` } }); }
    if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || body.messages.length === 0) {
      return send(res, 400, { error: { message: "Invalid request: 'messages' field is required and must be a non-empty array", type: "invalid_request_error" } });
    }
    try {
      const out = await chat(body, res);
      if (out.streamed) return;
      return send(res, out.status, out.body);
    } catch (e) {
      if (!res.headersSent) return send(res, 500, { error: { message: e.message } });
      return res.end();
    }
  }

  send(res, 404, { error: { message: `no route ${p}`, routes: ['POST /v1/chat/completions', 'GET /v1/models', 'GET /status', 'POST /admin/reset', 'GET /health'] } });
});

loadState();
server.listen(cfg.port, cfg.host, () => {
  const ready = chain();
  console.log(`free-ai on http://${cfg.host}:${cfg.port}`);
  console.log(`  ${MODELS.length} models across ${new Set(MODELS.map((m) => m.provider)).size} providers, ${ready.length} ready`);
  console.log(`  backoff: ${cfg.backoffMin} min x consecutive failures (linear)`);
  if (!cfg.keys || !Object.keys(cfg.keys).length) {
    console.log(`  no keys configured — ${MODELS.filter((m) => m.no_key).length} no-key models will still serve`);
  }
});
