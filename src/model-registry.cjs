'use strict';

// Multi-model catalog. Each runnable model keeps its own persisted settings and
// engine backend; only one may own the local GPU/inference port at a time.
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_CONFIG, DIRS, applyPanelUpdate, saveConfig, readJsonFile, writeJsonAtomic } = require('./config.cjs');

const STATE_FILE = path.join(DIRS.data, 'models.json');
const WORKSPACE = process.env.LOYAL_WORKSPACE_ROOT || path.resolve(DIRS.root, '..');
const ALLOWED_KV = ['auto', 'compact', 'fp16', 'fkv5'];
const ALLOWED_EFFORT = ['none', 'low', 'medium', 'high', 'xhigh'];
const ALLOWED_CTX = [8192, 16384, 32768, 65536, 131072];

function defaultFermionProfile() {
  const modelDir = process.env.LOYAL_NEUTRINO_DIR || path.join(WORKSPACE, 'Neutrino-2');
  const python = process.env.FERMION_PYTHON || path.join(WORKSPACE, '.tools', 'neutrino-runtime', 'python312', 'python.exe');
  return {
    id: 'neutrino-2', kind: 'fermion', label: 'Neutrino-2', vendor: 'Fermion Research', modelAlias: 'neutrino-2',
    modelPath: modelDir, weightsFile: path.join(modelDir, 'neutrino-2-server.weights'),
    serverExe: python, enginePort: DEFAULT_CONFIG.enginePort, autoStartEngine: false,
    params: '26.4B · looped', format: 'FERMV510 · packed', sizeBytes: 4795427584, nativeContext: 131072,
    runtimeVersion: 'fermion-research 0.3.42',
    engine: { ctxSize: 32768, kvMode: 'auto', reasoningEffort: 'medium', speculative: false, temperature: 1.0, topP: 0.95 },
    ui: { eyebrow: 'FERMION RESEARCH / NEUTRINO-2', titleHtml: '小体积里，<br><em>深推理。</em>', description: '26.4B 循环推理模型 · 4.80 GB 极低比特权重 · 131K 原生上下文 · 支持思考强度与工具调用', chips: ['FERMV510', 'LOOPED', '26.4B'] },
  };
}

function loyalUi() {
  return { eyebrow: 'LOYAL / LOCAL', titleHtml: '思考在本机，<br><em>回答由 Loyal。</em>', description: '本地推理模型 · 支持深度思考与 OpenAI / Anthropic 兼容接入', chips: ['GGUF', 'LOCAL', 'OPENAI API'] };
}

function clone(v) { return JSON.parse(JSON.stringify(v)); }

class ModelRegistry {
  constructor({ legacyConfig, file = STATE_FILE, workspace = WORKSPACE } = {}) {
    this.file = file; this.workspace = workspace; this.listeners = new Set();
    const legacy = clone(legacyConfig || DEFAULT_CONFIG);
    this.ports = { panelPort: legacy.panelPort, apiPort: legacy.apiPort };
    const loyal = { id: 'loyal', kind: 'llama', label: 'Loyal 6GB', vendor: 'Loyal', modelAlias: legacy.modelAlias, modelPath: legacy.modelPath, serverExe: legacy.serverExe, enginePort: legacy.enginePort, autoStartEngine: legacy.autoStartEngine, params: '27B · ternary', format: 'GGUF · TQ1_0', sizeBytes: 6163839520, nativeContext: 262144, engine: legacy.engine, ui: loyalUi() };
    const fermion = defaultFermionProfile();
    let stored = {};
    try { stored = readJsonFile(this.file, {}) || {}; } catch { stored = {}; }
    const savedLoyal = stored.models?.loyal;
    if (savedLoyal) { Object.assign(loyal, savedLoyal); loyal.kind = 'llama'; loyal.ui = loyalUi(); }
    const savedFermion = stored.models?.['neutrino-2'];
    if (savedFermion) { Object.assign(fermion, savedFermion); fermion.kind = 'fermion'; fermion.ui = defaultFermionProfile().ui; fermion.engine = { ...defaultFermionProfile().engine, ...(savedFermion.engine || {}) }; }
    // Paths/environment are machine-local deployment details, not personalizations.
    if (!legacy._fromRegistry) {
      loyal.modelAlias = legacy.modelAlias; loyal.modelPath = legacy.modelPath; loyal.serverExe = legacy.serverExe; loyal.enginePort = legacy.enginePort; loyal.autoStartEngine = legacy.autoStartEngine; loyal.engine = legacy.engine;
    }
    fermion.serverExe = process.env.FERMION_PYTHON || fermion.serverExe; fermion.enginePort = loyal.enginePort;
    this.models = { loyal, 'neutrino-2': fermion };
    const wanted = stored.activeModel || process.env.LOYAL_ACTIVE_MODEL || 'loyal';
    this.activeModel = this.models[wanted] ? wanted : 'loyal';
    this._persist();
  }

  _persist() {
    const data = { version: 1, activeModel: this.activeModel, models: {} };
    for (const [id, p] of Object.entries(this.models)) { if (p.kind === 'fermion' || p.ui) data.models[id] = p; }
    writeJsonAtomic(this.file, data);
  }

  active() { return this.models[this.activeModel]; }
  get(id) { return this.models[id]; }
  select(id) {
    if (!this.models[id]) throw Object.assign(new Error('未知模型：' + id), { statusCode: 404, code: 'model_not_found' });
    if (!this.availability(this.models[id]).available) throw Object.assign(new Error(this.availability(this.models[id]).reason), { statusCode: 409, code: 'model_unavailable' });
    this.activeModel = id; this._persist(); return this.active();
  }

  availability(p) {
    if (p.kind === 'llama') {
      if (!fs.existsSync(p.modelPath)) return { available: false, reason: '模型文件不存在：' + p.modelPath };
      if (!fs.existsSync(p.serverExe)) return { available: false, reason: 'llama-server 运行时不存在' };
      return { available: true, reason: '' };
    }
    if (p.kind === 'fermion') {
      if (!fs.existsSync(p.weightsFile || path.join(p.modelPath, 'neutrino-2-server.weights'))) return { available: false, reason: 'Neutrino-2 server 权重尚未下载完成' };
      if (!fs.existsSync(p.serverExe)) return { available: false, reason: 'Fermion 运行时尚未安装（缺少隔离 Python）' };
      return { available: true, reason: '' };
    }
    return { available: false, reason: '尚未配置兼容推理后端' };
  }

  updateActive(patch) {
    const p = this.active(); let next;
    if (p.kind === 'llama') {
      next = applyPanelUpdate(p, patch); Object.assign(p, next); saveConfig({ ...next, panelPort: this.ports.panelPort, apiPort: this.ports.apiPort });
    } else {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Object.assign(new Error('请求体必须是 JSON 对象'), { statusCode: 400, code: 'invalid_config' });
      next = clone(p);
      for (const key of Object.keys(patch)) if (!['engine', 'autoStartEngine'].includes(key)) throw Object.assign(new Error(`不支持的配置项：${key}`), { statusCode: 400, code: 'unsupported_config_key' });
      if (patch.autoStartEngine !== undefined) { if (typeof patch.autoStartEngine !== 'boolean') throw Object.assign(new Error('autoStartEngine 必须是布尔值'), { statusCode: 400 }); next.autoStartEngine = patch.autoStartEngine; }
      if (patch.engine && typeof patch.engine === 'object') for (const [k, v] of Object.entries(patch.engine)) {
        if (k === 'ctxSize') { if (!ALLOWED_CTX.includes(v)) throw Object.assign(new Error('Neutrino-2 ctxSize 必须是 8192–131072 的受支持值'), { statusCode: 400 }); next.engine[k] = v; }
        else if (k === 'kvMode') { if (!ALLOWED_KV.includes(v)) throw Object.assign(new Error('kvMode 无效'), { statusCode: 400 }); next.engine[k] = v; }
        else if (k === 'reasoningEffort') { if (!ALLOWED_EFFORT.includes(v)) throw Object.assign(new Error('reasoningEffort 无效'), { statusCode: 400 }); next.engine[k] = v; }
        else if (k === 'speculative') { if (typeof v !== 'boolean') throw Object.assign(new Error('speculative 必须是布尔值'), { statusCode: 400 }); next.engine[k] = v; }
        else throw Object.assign(new Error('Neutrino-2 不支持该项：engine.' + k), { statusCode: 400 });
      }
      this.models[p.id] = next;
    }
    this._persist(); return this.models[p.id];
  }

  // Legacy projected view consumed by the existing llama EngineManager and status fields.
  activeConfig() { return this.active(); }
  legacy() {
    const p = this.models.loyal;
    return { panelPort: this.ports.panelPort, apiPort: this.ports.apiPort, enginePort: p.enginePort, modelPath: p.modelPath, serverExe: p.serverExe, modelAlias: p.modelAlias, autoStartEngine: p.autoStartEngine, engine: clone(p.engine) };
  }

  discovered() {
    const known = new Set(['loyal', 'neutrino-2']);
    const excluded = new Set(['.tools', '.git', 'node_modules', 'loyal-panel', 'LoyalPanel-public', 'runtime', 'models', 'data']);
    const managedDirs = new Set([path.resolve(path.dirname(this.models.loyal.modelPath)), path.resolve(this.models['neutrino-2'].modelPath)]);
    const out = [];
    let entries = [];
    try { entries = fs.readdirSync(this.workspace, { withFileTypes: true }); } catch { return out; }
    for (const ent of entries) {
      if (!ent.isDirectory() || excluded.has(ent.name) || known.has(ent.name) || /^pip-(unpack|metadata|install|ephem|build)-|^\.tmp/i.test(ent.name)) continue;
      const dir = path.join(this.workspace, ent.name); let files = [];
      if (managedDirs.has(path.resolve(dir))) continue;
      try { files = fs.readdirSync(dir); } catch { continue; }
      let format = '未知格式'; let reason = '尚未配置兼容的推理后端'; let bytes = 0;
      const gguf = files.filter((f) => /\.gguf$/i.test(f)); const st = files.filter((f) => /\.safetensors$/i.test(f)); const pyt = files.filter((f) => /^pytorch_model.*\.bin$/i.test(f));
      if (gguf.length) { format = 'GGUF'; reason = '检测到 GGUF，当前仅注册 Loyal 的补丁运行时；该模型尚未添加适配配置'; for (const f of gguf) try { bytes += fs.statSync(path.join(dir, f)).size; } catch {} }
      else if (st.length) { format = `${st.length} × safetensors`; reason = '全精度/Hugging Face 分片权重；缺少兼容的推理运行时或量化转换'; for (const f of st) try { bytes += fs.statSync(path.join(dir, f)).size; } catch {} }
      else if (pyt.length) { format = 'PyTorch / CANN'; reason = '专用 PyTorch/CANN 检查点；需要对应的模型代码与 CANN 运行时'; for (const f of pyt) try { bytes += fs.statSync(path.join(dir, f)).size; } catch {} }
      else if (!files.length) { format = '空目录'; reason = '目录为空，尚未放入模型文件'; }
      out.push({ id: 'found:' + ent.name, label: ent.name, kind: 'unsupported', available: false, selectable: false, format, sizeBytes: bytes, reason, active: false });
    }
    return out.sort((a, b) => a.label.localeCompare(b.label));
  }

  catalog(engineInfo) {
    const built = Object.values(this.models).map((p) => {
      const a = this.availability(p); return {
        id: p.id, label: p.label, vendor: p.vendor, kind: p.kind, backend: p.kind === 'fermion' ? 'Fermion CUDA' : 'llama.cpp CUDA', format: p.format, params: p.params, sizeBytes: p.sizeBytes, nativeContext: p.nativeContext,
        available: a.available, selectable: a.available, active: p.id === this.activeModel, reason: a.reason, modelAlias: p.modelAlias,
        status: p.id === this.activeModel ? engineInfo.status : 'stopped',
      };
    });
    return [...built, ...this.discovered().map((m) => ({ ...m, status: 'unavailable' }))];
  }
}

module.exports = { ModelRegistry, defaultFermionProfile, ALLOWED_KV, ALLOWED_EFFORT, ALLOWED_CTX, WORKSPACE };
