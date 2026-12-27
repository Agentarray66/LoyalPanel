'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const { DIRS, ensureDirs, loadConfig, saveConfig, applyPanelUpdate, writeJsonAtomic, readJsonFile } = require('./config.cjs');
const { KeyStore } = require('./keys.cjs');
const { EngineManager, isPidAlive, readTail } = require('./engine.cjs');
const { ModelRegistry } = require('./model-registry.cjs');
const { AwakeKeeper } = require('./awake.cjs');
const { streamLogFile } = require('./logstream.cjs');
const { anthropicToOpenAI, openAIToAnthropic, AnthropicStreamSession, anthropicErrorBody, estimateInputTokens } = require('./anthropic.cjs');

const execFileAsync = promisify(execFile);
const VERSION = '1.0.0';
const APP_ID = 'loyal-local-panel';
const runtimeFile = path.join(DIRS.data, 'runtime.json');
const internalFile = path.join(DIRS.data, 'internal.json');
const gatewayLogFile = path.join(DIRS.logs, 'gateway.log');
const apiLogFile = path.join(DIRS.logs, 'api.log');
const MAX_BODY = 32 * 1024 * 1024;
const LLAMA_RECOMMENDED = Object.freeze({
  ctxSize: 8192, gpuLayers: 0, flashAttn: 'auto', parallel: 1, threads: 4, threadsBatch: 4,
  cacheTypeK: 'f16', cacheTypeV: 'f16', autoStartEngine: false, diskMode: false, sleepIdleSeconds: 120,
  temperature: 1.0, topP: 0.95, topK: 20, minP: 0, presencePenalty: 1.5,
});

ensureDirs();
const bootstrapConfig = loadConfig();
const registry = new ModelRegistry({ legacyConfig: bootstrapConfig });
let config = { ...registry.active(), panelPort: bootstrapConfig.panelPort, apiPort: bootstrapConfig.apiPort };
const keyStore = new KeyStore();
ensureInternalKey();
const engine = new EngineManager({ getConfig: () => registry.active(), runtimeFile, logsDir: DIRS.logs, internalKey: internalKey() });
const awake = new AwakeKeeper();
const processStartedAt = Date.now();
let totalApiRequests = 0;
let lastApiRequest = null;
let shuttingDown = false;
let originalRuntime = {};
// API-level fallback telemetry for runtimes (Neutrino-2/Fermion) that do not
// emit llama.cpp token logs. Counts streamed output deltas; no prompt/content retained.
let liveInfer = { active: false, model: null, stream: false, startedAt: null, firstTokenAt: null, finishedAt: null, chunks: 0, chars: 0, bytes: 0, usageTokens: null, rate: 0, tokens: 0, durationMs: null };
function beginInfer(model, stream) { liveInfer = { active: true, model, stream, startedAt: Date.now(), firstTokenAt: null, finishedAt: null, chunks: 0, chars: 0, bytes: 0, usageTokens: null, rate: 0, tokens: 0, durationMs: null }; }
function noteInfer(chunk, stream, decoder) {
  if (!liveInfer.active) return;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  liveInfer.chunks++; liveInfer.bytes += buf.length; const now = Date.now();
  try {
    const text = decoder ? decoder.decode(buf, { stream: true }) : buf.toString('utf8');
    if (stream) {
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue; const raw = line.slice(5).trim(); if (!raw || raw === '[DONE]') continue;
        let obj; try { obj = JSON.parse(raw); } catch { continue; }
        const usage = obj.usage; if (usage && Number.isFinite(Number(usage.completion_tokens))) liveInfer.usageTokens = Number(usage.completion_tokens);
        for (const choice of obj.choices || []) { const d = choice.delta || {}; const pieces = [d.content, d.reasoning_content, d.reasoning]; for (const c of d.tool_calls || []) pieces.push(c.function?.arguments); for (const p of pieces) if (typeof p === 'string' && p) { liveInfer.chars += p.length; liveInfer.tokens = Math.max(1, Math.ceil(liveInfer.chars / 4)); if (!liveInfer.firstTokenAt) liveInfer.firstTokenAt = now; } }
      }
    }
  } catch { /* telemetry must never affect inference */ }
  if (liveInfer.firstTokenAt) liveInfer.rate = liveInfer.tokens / Math.max(0.05, (now - liveInfer.firstTokenAt) / 1000);
}
function finishInfer() {
  if (!liveInfer.active) return;
  liveInfer.active = false; liveInfer.finishedAt = Date.now();
  if (liveInfer.usageTokens !== null) liveInfer.tokens = liveInfer.usageTokens;
  const span = Math.max(0.001, ((liveInfer.firstTokenAt || liveInfer.startedAt) ? (liveInfer.finishedAt - liveInfer.startedAt) / 1000 : 0));
  liveInfer.durationMs = liveInfer.finishedAt - liveInfer.startedAt;
  if (liveInfer.tokens && liveInfer.firstTokenAt) liveInfer.rate = liveInfer.tokens / Math.max(0.05, (liveInfer.finishedAt - liveInfer.firstTokenAt) / 1000);
}

function ensureInternalKey() {
  try {
    const data = readJsonFile(internalFile, null);
    if (data && typeof data.key === 'string' && data.key.length >= 24) return;
  } catch { /* regenerate below */ }
  writeJsonAtomic(internalFile, { key: 'loyal_internal_' + crypto.randomBytes(32).toString('hex') });
}

function internalKey() {
  return readJsonFile(internalFile, {}).key;
}

function logGateway(message) {
  try { fs.appendFileSync(gatewayLogFile, `[${new Date().toISOString()}] ${message}\n`, 'utf8'); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function securityHeaders(res, api = false) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (api) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-api-key, anthropic-version, anthropic-beta');
    res.setHeader('Access-Control-Expose-Headers', 'x-request-id');
  } else {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  }
}

function isLoopbackHost(hostHeader) {
  if (!hostHeader) return false;
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(hostHeader));
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(body);
}

function httpError(status, message, code = 'error') {
  return Object.assign(new Error(message), { statusCode: status, code });
}

function readJsonBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(httpError(413, '请求体过大', 'payload_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      if (!chunks.length) return resolve({});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(value);
      } catch {
        reject(httpError(400, '请求体不是有效的 JSON', 'invalid_json'));
      }
    });
    req.on('error', (err) => { if (!done) { done = true; reject(err); } });
  });
}

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

let gpuCache = { at: 0, value: null };
let lastCpuSample = null;

async function gpuInfo() {
  if (Date.now() - gpuCache.at < 1500) return gpuCache.value;
  let value = null;
  try {
    const { stdout } = await execFileAsync('nvidia-smi.exe', [
      '--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu,power.draw,power.limit',
      '--format=csv,noheader,nounits',
    ], { timeout: 3500, windowsHide: true });
    const first = stdout.split(/\r?\n/).find((l) => l.trim());
    if (first) {
      const parts = first.split(',').map((s) => s.trim());
      const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
      value = {
        name: parts[0], memoryTotalMiB: num(parts[1]), memoryUsedMiB: num(parts[2]), memoryFreeMiB: num(parts[3]),
        utilization: num(parts[4]), temperature: num(parts[5]), powerDraw: num(parts[6]), powerLimit: num(parts[7]),
      };
    }
  } catch { value = null; }
  gpuCache = { at: Date.now(), value };
  return value;
}

function cpuUsagePercent() {
  const cpus = os.cpus();
  const totals = cpus.reduce((acc, c) => {
    acc.idle += c.times.idle;
    acc.total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    return acc;
  }, { idle: 0, total: 0 });
  let percent = null;
  if (lastCpuSample) {
    const totalDiff = totals.total - lastCpuSample.total;
    const idleDiff = totals.idle - lastCpuSample.idle;
    if (totalDiff > 0) percent = Math.max(0, Math.min(100, (1 - idleDiff / totalDiff) * 100));
  }
  lastCpuSample = totals;
  return percent === null ? null : Math.round(percent);
}

async function buildStatus() {
  const info = engine.info();
  const active = registry.active();
  if (info.status === 'running' && active.kind === 'fermion') {
    info.sleeping = false;
    try {
      const h = await fetch(`http://127.0.0.1:${active.enginePort}/health`, { headers: { Authorization: `Bearer ${internalKey()}` }, signal: AbortSignal.timeout(1000) }).then((r) => r.ok ? r.json() : null);
      if (h) info.runtime = { ...(info.runtime || {}), maxSeq: Number(h.max_seq) || info.runtime?.maxSeq || null, kvLabel: h.kv_label || info.runtime?.kvLabel || null, kvMb: h.kv_mb ?? null, effort: h.effort || null, backend: h.backend || null, version: h.version || null, lastDecodeTps: Number.isFinite(Number(h.last_decode_tok_s)) ? Number(h.last_decode_tok_s) : null, residentGb: h.resident_gb ?? null, parallel: h.parallel || null, spec: h.spec_label || null };
    } catch { /* keep last readiness snapshot */ }
  } else if (info.status === 'running' && active.kind !== 'fermion') {
    try {
      const props = await fetch(`http://127.0.0.1:${config.enginePort}/props`, { headers: { Authorization: `Bearer ${internalKey()}` }, signal: AbortSignal.timeout(1000) }).then((r) => r.ok ? r.json() : null);
      info.sleeping = props?.is_sleeping === true;
    } catch { info.sleeping = null; }
  } else {
    info.sleeping = false;
  }
  const gpu = await gpuInfo();
  return {
    app: APP_ID, version: VERSION, now: Date.now(), uptimeMs: Date.now() - processStartedAt,
    engine: {
      ...info,
      logFile: undefined,
      uptimeMs: info.status === 'running' && info.readyAt ? Date.now() - info.readyAt : null,
    },
    activeModel: active.id,
    config: {
      panelPort: config.panelPort, apiPort: config.apiPort, enginePort: config.enginePort,
      modelPath: active.modelPath, modelAlias: active.modelAlias, autoStartEngine: active.autoStartEngine, engine: active.engine,
      modelExists: fs.existsSync(active.kind === 'fermion' ? (active.weightsFile || active.modelPath) : active.modelPath), runtimeExists: fs.existsSync(active.serverExe),
      kind: active.kind, label: active.label, vendor: active.vendor, format: active.format, params: active.params, sizeBytes: active.sizeBytes, nativeContext: active.nativeContext, ui: active.ui,
      recommended: active.kind === 'fermion' ? { ctxSize: 32768, kvMode: 'auto', reasoningEffort: 'medium', autoStartEngine: false } : { ...LLAMA_RECOMMENDED },
    },
    models: registry.catalog(info),
    endpoints: {
      panel: `http://127.0.0.1:${config.panelPort}`,
      apiBase: `http://127.0.0.1:${config.apiPort}/v1`,
      anthropicBase: `http://127.0.0.1:${config.apiPort}`,
      health: `http://127.0.0.1:${config.apiPort}/health`,
    },
    gpu,
    system: {
      platform: process.platform, arch: process.arch, node: process.version,
      cpuModel: os.cpus()[0]?.model || 'Unknown CPU', cpuCount: os.cpus().length, cpuUsage: cpuUsagePercent(),
      memoryTotal: os.totalmem(), memoryFree: os.freemem(), gatewayPid: process.pid,
    },
    stats: { apiRequests: totalApiRequests, lastRequest: lastApiRequest },
    live: (() => { const x = { ...liveInfer }; if (x.active && x.firstTokenAt) x.rate = x.tokens / Math.max(0.05, (Date.now() - x.firstTokenAt) / 1000); return x; })(),
    power: awake.info(),
  };
}

// ---------------------------------------------------------------------------
// Panel + admin API
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
  let rel = pathname === '/' ? '/index.html' : pathname;
  try { rel = decodeURIComponent(rel); } catch { return sendJson(res, 400, { error: 'bad_path' }); }
  const resolved = path.resolve(DIRS.public, '.' + rel);
  if (!resolved.startsWith(DIRS.public + path.sep)) return sendJson(res, 403, { error: 'forbidden' });
  fs.stat(resolved, (err, stat) => {
    if (err || !stat.isFile()) return sendJson(res, 404, { error: 'not_found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(resolved).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size, 'Cache-Control': rel === '/index.html' ? 'no-cache' : 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(resolved).on('error', () => res.end()).pipe(res);
  });
}

function requireAdminHeader(req) {
  if (req.headers['x-loyal-client'] !== 'panel') throw httpError(403, '缺少控制台请求标头', 'forbidden');
}

function publicKey(record) {
  const found = keyStore.list().find((k) => k.id === record.id);
  return found;
}

async function handleAdmin(req, res, url) {
  securityHeaders(res, false);
  if (!isLoopbackHost(req.headers.host)) return sendJson(res, 403, { error: 'non_loopback_host' });
  const route = url.pathname;
  const method = req.method;
  if (route === '/api/ping' && method === 'GET') return sendJson(res, 200, { ok: true, app: APP_ID, version: VERSION, pid: process.pid });
  if (route.startsWith('/api/') && !['GET', 'HEAD'].includes(method)) requireAdminHeader(req);

  if (route === '/api/status' && method === 'GET') return sendJson(res, 200, await buildStatus());
  if (route === '/api/models' && method === 'GET') return sendJson(res, 200, { activeModel: registry.activeModel, models: registry.catalog(engine.info()) });
  if (route === '/api/models/select' && method === 'POST') {
    const body = await readJsonBody(req, 4096);
    const id = typeof body.id === 'string' ? body.id : '';
    if (!id) throw httpError(400, '缺少模型 id', 'invalid_request');
    if (id === registry.activeModel) return sendJson(res, 200, { ok: true, activeModel: id, alreadyActive: true, engine: engine.info() });
    if (!registry.get(id)) throw httpError(404, '未知模型：' + id, 'model_not_found');
    const avail = registry.availability(registry.get(id)); if (!avail.available) throw httpError(409, avail.reason, 'model_unavailable');
    if (['running', 'starting', 'stopping'].includes(engine.status)) await engine.stop();
    const selected = registry.select(id);
    config = { ...selected, panelPort: bootstrapConfig.panelPort, apiPort: bootstrapConfig.apiPort };
    logGateway(`model selected ${id} kind=${selected.kind}`);
    return sendJson(res, 202, { ok: true, activeModel: id, engine: engine.info(), config: selected });
  }
  if (route === '/api/config' && method === 'PUT') {
    const patch = await readJsonBody(req, 64 * 1024);
    const before = registry.active();
    const beforeSnapshot = JSON.stringify({ engine: before.engine, autoStartEngine: before.autoStartEngine });
    const next = registry.updateActive(patch);
    config = { ...next, panelPort: bootstrapConfig.panelPort, apiPort: bootstrapConfig.apiPort };
    const engineChanged = JSON.stringify({ engine: next.engine, autoStartEngine: next.autoStartEngine }) !== beforeSnapshot;
    const running = ['running', 'starting'].includes(engine.status);
    return sendJson(res, 200, { ok: true, config: { ...next, panelPort: config.panelPort, apiPort: config.apiPort }, requiresRestart: engineChanged && running });
  }
  if (route === '/api/power/keep-awake' && method === 'POST') {
    const body = await readJsonBody(req, 4096);
    if (!body || typeof body.enabled !== 'boolean') throw httpError(400, 'enabled 必须是布尔值', 'invalid_request');
    try {
      const power = await awake.setEnabled(body.enabled);
      logGateway(`keep-awake ${power.active ? 'enabled' : 'disabled'} helperPid=${power.pid || '-'}`);
      return sendJson(res, 200, { ok: true, power });
    } catch (err) {
      logGateway(`keep-awake error: ${err.message}`);
      throw err;
    }
  }
  if (route === '/api/engine/start' && method === 'POST') {
    if (engine.status === 'running' || engine.status === 'starting') return sendJson(res, 200, { ok: true, alreadyActive: true, engine: engine.info() });
    await engine.start();
    return sendJson(res, 202, { ok: true, engine: engine.info() });
  }
  if (route === '/api/engine/stop' && method === 'POST') {
    await engine.stop();
    return sendJson(res, 200, { ok: true, engine: engine.info() });
  }
  if (route === '/api/engine/restart' && method === 'POST') {
    await engine.stop();
    await engine.start();
    return sendJson(res, 202, { ok: true, engine: engine.info() });
  }
  if (route === '/api/logs' && method === 'GET') {
    const source = url.searchParams.get('source') || 'engine';
    const tail = Math.max(20, Math.min(1000, Number(url.searchParams.get('tail')) || 200));
    let lines = [];
    if (source === 'engine') lines = engine.tailLog(tail);
    else if (source === 'gateway') lines = readTail(gatewayLogFile, tail);
    else if (source === 'api') {
      lines = readTail(apiLogFile, tail).map((line) => {
        try {
          const e = JSON.parse(line);
          return `${e.time}  ${String(e.status).padEnd(3)}  ${e.method} ${e.path}  key=${e.key || '-'}  ${e.durationMs}ms  ${e.stream ? 'stream ' : ''}${e.bytes || 0}B`;
        } catch { return line; }
      });
    } else return sendJson(res, 400, { error: 'invalid_log_source' });
    return sendJson(res, 200, { ok: true, source, lines, file: source === 'engine' ? 'engine.log' : source === 'api' ? 'api.log' : 'gateway.log' });
  }
  const logFileFor = (source) => source === 'engine' ? path.join(DIRS.logs, 'engine.log') : source === 'api' ? apiLogFile : source === 'gateway' ? gatewayLogFile : null;
  if (route === '/api/logs/stream' && method === 'GET') {
    const source = url.searchParams.get('source') || 'engine';
    const file = logFileFor(source);
    if (!file) return sendJson(res, 400, { error: 'invalid_log_source' });
    const rawTail = url.searchParams.get('tail');
    const tail = rawTail === null ? 0 : Math.max(0, Math.min(100000, Number(rawTail) || 0));
    streamLogFile(req, res, { file, source, tail });
    return undefined;
  }
  if (route === '/api/logs/download' && method === 'GET') {
    const source = url.searchParams.get('source') || 'engine';
    const file = logFileFor(source);
    if (!file) return sendJson(res, 400, { error: 'invalid_log_source' });
    let stat;
    try { stat = fs.statSync(file); } catch { return sendJson(res, 404, { error: 'log_not_found', message: '日志文件尚不存在。' }); }
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="loyal-${source}.log"`, 'Cache-Control': 'no-store',
    });
    fs.createReadStream(file).on('error', () => res.end()).pipe(res);
    return undefined;
  }
  if (route === '/api/keys' && method === 'GET') return sendJson(res, 200, { keys: keyStore.list() });
  if (route === '/api/keys' && method === 'POST') {
    const body = await readJsonBody(req, 8192);
    const record = keyStore.create(body.name);
    return sendJson(res, 201, { key: publicKey(record), secret: record.secret });
  }
  const keyMatch = route.match(/^\/api\/keys\/(key_[a-f0-9]+)(?:\/(reveal|rotate))?$/);
  if (keyMatch) {
    const id = keyMatch[1];
    const action = keyMatch[2];
    if (!action && method === 'DELETE') {
      keyStore.remove(id);
      return sendJson(res, 200, { ok: true });
    }
    if (action === 'reveal' && method === 'POST') return sendJson(res, 200, { id, secret: keyStore.reveal(id) });
    if (action === 'rotate' && method === 'POST') {
      const record = keyStore.rotate(id);
      return sendJson(res, 200, { key: publicKey(record), secret: record.secret });
    }
  }
  if (route === '/api/selftest' && method === 'POST') {
    return sendJson(res, 200, await runSelfTest());
  }
  if (route === '/api/shutdown' && method === 'POST') {
    if (shuttingDown) return sendJson(res, 200, { ok: true });
    sendJson(res, 202, { ok: true, message: '控制台正在关闭' });
    setTimeout(() => { shutdown('panel').finally(() => process.exit(0)); }, 120);
    return undefined;
  }
  return sendJson(res, 404, { error: 'not_found' });
}

async function runSelfTest() {
  const steps = [];
  const apiRoot = `http://127.0.0.1:${config.apiPort}`;
  const started = Date.now();
  steps.push({ name: '控制面板', ok: true, detail: `网关运行中 · Node ${process.version}` });
  const active = engine.status === 'running';
  const runLabel = registry.active().kind === 'fermion' ? 'Fermion · Neutrino-2' : 'llama-server';
  steps.push({ name: '推理引擎', ok: active, detail: active ? `${runLabel} PID ${engine.pid || '外部'}` : `当前状态：${engine.status}` });
  if (!active) return { ok: false, totalMs: Date.now() - started, steps, reply: null };
  const key = keyStore.keys[0]?.secret;
  if (!key) {
    steps.push({ name: 'API 密钥', ok: false, detail: '没有可用密钥' });
    return { ok: false, totalMs: Date.now() - started, steps, reply: null };
  }
  try {
    const t0 = Date.now();
    const modelsRes = await fetch(`${apiRoot}/v1/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000) });
    const models = await modelsRes.json();
    const ids = Array.isArray(models.data) ? models.data.map((m) => m.id) : [];
    const modelsOk = modelsRes.ok && ids.some((id) => id === config.modelAlias || id.includes('loyal'));
    steps.push({ name: '密钥鉴权 + 模型列表', ok: modelsOk, detail: modelsOk ? `HTTP ${modelsRes.status} · ${ids.join(', ')}` : `HTTP ${modelsRes.status} · 未发现模型 ${config.modelAlias}`, ms: Date.now() - t0 });
    if (!modelsOk) return { ok: false, totalMs: Date.now() - started, steps, reply: null };
  } catch (err) {
    steps.push({ name: '密钥鉴权 + 模型列表', ok: false, detail: err.message });
    return { ok: false, totalMs: Date.now() - started, steps, reply: null };
  }
  try {
    const t0 = Date.now();
    const r = await fetch(`${apiRoot}/v1/chat/completions`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: config.modelAlias, messages: [{ role: 'user', content: 'Reply with exactly: OK' }], max_tokens: 32, temperature: 0, ...(registry.active().kind === 'llama' ? { chat_template_kwargs: { enable_thinking: false } } : { reasoning_effort: 'none' }) }),
      signal: AbortSignal.timeout(120000),
    });
    const data = await r.json();
    const reply = data?.choices?.[0]?.message?.content || '';
    const ok = r.ok && typeof reply === 'string' && reply.length > 0;
    steps.push({ name: '对话生成', ok, detail: ok ? `回复：${reply.trim().slice(0, 80)}` : `HTTP ${r.status} · ${data?.error?.message || '回复为空'}`, ms: Date.now() - t0 });
    return { ok: steps.every((s) => s.ok), totalMs: Date.now() - started, steps, reply: ok ? reply.trim() : null };
  } catch (err) {
    steps.push({ name: '对话生成', ok: false, detail: err.message });
    return { ok: false, totalMs: Date.now() - started, steps, reply: null };
  }
}

const panelServer = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return sendJson(res, 400, { error: 'bad_request' }); }
  if (url.pathname.startsWith('/api/')) {
    handleAdmin(req, res, url).catch((err) => {
      const status = err.statusCode || 500;
      if (status >= 500) logGateway(`admin error ${req.method} ${url.pathname}: ${err.stack || err.message}`);
      sendJson(res, status, { ok: false, error: err.code || 'internal_error', message: status >= 500 && !err.statusCode ? '控制台内部错误' : err.message });
    });
    return;
  }
  securityHeaders(res, false);
  // Live Pulse is now part of the single console page. Old bookmarks land on
  // the integrated section instead of opening a second standalone interface.
  if (url.pathname === '/live' || url.pathname === '/live/' || url.pathname === '/live.html') {
    res.writeHead(302, { Location: '/#pulse', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  serveStatic(req, res, url.pathname);
});

// ---------------------------------------------------------------------------
// Authenticated local API gateway
// ---------------------------------------------------------------------------

function bearerToken(req) {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function apiToken(req, allowApiKeyHeader = false) {
  const bearer = bearerToken(req);
  if (bearer) return bearer;
  if (allowApiKeyHeader && typeof req.headers['x-api-key'] === 'string') return req.headers['x-api-key'].trim();
  return null;
}

function openaiError(res, status, message, type = 'api_error', code = null, requestId) {
  return sendJson(res, status, { error: { message, type, param: null, code } }, { 'x-request-id': requestId || '' });
}

function anthropicError(res, status, message, type = 'api_error', requestId) {
  return sendJson(res, status, anthropicErrorBody(message, type), { 'x-request-id': requestId || '' });
}

function logApi(entry) {
  totalApiRequests++;
  lastApiRequest = { at: entry.time, status: entry.status, method: entry.method, path: entry.path, durationMs: entry.durationMs };
  try {
    if (fs.existsSync(apiLogFile) && fs.statSync(apiLogFile).size > 8 * 1024 * 1024) fs.renameSync(apiLogFile, apiLogFile + '.1');
    fs.appendFileSync(apiLogFile, JSON.stringify(entry) + '\n', 'utf8');
  } catch { /* log failures must not break inference */ }
}

function trackApi(req, res, pathname, context) {
  const t0 = Date.now();
  let logged = false;
  const write = () => {
    if (logged) return;
    logged = true;
    const entry = {
      time: new Date().toISOString(), key: context.key || null, keyId: context.keyId || null,
      method: req.method, path: pathname, status: res.statusCode, durationMs: Date.now() - t0,
      stream: context.stream === true, bytes: Number(res.getHeader('content-length') || 0), model: registry.activeModel,
    };
    logApi(entry);
  };
  res.once('finish', write);
  res.once('close', write);
}

function upstreamHeaders(extra = {}) {
  return { Authorization: `Bearer ${internalKey()}`, ...extra };
}

async function handleOpenAIProxy(req, res, url, record) {
  const pathname = url.pathname;
  const allowedGet = pathname === '/v1/models' || /^\/v1\/models\/[^/]+$/.test(pathname);
  const allowedPost = ['/v1/chat/completions', '/v1/completions', '/v1/embeddings'].includes(pathname);
  if (!allowedGet && !allowedPost) {
    return openaiError(res, 404, `不支持的接口 ${req.method} ${pathname}。支持 /v1/models 与 /v1/chat/completions（含流式与工具调用）。`, 'invalid_request_error', 'endpoint_not_found', res.getHeader('x-request-id'));
  }
  if ((allowedGet && req.method !== 'GET') || (allowedPost && req.method !== 'POST')) {
    return openaiError(res, 405, '请求方法不被支持', 'invalid_request_error', 'method_not_allowed');
  }
  if (req.method === 'POST') {
    const payload = await readJsonBody(req);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw httpError(400, '请求体必须是 JSON 对象', 'invalid_request');
    payload.model = config.modelAlias;
    record.stream = payload.stream === true;
    record.inferredModel = config.modelAlias;
    if (registry.active().kind === 'fermion') beginInfer(config.modelAlias, record.stream);
    await proxyRaw(req, res, pathname, Buffer.from(JSON.stringify(payload)), record);
    return undefined;
  }
  await proxyRaw(req, res, pathname, null, record);
  return undefined;
}

function proxyRaw(req, res, pathname, bodyBuffer, record, onHeaders) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(); } };
    const headers = upstreamHeaders(bodyBuffer ? { 'Content-Type': 'application/json', 'Content-Length': bodyBuffer.length, Accept: req.headers.accept || '*/*' } : { Accept: req.headers.accept || '*/*' });
    if (record?.stream) headers.Accept = 'text/event-stream';
    const upstreamReq = http.request({ hostname: '127.0.0.1', port: config.enginePort, path: pathname, method: req.method, headers }, (upstreamRes) => {
      if (upstreamRes.statusCode >= 400 && record?.stream) record.stream = false;
      if (onHeaders) {
        const accepted = onHeaders(upstreamRes);
        if (!accepted) { upstreamRes.resume(); finish(); return; }
      } else {
        const outHeaders = {
          'Content-Type': upstreamRes.headers['content-type'] || 'application/json; charset=utf-8',
          'Cache-Control': 'no-cache', 'x-request-id': res.getHeader('x-request-id') || '',
          'X-Accel-Buffering': 'no',
        };
        if (upstreamRes.headers['content-length']) outHeaders['Content-Length'] = upstreamRes.headers['content-length'];
        if (upstreamRes.headers['transfer-encoding'] && !outHeaders['Content-Length']) outHeaders['Transfer-Encoding'] = upstreamRes.headers['transfer-encoding'];
        res.writeHead(upstreamRes.statusCode, outHeaders);
        const decoder = record?.stream ? new TextDecoder() : null;
        upstreamRes.on('data', (chunk) => { if (record?.inferredModel) noteInfer(chunk, record.stream === true, decoder); });
        upstreamRes.pipe(res);
      }
      upstreamRes.on('end', () => { if (record?.inferredModel) finishInfer(); finish(); });
      upstreamRes.on('error', () => { if (record?.inferredModel) finishInfer(); finish(); });
      upstreamRes.on('aborted', finish);
    });
    upstreamReq.on('error', (err) => {
      if (record?.inferredModel) finishInfer();
      if (onHeaders) {
        if (!settled) { settled = true; onHeaders({ error: err }); resolve(); }
      } else if (!res.headersSent) {
        openaiError(res, 502, `无法连接本地推理引擎：${err.message}`, 'api_connection_error', 'upstream_unavailable');
      } else { try { res.end(); } catch { /* ignore */ } }
      finish();
    });
    res.once('close', () => { if (!res.writableEnded) upstreamReq.destroy(); });
    if (bodyBuffer) upstreamReq.write(bodyBuffer);
    upstreamReq.end();
  });
}

function sseWrite(res, event, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

async function handleAnthropic(req, res, url, record) {
  const pathname = url.pathname;
  if (req.method !== 'POST') return anthropicError(res, 405, '仅支持 POST', 'invalid_request_error');
  const body = await readJsonBody(req);
  record.stream = body?.stream === true;
  if (pathname === '/v1/messages/count_tokens') {
    let openAI;
    try { openAI = anthropicToOpenAI(body, config.modelAlias); } catch (err) { return anthropicError(res, err.statusCode || 400, err.message, 'invalid_request_error'); }
    return sendJson(res, 200, { input_tokens: estimateInputTokens(openAI) });
  }
  let openAI;
  try {
    openAI = anthropicToOpenAI(body, config.modelAlias);
  } catch (err) {
    return anthropicError(res, err.statusCode || 400, err.message, 'invalid_request_error');
  }
  const requestedModel = typeof body.model === 'string' && body.model ? body.model : config.modelAlias;
  const controller = new AbortController();
  let clientClosed = false;
  res.once('close', () => { if (!res.writableEnded) { clientClosed = true; controller.abort(); } });
  let upstreamRes;
  try {
    upstreamRes = await fetch(`http://127.0.0.1:${config.enginePort}/v1/chat/completions`, {
      method: 'POST', headers: upstreamHeaders({ 'Content-Type': 'application/json', Accept: openAI.stream ? 'text/event-stream' : 'application/json' }),
      body: JSON.stringify(openAI), signal: controller.signal,
    });
  } catch (err) {
    if (clientClosed) return undefined;
    return anthropicError(res, 502, `无法连接本地推理引擎：${err.message}`, 'api_error');
  }
  if (!upstreamRes.ok) {
    const raw = await upstreamRes.text().catch(() => '');
    let message = raw || `上游返回 HTTP ${upstreamRes.status}`;
    try { const parsed = JSON.parse(raw); if (parsed?.error?.message) message = parsed.error.message; } catch { /* raw text */ }
    let type = upstreamRes.status === 400 ? 'invalid_request_error' : upstreamRes.status === 429 ? 'rate_limit_error' : upstreamRes.status === 401 ? 'authentication_error' : 'api_error';
    return anthropicError(res, upstreamRes.status, message, type);
  }
  if (!openAI.stream) {
    let data;
    try { data = await upstreamRes.json(); } catch { return anthropicError(res, 502, '上游返回了无法解析的响应', 'api_error'); }
    try {
      const converted = openAIToAnthropic(data, requestedModel);
      return sendJson(res, 200, converted);
    } catch (err) { return anthropicError(res, 502, err.message, 'api_error'); }
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive',
    'x-accel-buffering': 'no', 'x-request-id': res.getHeader('x-request-id') || '',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  const session = new AnthropicStreamSession({ model: requestedModel, inputTokens: estimateInputTokens(openAI), send: (event, payload) => sseWrite(res, event, payload) });
  session.start();
  const decoder = new TextDecoder();
  let buffer = '';
  let streamError = null;
  try {
    for await (const chunk of upstreamRes.body) {
      if (clientClosed) break;
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === '[DONE]') continue;
        try { session.handleChunk(JSON.parse(data)); } catch { /* ignore malformed keepalives */ }
      }
    }
    if (!clientClosed) session.finish();
  } catch (err) {
    streamError = controller.signal.aborted && clientClosed ? null : (err.message || '流式转发中断');
    if (!clientClosed && streamError) session.fail(streamError);
  } finally {
    if (!res.writableEnded) res.end();
  }
  return undefined;
}

const apiServer = http.createServer((req, res) => {
  securityHeaders(res, true);
  res.setHeader('x-request-id', 'req_' + crypto.randomBytes(8).toString('hex'));
  let url;
  try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return openaiError(res, 400, '无效的请求 URL', 'invalid_request_error'); }
  if (!isLoopbackHost(req.headers.host)) return openaiError(res, 403, '仅允许通过回环地址访问', 'invalid_request_error', 'non_loopback_host');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const pathname = url.pathname;
  if (req.method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
    const ready = engine.status === 'running';
    return sendJson(res, ready ? 200 : 503, { status: ready ? 'ok' : engine.status === 'starting' ? 'loading_model' : engine.status === 'stopped' ? 'engine_stopped' : 'error', model: config.modelAlias, engine: engine.status });
  }
  if (req.method === 'GET' && pathname === '/') {
    return sendJson(res, 200, { name: 'Loyal Local API', version: VERSION, api_base: `/v1`, model: config.modelAlias, active_model: registry.activeModel, auth: 'Bearer token (see Loyal 控制台 → API 接入)', health: '/health' });
  }
  const isAnthropic = pathname === '/v1/messages' || pathname === '/v1/messages/count_tokens';
  const token = apiToken(req, isAnthropic);
  const keyRecord = keyStore.authenticate(token);
  if (!keyRecord) {
    if (isAnthropic) return anthropicError(res, 401, '缺少或无效的 API key。请使用 x-api-key 或 Authorization: Bearer <key>。', 'authentication_error');
    return openaiError(res, 401, '缺少或无效的 API key。请使用 Authorization: Bearer <key>。', 'authentication_error', 'invalid_api_key');
  }
  const record = { stream: false, key: keyRecord.name, keyId: keyRecord.id };
  trackApi(req, res, pathname, record);

  const dispatch = async () => {
    if (pathname === '/v1/health') {
      const ready = engine.status === 'running';
      return sendJson(res, ready ? 200 : 503, { status: ready ? 'ok' : engine.status, model: config.modelAlias });
    }
    if (pathname === '/v1/responses') {
      return openaiError(res, 501, `本网关暂未实现 OpenAI Responses API；请选择 OpenAI Chat Completions 兼容模式（Base URL: /v1，模型: ${config.modelAlias}）。`, 'invalid_request_error', 'not_implemented');
    }
    if (engine.status !== 'running') {
      const status = engine.status === 'starting' ? 503 : 503;
      const modelName = registry.active().label || 'Loyal 模型';
      const msg = engine.status === 'starting' ? `${modelName} 正在加载，请稍候重试。` : engine.status === 'stopping' ? `${modelName} 正在停止，请稍候。` : `${modelName} 未运行，请先在控制台点击“启动模型”。`;
      if (isAnthropic) return anthropicError(res, status, msg, 'api_error');
      return openaiError(res, status, msg, 'service_unavailable', 'engine_' + engine.status);
    }
    if (isAnthropic) return handleAnthropic(req, res, url, record);
    return handleOpenAIProxy(req, res, url, record);
  };
  return dispatch().catch((err) => {
    const status = err.statusCode || 500;
    if (isAnthropic) return anthropicError(res, status, status >= 500 && !err.statusCode ? '本地 API 网关内部错误' : err.message, status === 400 ? 'invalid_request_error' : 'api_error');
    return openaiError(res, status, status >= 500 && !err.statusCode ? '本地 API 网关内部错误' : err.message, status === 400 ? 'invalid_request_error' : 'api_error', err.code || null);
  });
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function flushKeys() { try { keyStore.flush(); } catch { /* ignore */ } }

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  logGateway(`shutdown requested (${reason})`);
  try { await awake.release(); } catch { /* helper also exits when the gateway closes its pipe */ }
  try { await engine.stop(); } catch (err) { logGateway(`engine stop error: ${err.message}`); }
  flushKeys();
  await new Promise((resolve) => { panelServer.close(() => resolve()); if (typeof panelServer.closeAllConnections === 'function') panelServer.closeAllConnections(); });
  await new Promise((resolve) => { apiServer.close(() => resolve()); if (typeof apiServer.closeAllConnections === 'function') apiServer.closeAllConnections(); });
  try {
    const current = readJsonFile(runtimeFile, {}) || {};
    if (current.gatewayPid === process.pid) fs.rmSync(runtimeFile, { force: true });
  } catch { /* ignore */ }
  logGateway('shutdown complete');
}

function listen(server, port, name) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
}

async function main() {
  try {
    const existing = readJsonFile(runtimeFile, {}) || {};
    if (existing.gatewayPid && existing.gatewayPid !== process.pid && isPidAlive(existing.gatewayPid)) {
      const other = await fetch(`http://127.0.0.1:${config.panelPort}/api/ping`, { signal: AbortSignal.timeout(1200) }).then((r) => r.ok ? r.json() : null).catch(() => null);
      if (other && other.app === APP_ID) { console.error('Loyal 控制台已在运行。'); process.exit(0); }
    }
    originalRuntime = { ...existing, gatewayPid: process.pid, gatewayStartedAt: processStartedAt };
    writeJsonAtomic(runtimeFile, originalRuntime);
    await listen(panelServer, config.panelPort, 'panel');
    await listen(apiServer, config.apiPort, 'api');
    logGateway(`gateway ${VERSION} started pid=${process.pid} panel=${config.panelPort} api=${config.apiPort} engine=${config.enginePort}`);
    await engine.recover();
    const timer = setInterval(flushKeys, 2000); timer.unref();
    if (config.autoStartEngine && engine.status === 'stopped') {
      engine.start().catch((err) => logGateway(`auto-start failed: ${err.message}`));
    }
    console.log(`Loyal 控制台: http://127.0.0.1:${config.panelPort}`);
    console.log(`本地 API 网关: http://127.0.0.1:${config.apiPort}/v1`);
  } catch (err) {
    logGateway(`startup failed: ${err.stack || err.message}`);
    console.error(`Loyal 控制台启动失败：${err.message}`);
    if (originalRuntime.gatewayPid === process.pid) {
      try {
        const current = readJsonFile(runtimeFile, {}) || {};
        if (current.gatewayPid === process.pid) fs.rmSync(runtimeFile, { force: true });
      } catch { /* ignore */ }
    }
    process.exitCode = 1;
  }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(signal, () => { shutdown(signal).finally(() => process.exit(0)); });
  } catch { /* signal unavailable */ }
}
process.on('uncaughtException', (err) => { logGateway(`uncaughtException: ${err.stack || err.message}`); console.error(err); });
process.on('unhandledRejection', (err) => { logGateway(`unhandledRejection: ${err?.stack || err}`); console.error(err); });

if (require.main === module) main();

module.exports = { panelServer, apiServer, engine, awake };
