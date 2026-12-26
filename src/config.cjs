'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DIRS = {
  root: ROOT,
  data: path.join(ROOT, 'data'),
  logs: path.join(ROOT, 'logs'),
  runtime: path.join(ROOT, 'runtime'),
  public: path.join(ROOT, 'public'),
};

function ensureDirs() {
  for (const dir of [DIRS.data, DIRS.logs]) fs.mkdirSync(dir, { recursive: true });
}

const CONFIG_FILE = path.join(DIRS.data, 'config.json');

// Portable starter defaults. No hardware profile or absolute local path is
// baked into the public source. Override the model/runtime locations through
// LOYAL_MODEL_PATH and LOYAL_SERVER_EXE, or edit data/config.json after first
// launch. Sampling defaults are the officially recommended Loyal values.
const STARTER_THREADS = Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2)));
const DEFAULT_CONFIG = Object.freeze({
  panelPort: 8787,
  apiPort: 8788,
  enginePort: 18080,
  modelPath: process.env.LOYAL_MODEL_PATH || path.join(ROOT, 'models', 'model.gguf'),
  serverExe: process.env.LOYAL_SERVER_EXE || path.join(DIRS.runtime, 'llama-server.exe'),
  modelAlias: 'loyal',
  autoStartEngine: false,
  engine: {
    ctxSize: 8192,
    gpuLayers: 0,
    flashAttn: 'auto',
    threads: STARTER_THREADS,
    threadsBatch: STARTER_THREADS,
    parallel: 1,
    cacheTypeK: 'f16',
    cacheTypeV: 'f16',
    // Loyal recommended sampling defaults (passed to llama-server at launch).
    temperature: 1.0,
    topP: 0.95,
    topK: 20,
    minP: 0,
    presencePenalty: 1.5,
    // Optional: requires a llama-server build with --sleep-idle-seconds and
    // --cache-ram support. Kept off in portable starter defaults.
    diskMode: false,
    sleepIdleSeconds: 120,
    extraArgs: [],
  },
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw err;
  }
}

function writeJsonAtomic(file, value, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: mode || 0o600 });
  fs.renameSync(tmp, file);
}

function mergeDefaults(stored) {
  const base = clone(DEFAULT_CONFIG);
  if (!stored || typeof stored !== 'object') return base;
  for (const key of Object.keys(base)) {
    if (key === 'engine') continue;
    if (stored[key] !== undefined) base[key] = stored[key];
  }
  if (stored.engine && typeof stored.engine === 'object') {
    for (const key of Object.keys(base.engine)) {
      if (stored.engine[key] !== undefined) base.engine[key] = stored.engine[key];
    }
  }
  return base;
}

function validateConfig(input) {
  const c = clone(input);
  const fail = (msg) => { throw Object.assign(new Error(msg), { statusCode: 400, code: 'invalid_config' }); };
  for (const key of ['panelPort', 'apiPort', 'enginePort']) {
    if (!Number.isInteger(c[key]) || c[key] < 1024 || c[key] > 65535) fail(`${key} 必须是 1024–65535 的端口`);
  }
  const ports = [c.panelPort, c.apiPort, c.enginePort];
  if (new Set(ports).size !== ports.length) fail('面板端口、API 端口和引擎内部端口不能重复');
  const e = c.engine;
  if (!e || typeof e !== 'object') fail('engine 配置无效');
  const int = (name, min, max) => {
    const v = Number(e[name]);
    if (!Number.isInteger(v) || v < min || v > max) fail(`${name} 必须是 ${min}–${max} 的整数`);
    e[name] = v;
  };
  int('ctxSize', 512, 262144);
  int('gpuLayers', 0, 999);
  int('threads', 1, Math.max(1, os.cpus().length));
  int('threadsBatch', 1, Math.max(1, os.cpus().length));
  int('parallel', 1, 8);
  const number = (name, min, max) => {
    const raw = e[name];
    if (raw === null || typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '')) fail(`${name} 必须是 ${min}–${max} 的数字`);
    const v = Number(raw);
    if (!Number.isFinite(v) || v < min || v > max) fail(`${name} 必须是 ${min}–${max} 的数字`);
    e[name] = v;
  };
  number('temperature', 0, 2);
  number('topP', 0.01, 1);
  int('topK', 0, 1000);
  number('minP', 0, 1);
  number('presencePenalty', -2, 2);
  int('sleepIdleSeconds', 5, 86400);
  if (typeof e.diskMode !== 'boolean') fail('diskMode 必须是布尔值');
  if (!['on', 'off', 'auto'].includes(e.flashAttn)) fail('flashAttn 只能是 on、off 或 auto');
  if (!['f16', 'q8_0', 'q4_0', 'bf16'].includes(e.cacheTypeK)) fail('cacheTypeK 无效');
  if (!['f16', 'q8_0', 'q4_0', 'bf16'].includes(e.cacheTypeV)) fail('cacheTypeV 无效');
  if (!Array.isArray(e.extraArgs) || e.extraArgs.some((a) => typeof a !== 'string' || /[\r\n\0]/.test(a))) fail('extraArgs 必须是字符串数组');
  if (typeof c.autoStartEngine !== 'boolean') fail('autoStartEngine 必须是布尔值');
  if (typeof c.modelAlias !== 'string' || !/^[A-Za-z0-9._:/-]{1,64}$/.test(c.modelAlias)) fail('modelAlias 无效');
  if (typeof c.modelPath !== 'string' || !c.modelPath) fail('modelPath 无效');
  if (typeof c.serverExe !== 'string' || !c.serverExe) fail('serverExe 无效');
  return c;
}

function loadConfig() {
  ensureDirs();
  let stored = null;
  try {
    stored = readJsonFile(CONFIG_FILE, null);
  } catch (err) {
    const broken = `${CONFIG_FILE}.broken-${Date.now()}`;
    fs.renameSync(CONFIG_FILE, broken);
  }
  const merged = validateConfig(mergeDefaults(stored));
  // Example configs use root-relative paths; normalize them so the engine can
  // be spawned from the runtime directory or any other working directory.
  if (!path.isAbsolute(merged.modelPath)) merged.modelPath = path.resolve(ROOT, merged.modelPath);
  if (!path.isAbsolute(merged.serverExe)) merged.serverExe = path.resolve(ROOT, merged.serverExe);
  if (!stored) saveConfig(merged);
  return merged;
}

function saveConfig(config) {
  ensureDirs();
  writeJsonAtomic(CONFIG_FILE, validateConfig(config));
}

// Only this subset may be changed through the HTTP control API.
function applyPanelUpdate(current, patch) {
  if (!patch || typeof patch !== 'object') throw Object.assign(new Error('请求体必须是 JSON 对象'), { statusCode: 400 });
  const next = clone(current);
  const fail = (key) => { throw Object.assign(new Error(`不支持的配置项：${key}`), { statusCode: 400, code: 'unsupported_config_key' }); };
  for (const key of Object.keys(patch)) if (!['engine', 'autoStartEngine'].includes(key)) fail(key);
  if (patch.engine && typeof patch.engine === 'object') {
    const allowedEngine = ['ctxSize', 'gpuLayers', 'flashAttn', 'threads', 'threadsBatch', 'parallel', 'cacheTypeK', 'cacheTypeV', 'temperature', 'topP', 'topK', 'minP', 'presencePenalty', 'diskMode', 'sleepIdleSeconds'];
    for (const key of Object.keys(patch.engine)) if (!allowedEngine.includes(key)) fail(`engine.${key}`);
    for (const key of allowedEngine) if (patch.engine[key] !== undefined) next.engine[key] = patch.engine[key];
  }
  if (patch.autoStartEngine !== undefined) next.autoStartEngine = patch.autoStartEngine;
  return validateConfig(next);
}

module.exports = { ROOT, DIRS, CONFIG_FILE, DEFAULT_CONFIG, ensureDirs, loadConfig, saveConfig, applyPanelUpdate, validateConfig, writeJsonAtomic, readJsonFile };
