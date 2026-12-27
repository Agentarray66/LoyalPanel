'use strict';

const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DIRS, readJsonFile, writeJsonAtomic } = require('./config.cjs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function tasklistImage(pid) {
  try {
    const r = spawnSync('tasklist.exe', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const line = (r.stdout || '').split(/\r?\n/).find((l) => l.startsWith('"'));
    if (!line) return null;
    return line.split('","')[0].replace(/^"/, '');
  } catch {
    return null;
  }
}

function killTree(pid) {
  if (!isPidAlive(pid)) return true;
  try {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 });
  } catch { /* best effort */ }
  return !isPidAlive(pid);
}

function readTail(file, maxLines = 80, maxBytes = 256 * 1024) {
  try {
    const stat = fs.statSync(file);
    if (stat.size === 0) return [];
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).filter(Boolean).slice(-maxLines);
  } catch {
    return [];
  }
}

class EngineManager extends EventEmitter {
  constructor({ getConfig, runtimeFile, logsDir, internalKey }) {
    super();
    this.getConfig = getConfig;
    this.runtimeFile = runtimeFile;
    this.logFile = path.join(logsDir, 'engine.log');
    this.internalKey = internalKey;
    this.status = 'stopped';
    this.child = null;
    this.pid = null;
    this.adopted = false;
    this.startedAt = null;
    this.readyAt = null;
    this.lastError = null;
    this.lastExit = null;
    this._intentional = false;
    this._runToken = 0;
    this.runtimeInfo = null;
  }

  info() {
    const c = this.getConfig ? this.getConfig() : {};
    return {
      modelId: c.id || 'loyal', kind: c.kind || 'llama', label: c.label || c.modelAlias || 'Loyal',
      status: this.status, pid: this.pid, adopted: this.adopted, startedAt: this.startedAt, readyAt: this.readyAt,
      lastError: this.lastError, lastExit: this.lastExit, logFile: this.logFile, runtime: this.runtimeInfo || null,
    };
  }

  _setStatus(next, extra = {}) {
    this.status = next;
    Object.assign(this, extra);
    this.emit('change', this.info());
  }

  _writeRuntime(patch) {
    try {
      const current = readJsonFile(this.runtimeFile, {}) || {};
      writeJsonAtomic(this.runtimeFile, { ...current, ...patch });
    } catch { /* runtime hint is best-effort */ }
  }

  _appendLog(line) {
    try {
      fs.appendFileSync(this.logFile, `${line}\n`, 'utf8');
    } catch { /* best effort */ }
  }

  buildArgs(config = this.getConfig()) {
    if (config.kind === 'fermion') {
      const e = config.engine;
      return [
        // The CLI recognizes the `neutrino-2` alias (a bare local directory is
        // misclassified as a TRTC container). FERMION_MODEL_DIR points discovery
        // at our own sibling folder, so no download/cache copy is triggered.
        '-m', 'fermion.cli', 'serve', 'neutrino-2',
        '--host', '127.0.0.1', '--port', String(config.enginePort),
        '--ctx', String(e.ctxSize), '--kv', String(e.kvMode || 'auto'), '--effort', String(e.reasoningEffort || 'medium'),
        '--api-key', this.internalKey, ...(e.speculative === true ? ['--force-spec'] : ['--no-spec']),
      ];
    }
    const e = config.engine;
    const args = [
      '--model', config.modelPath,
      '--alias', config.modelAlias,
      '--host', '127.0.0.1',
      '--port', String(config.enginePort),
      '--ctx-size', String(e.ctxSize),
      '--gpu-layers', String(e.gpuLayers),
      '--flash-attn', String(e.flashAttn),
      '--jinja',
      '--reasoning-format', 'deepseek',
      '--temp', String(e.temperature),
      '--top-p', String(e.topP),
      '--top-k', String(e.topK),
      '--min-p', String(e.minP),
      '--presence-penalty', String(e.presencePenalty),
      '--threads', String(e.threads),
      '--threads-batch', String(e.threadsBatch),
      '--parallel', String(e.parallel),
      '--cache-type-k', e.cacheTypeK,
      '--cache-type-v', e.cacheTypeV,
      '--api-key', this.internalKey,
    ];
    if (e.diskMode) {
      // Explicit file-backed mapping; the server keeps no guest prompt cache
      // and destroys/reloads the model and KV automatically after idle.
      args.push('--load-mode', 'mmap', '--cache-ram', '0', '--sleep-idle-seconds', String(e.sleepIdleSeconds));
    }
    if (Array.isArray(e.extraArgs)) args.push(...e.extraArgs);
    return args;
  }

  async _health(timeoutMs = 2000) {
    try {
      const r = await fetch(`http://127.0.0.1:${this.getConfig().enginePort}/health`, {
        headers: { Authorization: `Bearer ${this.internalKey}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) return null;
      return await r.json().catch(() => ({ status: 'ok' }));
    } catch {
      return null;
    }
  }

  async recover() {
    const runtime = readJsonFile(this.runtimeFile, {}) || {};
    const pid = Number(runtime.enginePid);
    if (!isPidAlive(pid)) {
      this.pid = null;
      return false;
    }
    const image = tasklistImage(pid);
    const kind = this.getConfig().kind || 'llama';
    if (!image || !(kind === 'fermion' ? /^python(\.exe)?$/i.test(image) : /^llama-server(\.exe)?$/i.test(image)) || (runtime.engineModelId && runtime.engineModelId !== (this.getConfig().id || 'loyal'))) {
      this.pid = null;
      this._writeRuntime({ enginePid: null });
      return false;
    }
    const health = await this._health(1500);
    if (!health) return false;
    this.child = null;
    this.adopted = true;
    this.pid = pid;
    this.startedAt = runtime.engineStartedAt || Date.now();
    this.readyAt = Date.now();
    this.lastError = null;
    this._writeRuntime({ enginePid: pid });
    this._setStatus('running');
    return true;
  }

  async start() {
    if (this.status === 'running' || this.status === 'starting') return this.info();
    if (this.status === 'stopping') throw Object.assign(new Error('引擎正在停止，请稍后再启动'), { statusCode: 409, code: 'engine_busy' });
    const config = this.getConfig();
    const fermion = config.kind === 'fermion';
    if (!fs.existsSync(fermion ? (config.weightsFile || config.modelPath) : config.modelPath)) {
      this._setStatus('error', { lastError: fermion ? 'Neutrino-2 权重不存在：' + (config.weightsFile || config.modelPath) : `模型文件不存在：${config.modelPath}`, pid: null, startedAt: null, readyAt: null });
      throw Object.assign(new Error(this.lastError), { statusCode: 500, code: 'model_missing' });
    }
    if (!fs.existsSync(config.serverExe)) {
      this._setStatus('error', { lastError: `运行时不存在：${config.serverExe}`, pid: null, startedAt: null, readyAt: null });
      throw Object.assign(new Error(this.lastError), { statusCode: 500, code: 'runtime_missing' });
    }
    const args = this.buildArgs(config);
    this._intentional = false;
    this.lastError = null;
    this.lastExit = null;
    this.readyAt = null;
    this.startedAt = Date.now();
    this.adopted = false;
    this.runtimeInfo = null;
    if (fermion) fs.appendFileSync(this.logFile, `\n[${new Date().toISOString()}] panel: model switched to ${config.label || config.id} · backend fermion-research · serving ${config.modelPath}\n`, 'utf8');
    this._appendLog(`[${new Date().toISOString()}] panel: starting ${fermion ? 'Fermion Neutrino-2' : 'llama-server'} (ctx=${config.engine.ctxSize}${fermion ? `, kv=${config.engine.kvMode}, effort=${config.engine.reasoningEffort}` : `, gpu-layers=${config.engine.gpuLayers}`})`);
    let fd;
    let child;
    try {
      fd = fs.openSync(this.logFile, 'a');
      const env = { ...process.env, PATH: `${path.dirname(config.serverExe)};${process.env.PATH || ''}`, CUDA_VISIBLE_DEVICES: process.env.CUDA_VISIBLE_DEVICES || '0', PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' };
      if (fermion) {
        env.FERMION_MODEL_DIR = config.modelPath; env.FERMION_HOME = path.join(DIRS.data, 'fermion'); env.FERMION_BACKEND = 'cuda'; env.FERMION_NO_REQUEST_LOG = '1';
        // Allow larger contexts on smaller GPUs: the official NVIDIA runtime defaults its expert-offload target to 16K.
        // Matching that target to the requested context lets it move more expert layers to system RAM when needed.
        env.N2_MOE_HOST_CTX = String(config.engine.ctxSize);
        env.HF_HUB_OFFLINE = '1'; // weights are already local; never auto-fetch a draft or anything else at launch
      }
      child = spawn(config.serverExe, args, { cwd: fermion ? DIRS.root : path.dirname(config.serverExe), env, windowsHide: true, stdio: ['ignore', fd, fd] });
    } catch (err) {
      this._setStatus('error', { lastError: `无法启动推理进程：${err.message}`, pid: null });
      throw Object.assign(new Error(this.lastError), { statusCode: 500, code: 'spawn_failed' });
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    this.child = child;
    this.pid = child.pid;
    this._writeRuntime({ enginePid: this.pid, engineStartedAt: this.startedAt, engineModelId: config.id || 'loyal', engineKind: config.kind || 'llama' });
    this._setStatus('starting');
    child.once('error', (err) => {
      if (this.child !== child) return;
      this.lastError = `推理进程错误：${err.message}`;
    });
    child.once('exit', (code, signal) => this._onExit(child, code, signal));
    const token = ++this._runToken;
    this._waitReady(child, token).catch(() => {});
    return this.info();
  }

  async _waitReady(child, token) {
    const fermion = this.getConfig().kind === 'fermion';
    const deadline = Date.now() + 5 * 60 * 1000;
    while (this.child === child && this._runToken === token && this.status === 'starting' && Date.now() < deadline) {
      const health = await this._health(1800);
      if (this.child !== child || this._runToken !== token || this.status !== 'starting') return;
      if (health && String(health.status || 'ok') === 'ok') {
        // llama-server reports "ok" before its first inference has paid for
        // lazy CUDA module loading and page-in of the memory-mapped weights.
        // A tiny real inference here makes "运行中" mean actually responsive.
        if (!fermion) await this._warmup(token);
        else this.runtimeInfo = { maxSeq: Number(health.max_seq) || null, kvLabel: health.kv_label || null, kvMb: health.kv_mb ?? null, effort: health.effort || null, backend: health.backend || null, version: health.version || null };
        if (this.child !== child || this._runToken !== token || this.status !== 'starting') return;
        this._setStatus('running', { readyAt: Date.now(), lastError: null });
        return;
      }
      await sleep(450);
    }
    if (this.status === 'starting' && this.child === child && this._runToken === token) {
      this.lastError = '模型加载超时（5 分钟）。请查看引擎日志或降低上下文长度后重试。';
      this._intentional = false;
      this._runToken++;
      const pid = this.pid;
      if (pid) killTree(pid);
      this.child = null;
      this.pid = null;
      this.readyAt = null;
      this._writeRuntime({ enginePid: null });
      this._setStatus('error', { lastExit: { code: null, signal: 'timeout', at: Date.now() } });
    }
  }

  async _warmup(token) {
    const config = this.getConfig();
    try {
      const r = await fetch(`http://127.0.0.1:${config.enginePort}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.internalKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: config.modelAlias, messages: [{ role: 'user', content: 'Reply with OK.' }],
          max_tokens: 1, temperature: 0, stream: false, chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(180000),
      });
      await r.text().catch(() => '');
      if (!r.ok) this._appendLog(`[${new Date().toISOString()}] panel: warmup returned HTTP ${r.status} (engine remains available)`);
    } catch (err) {
      if (this.child && this._runToken === token) this._appendLog(`[${new Date().toISOString()}] panel: warmup warning: ${err.message}`);
    }
  }

  _onExit(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    this.pid = null;
    this.runtimeInfo = null;
    this.readyAt = null;
    this._writeRuntime({ enginePid: null });
    const exit = { code, signal: signal || null, at: Date.now() };
    if (this.status === 'stopping' || this._intentional) {
      this._setStatus('stopped', { lastError: null, lastExit: exit });
      return;
    }
    const wasStarting = this.status === 'starting';
    const tail = readTail(this.logFile, 8).filter((l) => /error|failed|abort|out of memory|cuda|unable/i.test(l)).slice(-3).join(' · ');
    const reason = wasStarting ? `模型加载失败（退出码 ${code ?? signal}）` : `推理进程意外退出（退出码 ${code ?? signal}）`;
    this._setStatus('error', { lastError: tail ? `${reason}：${tail.slice(-500)}` : reason, lastExit: exit });
  }

  async stop() {
    if (this.status === 'stopped' && !this.pid && !this.child) return this.info();
    this._intentional = true;
    this.runtimeInfo = null;
    this._runToken++;
    const child = this.child;
    const pid = this.pid;
    if (this.status !== 'stopped') this._setStatus('stopping');
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => {
        if (child.exitCode !== null) return resolve(true);
        const timer = setTimeout(() => resolve(false), 10000);
        child.once('exit', () => { clearTimeout(timer); resolve(true); });
      });
      try { child.kill(); } catch { /* already gone */ }
      let ok = await exited;
      if (!ok && pid && isPidAlive(pid)) killTree(pid);
      if (!ok) {
        // Give the exit event a moment to be delivered after taskkill.
        for (let i = 0; i < 10 && this.child === child; i++) await sleep(100);
      }
      if (this.child === child) {
        this.child = null;
        this.pid = null;
        this.readyAt = null;
        this._writeRuntime({ enginePid: null });
        this._setStatus('stopped', { lastExit: { code: child.exitCode, signal: child.signalCode || 'terminated', at: Date.now() } });
      }
    } else {
      if (pid && isPidAlive(pid)) {
        const image = tasklistImage(pid);
        const kind = this.getConfig().kind || 'llama';
        if (image && (kind === 'fermion' ? /^python(\.exe)?$/i.test(image) : /^llama-server(\.exe)?$/i.test(image))) {
          const ok = killTree(pid);
          if (!ok) {
            this._intentional = false;
            this._setStatus('error', { lastError: `无法结束推理进程 ${pid}，请在任务管理器中重试` });
            throw Object.assign(new Error(this.lastError), { statusCode: 500, code: 'stop_failed' });
          }
        }
      }
      this.child = null;
      this.pid = null;
      this.adopted = false;
      this.readyAt = null;
      this._writeRuntime({ enginePid: null });
      this._setStatus('stopped', { lastExit: { code: 0, signal: 'terminated', at: Date.now() } });
    }
    return this.info();
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  tailLog(maxLines = 200) {
    return readTail(this.logFile, maxLines);
  }
}

module.exports = { EngineManager, isPidAlive, tasklistImage, killTree, readTail };
