/* Loyal Console front-end — no external dependencies, no telemetry. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const state = {
    status: null,
    keys: [],
    secrets: new Map(),
    activeKeyId: null,
    revealedKeys: new Set(),
    showQuickKey: false,
    snippet: 'openai',
    logSource: 'engine',
    logFollow: true,
    logText: '',
    settingsDirty: false,
    settingsLoaded: false,
    waitingForReady: false,
    actionPending: false,
    powerPending: false,
    shutdownRequested: false,
    online: false,
    modelId: null,
    modelSwitching: false,
  };
  // Snapshot the llama.cpp-specific choices once; Fermion profiles use a
  // different schema and swap these controls without reloading the page.
  const ORIGINAL_OPTIONS = { ctx: $('setCtx').innerHTML, layers: $('setGpuLayers').innerHTML, cache: $('setCache').innerHTML };

  const ICONS = {
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="2.6"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
    rotate: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
  };

  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtInt = (n) => Number(n).toLocaleString('en-US');
  const fmtTime = (iso) => {
    if (!iso) return '尚未使用';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  };
  const fmtDuration = (ms) => {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h} 小时 ${m} 分`;
    if (m > 0) return `${m} 分 ${String(s).padStart(2, '0')} 秒`;
    return `${s} 秒`;
  };
  const activeKey = () => state.keys.find((k) => k.id === state.activeKeyId) || state.keys[0] || null;
  const activeSecret = () => { const k = activeKey(); return k ? state.secrets.get(k.id) || '' : ''; };

  function toast(message, kind = 'success', timeout = 3600) {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    const dot = document.createElement('i');
    const text = document.createElement('span');
    text.textContent = message;
    el.append(dot, text);
    $('toastStack').appendChild(el);
    const remove = () => { el.classList.add('out'); setTimeout(() => el.remove(), 260); };
    const timer = setTimeout(remove, timeout);
    el.addEventListener('click', () => { clearTimeout(timer); remove(); });
  }

  async function admin(path, options = {}) {
    const headers = { 'x-loyal-client': 'panel' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, {
      method: options.method || 'GET', headers, cache: 'no-store',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal || AbortSignal.timeout(15000),
    });
    let data = {};
    try { data = await response.json(); } catch { data = {}; }
    if (!response.ok) {
      const error = new Error(data.message || data.error || `请求失败（HTTP ${response.status}）`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async function copyText(text) {
    if (!text) throw new Error('没有可复制的内容');
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch { /* fall through to legacy copy */ }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    if (!ok) throw new Error('浏览器不允许自动复制，请手动选择文本复制');
    return true;
  }

  function flashCopied(button) {
    if (!button) return;
    button.classList.add('copied');
    const original = button.innerHTML;
    button.innerHTML = ICONS.check;
    setTimeout(() => { button.innerHTML = original; button.classList.remove('copied'); }, 1500);
  }

  // -------------------------------------------------------------------------
  // Status polling and hero controls
  // -------------------------------------------------------------------------
  const STATE_UI = {
    stopped: { orbit: 'state-stopped', title: '已停止', button: '启动模型', btnClass: 'btn-primary btn-power', disabled: false },
    starting: { orbit: 'state-starting', title: '正在加载模型…', button: '正在启动…', btnClass: 'btn-power busy', disabled: true },
    running: { orbit: 'state-running', title: '运行中', button: '停止模型', btnClass: 'btn-power running', disabled: false },
    stopping: { orbit: 'state-stopping', title: '正在停止…', button: '正在停止…', btnClass: 'btn-power busy', disabled: true },
    error: { orbit: 'state-error', title: '运行异常', button: '重新启动', btnClass: 'btn-primary btn-power', disabled: false },
  };

  function setConnection(online) {
    state.online = online;
    const badge = $('connBadge');
    badge.classList.toggle('online', online);
    badge.classList.toggle('offline', !online);
    $('connLabel').textContent = online ? '控制台在线' : (state.shutdownRequested ? '控制台已关闭' : '控制台离线');
  }

  function renderDiskModeState(enabled, sleeping = false) {
    const pill = $('diskModeState');
    pill.textContent = !enabled ? '未启用' : sleeping ? '已卸载 · 待命' : '已启用';
    pill.className = `mode-pill${!enabled ? '' : sleeping ? ' asleep' : ' on'}`;
    $('diskModeOptions').classList.toggle('disabled', !enabled);
    $('setSleepIdle').disabled = !enabled;
  }

  function renderPower(s) {
    const btn = $('btnKeepAwake');
    const power = s?.power || {};
    const active = power.active === true;
    btn.classList.toggle('on', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.disabled = state.powerPending || !state.online || power.supported === false;
    btn.title = active ? '保持唤醒：已开启（系统不会自动休眠或熄屏，点击关闭）' : '保持唤醒：已关闭（点击后只要控制台在线，就阻止系统自动休眠和熄屏）';
    btn.setAttribute('aria-label', active ? '关闭保持唤醒，当前已阻止自动休眠和熄屏' : '开启保持唤醒，阻止系统自动休眠和熄屏');
  }

  const MODEL_STATUS_TEXT = { stopped: '已停止', starting: '加载中', running: '运行中', stopping: '停止中', error: '异常', unavailable: '未适配' };
  function renderModels(s) {
    const box = $('modelChoices'); const models = Array.isArray(s.models) ? s.models : [];
    const sig = JSON.stringify(models.map((m) => [m.id, m.label, m.active, m.available, m.status, m.reason, m.format, m.kind]));
    if (box.dataset.signature === sig && box.dataset.busy === String(state.modelSwitching)) return;
    box.dataset.signature = sig; box.dataset.busy = String(state.modelSwitching);
    box.replaceChildren();
    for (const m of models) {
      if (m.kind === 'unsupported') continue;
      const active = m.active === true;
      const supported = m.available === true && m.selectable === true;
      const busy = active && ['starting', 'stopping'].includes(m.status);
      const b = document.createElement('button');
      b.type = 'button'; b.className = `model-choice kind-${m.kind}${active ? ' active' : ''}${supported ? '' : ' unavailable'}${busy ? ' busy' : ''}`;
      b.dataset.modelId = m.id; b.disabled = active || !supported || state.modelSwitching || state.actionPending;
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
      b.title = supported ? (active ? `当前模型：${m.label}` : `切换到 ${m.label}；会先停止当前模型`) : `${m.label}：${m.reason || '当前不可用'}`;
      const glyph = document.createElement('span'); glyph.className = 'model-glyph'; glyph.textContent = m.kind === 'fermion' ? 'N2' : m.kind === 'llama' ? 'L6' : '—';
      const copy = document.createElement('span'); copy.className = 'model-choice-copy';
      const name = document.createElement('strong'); name.textContent = m.label;
      const detail = document.createElement('small'); detail.textContent = supported ? `${m.backend || m.kind} · ${m.format || ''}`.replace(/\s·\s$/, '') : (m.reason || '当前不可用');
      copy.append(name, detail);
      const st = document.createElement('span'); st.className = 'model-choice-state'; const dot = document.createElement('i'); const stateLabel = document.createElement('span'); stateLabel.className = 'model-state-label'; stateLabel.textContent = active ? (MODEL_STATUS_TEXT[m.status] || m.status) : supported ? '可切换' : m.kind === 'unsupported' ? '已发现' : '不可用'; st.append(dot, stateLabel);
      b.append(glyph, copy, st);
      if (supported && !active) b.addEventListener('click', () => switchModel(m.id, m.label));
      box.append(b);
    }
    const activeModel = models.find((m) => m.active); const runnable = models.filter((m) => m.kind !== 'unsupported'); const extraModels = models.filter((m) => m.kind === 'unsupported');
    $('activeModelHint').textContent = activeModel ? `当前：${activeModel.label} · ${runnable.length} 个可运行模型` : '模型库不可用';
    $('modelDiscoveredHint').textContent = extraModels.length ? `仅发现、尚未适配启动器：${extraModels.map((m) => `${m.label}（${m.format}）`).join(' · ')}` : '';
  }

  function applyProfileUI(s) {
    const c = s.config || {}; const ui = c.ui || {}; const fermion = c.kind === 'fermion';
    if (ui.eyebrow) $('heroKicker').textContent = ui.eyebrow;
    $('heroFlavor').innerHTML = fermion ? 'NEUTRINO-2 <span>/</span> 4.8GB' : 'LOYAL <span>/</span> 6GB';
    if (ui.titleHtml) $('heroTitle').innerHTML = ui.titleHtml;
    if (ui.description) $('heroDesc').textContent = ui.description;
    if (Array.isArray(ui.chips)) { const wrap = $('heroChips'); wrap.replaceChildren(); for (const label of ui.chips) { const span = document.createElement('span'); span.className = 'chip'; span.textContent = label; wrap.append(span); } }
    const scalarFields = ['gpuLayersField', 'flashField', 'parallelField', 'threadsField'];
    for (const id of scalarFields) $(id).classList.toggle('hidden', fermion);
    $('effortField').classList.toggle('hidden', !fermion);
    $('speculativeField').classList.toggle('hidden', !fermion);
    $('samplingBlock').classList.toggle('hidden', fermion);
    $('diskModeBlock').classList.toggle('hidden', fermion);
    $('setCtx').innerHTML = fermion
      ? '<option value="8192">8,192 tokens · 轻量</option><option value="16384">16,384 tokens</option><option value="32768">32,768 tokens · 推荐</option><option value="65536">65,536 tokens · 4-bit KV</option><option value="131072">131,072 tokens · 完整原生窗口（需足够显存）</option>'
      : ORIGINAL_OPTIONS.ctx;
    $('setGpuLayers').innerHTML = ORIGINAL_OPTIONS.layers;
    $('cacheLabel').innerHTML = fermion ? 'KV 缓存模式 <small>--kv · Fermion-KV</small>' : 'KV 缓存精度 <small>cache-type</small>';
    $('setCache').innerHTML = fermion
      ? '<option value="auto">auto · 按上下文与显存自动选择</option><option value="compact">compact · 4-bit 压缩，偏省显存</option><option value="balanced">balanced · 4-bit 均衡</option><option value="fp16">fp16 · 不压缩的 BF16/FP16 缓存</option><option value="fkv5">fkv5 · 实验性超小缓存（SM80+）</option>'
      : ORIGINAL_OPTIONS.cache;
    $('settingsSubtitle').textContent = fermion
      ? 'Neutrino-2 · Fermion 运行时专属配置（上下文、KV 压缩与思考力度）；不适用 llama.cpp 的显存分层或磁盘卸载参数。'
      : `Loyal · llama.cpp 专属配置（GPU 分层、KV 精度、磁盘按需、采样）；只影响当前模型，切换回来会恢复已保存的值。`;
    document.getElementById('settings').dataset.kind = c.kind || 'llama';
  }
  async function switchModel(id, label) {
    if (state.modelSwitching || state.actionPending || !state.online || id === state.modelId) return;
    const running = ['running', 'starting'].includes(state.status?.engine?.status);
    if (running && !window.confirm(`切换到 ${label} 需要先停止当前模型，正在处理的请求会中断。继续吗？`)) return;
    state.modelSwitching = true; state.waitingForReady = false;
    if (state.status) { state.status.engine = { ...state.status.engine, status: 'stopping' }; renderModels(state.status); applyStatus(state.status); }
    try {
      await admin('/api/models/select', { method: 'POST', body: { id }, signal: AbortSignal.timeout(40000) });
      state.settingsLoaded = false; state.settingsDirty = false; state.modelId = null;
      await refreshStatus();
      toast(`已切换到 ${label}。参数与界面已按该模型的后端适配，点击「启动模型」加载。`, 'success', 5000);
    } catch (err) {
      toast(`切换模型失败：${err.message}`, 'error', 6000);
    } finally {
      state.modelSwitching = false; await refreshStatus();
    }
  }

  function applyStatus(s) {
    state.status = s;
    setConnection(true);
    renderPower(s);
    const modelChanged = state.modelId !== s.activeModel;
    state.modelId = s.activeModel;
    if (modelChanged) { applyProfileUI(s); state.settingsLoaded = false; state.settingsDirty = false; }
    renderModels(s);
    const e = s.engine;
    const ui = STATE_UI[e.status] || STATE_UI.stopped;
    const sleeping = e.status === 'running' && e.sleeping === true;
    const orbit = $('powerOrbit');
    // Preserve controller-owned orbit-* classes and avoid rewriting an identical
    // className every poll (which would invalidate style/animation each time).
    const orbitOwned = ['orbit-live', 'orbit-starting', 'orbit-running'].filter((name) => orbit.classList.contains(name));
    const orbitClass = ['power-orbit', ui.orbit, ...(sleeping ? ['state-sleeping'] : []), ...orbitOwned].join(' ');
    if (orbit.className !== orbitClass) orbit.className = orbitClass;
    const stateRow = document.querySelector('.state-row');
    stateRow.className = `state-row state-${e.status}${sleeping ? ' state-sleeping' : ''}`;
    $('stateTitle').textContent = sleeping ? '磁盘待命' : ui.title;
    if (e.status === 'running') {
      $('stateDetail').textContent = sleeping ? `PID ${e.pid || '外部接管'} · 权重与 KV 已卸载 · 下次 API 请求自动载入` : `PID ${e.pid || '外部接管'} · 就绪 ${e.adopted ? '· 接管已有进程' : ''}`.trim();
    } else if (e.status === 'starting') {
      const waited = e.startedAt ? Math.max(0, Math.round((Date.now() - e.startedAt) / 1000)) : 0;
      $('stateDetail').textContent = `正在载入模型权重 · 已等待 ${waited} 秒`;
    } else if (e.status === 'stopping') {
      $('stateDetail').textContent = '正在释放显存并安全退出';
    } else if (e.status === 'error') {
      $('stateDetail').textContent = '请查看错误信息或引擎日志';
    } else {
      $('stateDetail').textContent = s.system?.gpu ? '显存已释放，等待下次启动' : '点击下方按钮启动本地推理';
    }
    const toggle = $('btnToggle');
    toggle.className = `btn ${ui.btnClass}`;
    toggle.disabled = ui.disabled || state.actionPending || state.modelSwitching || !state.online;
    $('toggleLabel').textContent = state.actionPending && ['stopped', 'error'].includes(e.status) ? '正在启动…' : sleeping ? '停止引擎' : ui.button;
    const restart = $('btnRestart');
    restart.disabled = state.actionPending || state.modelSwitching || ['starting', 'stopping', 'stopped'].includes(e.status);
    $('btnSelfTest').disabled = state.actionPending || state.modelSwitching || e.status !== 'running';
    $('btnUnloadNow').disabled = state.actionPending || !state.online || !['running', 'starting'].includes(e.status);
    const errorBox = $('heroError');
    if (e.status === 'error' && e.lastError) {
      errorBox.textContent = e.lastError;
      errorBox.classList.remove('hidden');
    } else {
      errorBox.classList.add('hidden');
      errorBox.textContent = '';
    }

    $('heroAlias').textContent = s.config.modelAlias;
    $('heroDevice').textContent = s.gpu?.name ? s.gpu.name.replace(/^NVIDIA GeForce\s+/i, '') : (s.gpu === null ? '未检测到 nvidia-smi' : '检测中…');
    $('heroDevice').title = s.gpu?.name || '';
    $('heroUptime').textContent = sleeping ? '已卸载' : e.status === 'running' ? fmtDuration(e.uptimeMs) : '—';
    $('apiBase').textContent = s.endpoints.apiBase;
    $('noteBase').textContent = s.endpoints.apiBase;
    $('modelId').textContent = s.config.modelAlias;
    $('reqCount').textContent = fmtInt(s.stats.apiRequests);
    renderDiskModeState($('setDiskMode').checked, Boolean(s.config.engine.diskMode) && $('setDiskMode').checked && sleeping);
    if (!state.settingsLoaded || !state.settingsDirty && !$('settingsForm').contains(document.activeElement)) populateSettings(s);
    if (state.waitingForReady && e.status === 'running') {
      state.waitingForReady = false;
      toast(`${s.config.label || 'Loyal'} 模型已就绪，可以开始推理。`);
    } else if (state.waitingForReady && ['error', 'stopped'].includes(e.status)) {
      state.waitingForReady = false;
    }
    // One status poll feeds both the console chrome and the integrated pulse
    // telemetry. The pulse module never polls /api/status a second time.
    window.dispatchEvent(new CustomEvent('loyal:status', { detail: s }));
  }

  function renderGpu(s) {
    const gpu = s.gpu;
    if (!gpu) {
      $('gpuMemUsed').textContent = '—'; $('gpuMemTotal').textContent = '/ — MiB'; $('gpuMemPct').textContent = '—'; $('gpuName').textContent = '未检测到 nvidia-smi，模型监控不可用';
      $('gpuUtil').textContent = '—'; $('gpuTemp').textContent = '—'; $('gpuPower').textContent = '无法读取 GPU 实时指标';
      return;
    }
    const total = gpu.memoryTotalMiB || 0;
    const used = gpu.memoryUsedMiB || 0;
    const percentage = total ? clamp((used / total) * 100, 0, 100) : 0;
    $('gpuMemUsed').textContent = fmtInt(Math.round(used));
    $('gpuMemTotal').textContent = `/ ${fmtInt(Math.round(total))} MiB`;
    $('gpuMemPct').textContent = `${percentage.toFixed(0)}%`;
    $('gpuMemBar').style.width = `${percentage}%`;
    $('gpuName').textContent = gpu.name || 'NVIDIA GPU';
    $('gpuName').title = gpu.name || '';
    $('gpuUtil').textContent = gpu.utilization === null ? '—' : String(Math.round(gpu.utilization));
    $('gpuTemp').textContent = gpu.temperature === null ? '温度 —' : `${Math.round(gpu.temperature)}°C`;
    $('gpuPower').textContent = gpu.powerDraw !== null && gpu.powerLimit !== null ? `功耗 ${gpu.powerDraw.toFixed(1)} W / ${gpu.powerLimit.toFixed(0)} W` : gpu.powerDraw !== null ? `实时功耗 ${gpu.powerDraw.toFixed(1)} W` : '功耗数据不可用';
    const bars = $('utilBars').children;
    const util = (gpu.utilization || 0) / 100;
    for (let i = 0; i < bars.length; i++) {
      const wave = 0.45 + 0.35 * Math.sin((i + 1) * 0.85 + Date.now() / 4000);
      bars[i].style.transform = `scaleY(${clamp(0.35 + util * 0.5 + wave * 0.25, 0.25, 1).toFixed(2)})`;
    }
  }

  function renderSystem(s) {
    const sys = s.system || {};
    const total = sys.memoryTotal || 0;
    const used = Math.max(0, total - (sys.memoryFree || 0));
    const pct = total ? clamp((used / total) * 100, 0, 100) : 0;
    $('sysMemUsed').textContent = `${(used / 1024 ** 3).toFixed(1)} GB`;
    $('sysMemTotal').textContent = `/ ${(total / 1024 ** 3).toFixed(1)} GB`;
    $('memPct').textContent = `${pct.toFixed(0)}%`;
    $('sysMemBar').style.width = `${pct}%`;
    const cpu = sys.cpuUsage === null || sys.cpuUsage === undefined ? '' : ` · CPU ${sys.cpuUsage}%`;
    $('cpuInfo').textContent = `${(sys.cpuModel || 'CPU').replace(/\s+CPU\s+/i, ' ')}${cpu}`;
    $('cpuInfo').title = sys.cpuModel || '';
    $('profileGpu').textContent = s.gpu?.name ? `${s.gpu.name.replace(/^NVIDIA GeForce\s+/i, '').replace(/\s+GPU$/i, '')} · ${s.gpu.memoryTotalMiB ? Math.round(s.gpu.memoryTotalMiB / 1024) : '—'} GB` : 'GPU 待检测';
  }

  let statusInFlight = false;
  async function refreshStatus() {
    if (statusInFlight || state.shutdownRequested) return;
    statusInFlight = true;
    try {
      const s = await admin('/api/status', { signal: AbortSignal.timeout(5000) });
      applyStatus(s);
    } catch (err) {
      setConnection(false);
      if (!state.shutdownRequested) {
        $('stateTitle').textContent = '控制台连接中断';
        $('stateDetail').textContent = '请确认控制台或桌面快捷方式正在运行';
        $('btnToggle').disabled = true;
        $('btnRestart').disabled = true;
        $('btnSelfTest').disabled = true;
        $('btnUnloadNow').disabled = true;
        $('btnKeepAwake').classList.remove('on');
        $('btnKeepAwake').setAttribute('aria-pressed', 'false');
        $('btnKeepAwake').disabled = true;
      }
    } finally { statusInFlight = false; }
  }

  async function engineAction(action) {
    if (state.actionPending) return;
    state.actionPending = true;
    if (state.status) applyStatus(state.status);
    try {
      if (action === 'start') state.waitingForReady = true;
      if (action === 'stop') state.waitingForReady = false;
      await admin(`/api/engine/${action}`, { method: 'POST', body: {}, signal: AbortSignal.timeout(35000) });
      if (action === 'stop') toast('模型已停止，显存已释放。', 'info');
      else if (action === 'start') toast(`正在加载 ${state.status?.config?.label || 'Loyal'} 模型，首次加载可能需要几十秒。`, 'info');
      else toast('模型正在重启…', 'info');
    } catch (err) {
      state.waitingForReady = false;
      toast(err.message, 'error', 5500);
    } finally {
      state.actionPending = false;
      await refreshStatus();
    }
  }

  $('btnToggle').addEventListener('click', () => {
    const status = state.status?.engine.status;
    if (status === 'running') {
      if (!window.confirm(`停止 ${state.status?.config?.label || 'Loyal'} 模型？正在处理的 API 请求会中断，面板仍会保持在线。`)) return;
      engineAction('stop');
    } else if (status === 'stopped' || status === 'error') {
      engineAction('start');
    }
  });
  $('btnRestart').addEventListener('click', () => {
    const status = state.status?.engine.status;
    if (status === 'running' && !window.confirm(`重启 ${state.status?.config?.label || 'Loyal'} 模型？推理服务会暂时中断。`)) return;
    engineAction(status === 'stopped' || status === 'error' ? 'start' : 'restart');
  });
  $('btnKeepAwake').addEventListener('click', async () => {
    if (state.powerPending || !state.online) return;
    const next = state.status?.power?.active !== true;
    state.powerPending = true;
    renderPower(state.status);
    try {
      const data = await admin('/api/power/keep-awake', { method: 'POST', body: { enabled: next }, signal: AbortSignal.timeout(15000) });
      if (state.status) state.status.power = data.power;
      toast(next ? '已开启保持唤醒：只要 Loyal 控制台在线，系统不会自动休眠或熄屏。' : '已关闭保持唤醒：已恢复 Windows 原来的休眠与熄屏策略。', next ? 'success' : 'info', 5000);
    } catch (err) {
      toast(`切换保持唤醒失败：${err.message}`, 'error', 5500);
    } finally {
      state.powerPending = false;
      renderPower(state.status);
    }
  });
  $('btnShutdown').addEventListener('click', async () => {
    if (!state.online) { toast('控制台当前未连接。', 'error'); return; }
    if (!window.confirm('关闭控制台将同时停止本地模型服务，正在进行的 API 请求会中断。确定要关闭吗？')) return;
    try {
      await admin('/api/shutdown', { method: 'POST', body: {}, signal: AbortSignal.timeout(4000) });
    } catch { /* connection closes during successful shutdown */ }
    state.shutdownRequested = true;
    setConnection(false);
    $('stateTitle').textContent = '已关闭';
    $('stateDetail').textContent = '可以安全关闭此页面；再次点击桌面图标即可重启';
    $('btnToggle').disabled = true; $('btnRestart').disabled = true; $('btnSelfTest').disabled = true; $('btnShutdown').disabled = true;
    toast('Loyal 控制台与模型已关闭。', 'info', 6000);
  });

  // -------------------------------------------------------------------------
  // API key management
  // -------------------------------------------------------------------------
  function renderQuickKey() {
    const k = activeKey();
    const quick = $('quickKey');
    if (!k) { quick.textContent = '无可用密钥'; quick.title = ''; return; }
    const secret = state.secrets.get(k.id) || '';
    quick.textContent = state.showQuickKey ? secret : k.masked;
    quick.title = state.showQuickKey ? secret : '点击眼睛图标显示完整密钥';
    $('btnToggleKey').title = state.showQuickKey ? '隐藏密钥' : '显示完整密钥';
  }

  function renderKeys() {
    const list = $('keyList');
    if (!state.keys.length) {
      list.innerHTML = '<div class="empty-state">暂无密钥。请在上方输入名称生成第一个密钥。</div>';
      renderQuickKey();
      return;
    }
    const active = activeKey();
    if (active) state.activeKeyId = active.id;
    list.innerHTML = state.keys.map((k) => {
      const isActive = k.id === state.activeKeyId;
      const revealed = state.revealedKeys.has(k.id);
      const secret = state.secrets.get(k.id);
      const shown = revealed && secret ? secret : k.masked;
      return `<div class="key-item ${isActive ? 'active' : ''}" data-key-id="${esc(k.id)}">
        <div class="key-main">
          <div class="key-title"><span>${esc(k.name)}</span>${isActive ? '<span class="badge">当前用于接入配置</span>' : ''}</div>
          <div class="key-secret"><code>${esc(shown)}</code></div>
          <div class="key-meta">创建 ${esc(fmtTime(k.createdAt))} · 最近使用 ${esc(fmtTime(k.lastUsedAt))} · ${fmtInt(k.requests || 0)} 次请求</div>
        </div>
        <div class="key-actions">
          <button type="button" data-key-action="use" data-id="${esc(k.id)}" title="设为接入配置使用的密钥" aria-label="设为当前密钥">${isActive ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m5 12 4 4 10-10"/></svg>' : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8"/></svg>'}</button>
          <button type="button" data-key-action="reveal" data-id="${esc(k.id)}" title="${revealed ? '隐藏密钥' : '显示密钥'}" aria-label="${revealed ? '隐藏密钥' : '显示密钥'}">${ICONS.eye}</button>
          <button type="button" data-key-action="copy" data-id="${esc(k.id)}" title="复制密钥" aria-label="复制密钥">${ICONS.copy}</button>
          <button type="button" data-key-action="rotate" data-id="${esc(k.id)}" title="轮换密钥（旧密钥立即失效）" aria-label="轮换密钥">${ICONS.rotate}</button>
          <button type="button" class="danger" data-key-action="delete" data-id="${esc(k.id)}" title="${state.keys.length === 1 ? '至少保留一个密钥' : '撤销密钥'}" aria-label="撤销密钥" ${state.keys.length === 1 ? 'disabled' : ''}>${ICONS.trash}</button>
        </div>
      </div>`;
    }).join('');
    renderQuickKey();
  }

  async function loadKeys(preferId) {
    try {
      const data = await admin('/api/keys');
      state.keys = data.keys || [];
      const fetched = await Promise.all(state.keys.map(async (k) => {
        try { const s = await admin(`/api/keys/${k.id}/reveal`, { method: 'POST', body: {} }); return [k.id, s.secret]; }
        catch { return [k.id, null]; }
      }));
      for (const [id, secret] of fetched) if (secret) state.secrets.set(id, secret);
      if (preferId && state.keys.some((k) => k.id === preferId)) state.activeKeyId = preferId;
      else if (!state.keys.some((k) => k.id === state.activeKeyId)) state.activeKeyId = state.keys[0]?.id || null;
      renderKeys();
    } catch (err) {
      $('keyList').innerHTML = `<div class="empty-state">${esc(err.message)}</div>`;
    }
  }

  $('keyForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('newKeyName');
    const name = input.value.trim();
    if (!name) { toast('请先为密钥填写一个名称。', 'error'); input.focus(); return; }
    try {
      const data = await admin('/api/keys', { method: 'POST', body: { name } });
      state.keys.push(data.key);
      state.secrets.set(data.key.id, data.secret);
      state.activeKeyId = data.key.id;
      state.revealedKeys.add(data.key.id);
      state.showQuickKey = false;
      input.value = '';
      renderKeys();
      toast(`已为“${name}”生成独立密钥，并设为当前接入密钥。`);
    } catch (err) { toast(err.message, 'error'); }
  });

  $('keyList').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-key-action]');
    if (!button) return;
    event.stopPropagation();
    const id = button.dataset.id;
    const action = button.dataset.keyAction;
    const key = state.keys.find((k) => k.id === id);
    if (!key) return;
    if (action === 'use') {
      state.activeKeyId = id; state.showQuickKey = false; renderKeys(); toast(`接入配置已切换到“${key.name}”。`, 'info');
    } else if (action === 'reveal') {
      if (state.revealedKeys.has(id)) { state.revealedKeys.delete(id); if (state.activeKeyId === id) state.showQuickKey = false; } else { state.revealedKeys.add(id); if (state.activeKeyId === id) state.showQuickKey = true; }
      renderKeys();
    } else if (action === 'copy') {
      try { await copyText(state.secrets.get(id)); flashCopied(button); toast(`“${key.name}”的密钥已复制到剪贴板。`); } catch (err) { toast(err.message, 'error'); }
    } else if (action === 'rotate') {
      if (!window.confirm(`轮换“${key.name}”的密钥？旧密钥会立即失效，使用它的 Harness 需要更新配置。`)) return;
      try {
        const data = await admin(`/api/keys/${id}/rotate`, { method: 'POST', body: {} });
        const idx = state.keys.findIndex((k) => k.id === id);
        if (idx >= 0) state.keys[idx] = data.key;
        state.secrets.set(id, data.secret);
        state.activeKeyId = id; state.revealedKeys.add(id); state.showQuickKey = true;
        renderKeys();
        toast(`“${key.name}”的密钥已轮换，旧密钥已作废。`, 'info', 4800);
      } catch (err) { toast(err.message, 'error'); }
    } else if (action === 'delete') {
      if (state.keys.length <= 1) { toast('至少保留一个可用密钥。', 'error'); return; }
      if (!window.confirm(`撤销“${key.name}”的密钥？使用它的 Harness 将立即无法访问本地 API。`)) return;
      try {
        await admin(`/api/keys/${id}`, { method: 'DELETE' });
        state.keys = state.keys.filter((k) => k.id !== id);
        state.secrets.delete(id); state.revealedKeys.delete(id);
        if (state.activeKeyId === id) { state.activeKeyId = state.keys[0]?.id || null; state.showQuickKey = false; }
        renderKeys(); toast(`“${key.name}”的密钥已撤销。`, 'info');
      } catch (err) { toast(err.message, 'error'); }
    }
  });

  $('btnToggleKey').addEventListener('click', () => {
    if (!activeKey()) return;
    state.showQuickKey = !state.showQuickKey;
    if (state.showQuickKey) state.revealedKeys.add(state.activeKeyId); else state.revealedKeys.delete(state.activeKeyId);
    renderQuickKey(); renderKeys();
  });
  $('btnCopyKey').addEventListener('click', async (event) => {
    const secret = activeSecret();
    if (!secret) { toast('当前没有可复制的密钥。', 'error'); return; }
    try { await copyText(secret); flashCopied(event.currentTarget); toast(`“${activeKey().name}”的 API Key 已复制。`); } catch (err) { toast(err.message, 'error'); }
  });

  document.querySelectorAll('[data-copy-target]').forEach((button) => {
    button.addEventListener('click', async () => {
      const target = $(button.dataset.copyTarget);
      try { await copyText(target.textContent.trim()); flashCopied(button); toast(`${target.textContent.trim()} 已复制。`, 'info'); } catch (err) { toast(err.message, 'error'); }
    });
  });

  // -------------------------------------------------------------------------
  // Integration snippets
  // -------------------------------------------------------------------------
  function snippets() {
    const base = state.status?.endpoints.apiBase || 'http://127.0.0.1:8788/v1';
    const root = base.replace(/\/v1$/, '');
    const model = state.status?.config.modelAlias || 'loyal';
    const keyHint = '<从面板复制的 loy_live_… API Key>';
    return {
      openai: {
        title: 'OpenAI Chat Completions 兼容配置', lang: 'CONFIG', text:
`# 适用于 Cline / Roo Code / Continue / OpenCode / Aider 等兼容工具
# 在工具的「OpenAI Compatible」提供商中添加：

Provider    = openai-compatible（或选择 OpenAI 兼容）
Base URL    = ${base}
Model ID    = ${model}
API Key     = ${keyHint}
API 格式    = Chat Completions（不要选 Responses API）
Streaming   = 启用
Context     = ${state.status?.config.engine.ctxSize || 65536} tokens
Tool Calling= 启用（模型支持 tools / tool_calls）`,
      },
      anthropic: {
        title: 'Anthropic Messages 兼容环境（PowerShell）', lang: 'POWERSHELL', text:
`# 网关会把 Anthropic /v1/messages 翻译为 Loyal 的 Chat Completions
# 支持文本、流式 SSE、tool_use / tool_result

$env:ANTHROPIC_BASE_URL   = "${root}"
$env:ANTHROPIC_AUTH_TOKEN = "${keyHint}"
$env:ANTHROPIC_MODEL      = "${model}"

# 在同一个 PowerShell 窗口启动支持自定义 Anthropic 地址的 Harness
# 注意：本机 API 是 HTTP；请仅连接 127.0.0.1，不要暴露到公网。`,
      },
      curl: {
        title: 'PowerShell 快速验证（无需安装 SDK）', lang: 'POWERSHELL', text:
`$loyalKey = "${keyHint}"
$body = @{
    model    = "${model}"
    messages = @(@{ role = "user"; content = "用一句话介绍你自己。" })
    stream   = $false
} | ConvertTo-Json -Depth 8

Invoke-RestMethod -Method Post -Uri "${base}/chat/completions" \`
  -Headers @{ Authorization = "Bearer $loyalKey" } \`
  -ContentType "application/json; charset=utf-8" \`
  -Body ([Text.Encoding]::UTF8.GetBytes($body)) | ConvertTo-Json -Depth 10`,
      },
      python: {
        title: '官方 OpenAI Python SDK', lang: 'PYTHON', text:
`# 安装：pip install openai
import os
from openai import OpenAI

client = OpenAI(
    base_url="${base}",
    api_key=os.environ["LOYAL_API_KEY"],  # ${keyHint}
)

resp = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "用一句话介绍你自己。"}],
    extra_body={"chat_template_kwargs": {"enable_thinking": False}},
)
print(resp.choices[0].message.content)`,
      },
    };
  }

  function renderSnippet() {
    const all = snippets();
    const s = all[state.snippet] || all.openai;
    $('snippetCode').textContent = s.text;
    $('snippetTitle').textContent = s.title;
    $('snippetLang').textContent = s.lang;
    document.querySelectorAll('[data-snippet]').forEach((tab) => {
      const active = tab.dataset.snippet === state.snippet;
      tab.classList.toggle('active', active); tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }
  document.querySelectorAll('[data-snippet]').forEach((tab) => tab.addEventListener('click', () => { state.snippet = tab.dataset.snippet; renderSnippet(); }));
  $('btnCopySnippet').addEventListener('click', async () => {
    try { await copyText($('snippetCode').textContent); toast('当前接入配置已复制；请将密钥占位符替换为真实 API Key。'); } catch (err) { toast(err.message, 'error'); }
  });

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------
  function setSelect(el, value) {
    const str = String(value);
    if (![...el.options].some((o) => o.value === str)) el.add(new Option(`${str} · 自定义（来自配置文件）`, str));
    el.value = str;
  }
  const OFFICIAL_SAMPLING = Object.freeze({ temperature: 1, topP: 0.95, topK: 20, minP: 0, presencePenalty: 1.5 });
  const SAMPLING_RULES = [
    { id: 'setTemperature', key: 'temperature', name: '温度', min: 0, max: 2 },
    { id: 'setTopP', key: 'topP', name: 'Top-P', min: 0.01, max: 1 },
    { id: 'setTopK', key: 'topK', name: 'Top-K', min: 0, max: 1000, integer: true },
    { id: 'setMinP', key: 'minP', name: 'Min-P', min: 0, max: 1 },
    { id: 'setPresencePenalty', key: 'presencePenalty', name: '存在惩罚', min: -2, max: 2 },
  ];
  function fillSampling(values) {
    for (const rule of SAMPLING_RULES) $(rule.id).value = values[rule.key];
  }
  function readSamplingInputs() {
    const values = {};
    for (const rule of SAMPLING_RULES) {
      const input = $(rule.id);
      const raw = input.value.trim();
      const value = Number(raw);
      if (raw === '' || !Number.isFinite(value) || value < rule.min || value > rule.max || (rule.integer && !Number.isInteger(value))) {
        const kind = rule.integer ? '整数' : '数字';
        throw Object.assign(new Error(`${rule.name}需为 ${rule.min}–${rule.max} 的${kind}。`), { field: input });
      }
      values[rule.key] = value;
    }
    return values;
  }
  function recommended() {
    return state.status?.config?.recommended || {};
  }
  function populateSettings(s) {
    const e = s.config.engine;
    const fermion = s.config.kind === 'fermion';
    if (fermion) {
      setSelect($('setCtx'), e.ctxSize); setSelect($('setCache'), e.kvMode || 'auto'); setSelect($('setEffort'), e.reasoningEffort || 'medium'); $('setSpeculative').checked = e.speculative === true;
      $('setAutoStart').checked = Boolean(s.config.autoStartEngine);
      state.settingsDirty = false; state.settingsLoaded = true; $('settingsHint').textContent = ''; return;
    }
    setSelect($('setCtx'), e.ctxSize); setSelect($('setGpuLayers'), e.gpuLayers); setSelect($('setFlash'), e.flashAttn);
    setSelect($('setParallel'), e.parallel); setSelect($('setCache'), e.cacheTypeK === e.cacheTypeV ? e.cacheTypeK : 'f16');
    $('setThreads').value = e.threads; $('setThreads').max = Math.max(1, s.system?.cpuCount || 64);
    $('setDiskMode').checked = Boolean(e.diskMode); setSelect($('setSleepIdle'), e.sleepIdleSeconds); renderDiskModeState(Boolean(e.diskMode), Boolean(s.engine.sleeping));
    fillSampling(e);
    $('setAutoStart').checked = Boolean(s.config.autoStartEngine);
    state.settingsDirty = false; state.settingsLoaded = true; $('settingsHint').textContent = '';
  }
  $('settingsForm').addEventListener('input', () => { state.settingsDirty = true; $('settingsHint').textContent = '有尚未保存的更改'; });
  $('setDiskMode').addEventListener('change', () => renderDiskModeState($('setDiskMode').checked, false));
  $('btnUnloadNow').addEventListener('click', () => {
    const status = state.status?.engine.status;
    if (!['running', 'starting'].includes(status)) { toast('当前没有已载入的模型引擎。', 'info'); return; }
    if (!window.confirm('立即卸载本地模型并停止引擎？权重占用会被释放，正在处理的请求会中断；下一条 API 请求需要先重新启动引擎。')) return;
    engineAction('stop');
  });
  $('btnResetSettings').addEventListener('click', () => {
    const r = recommended();
    if (state.status?.config?.kind === 'fermion') {
      setSelect($('setCtx'), r.ctxSize); setSelect($('setCache'), r.kvMode); setSelect($('setEffort'), r.reasoningEffort); $('setSpeculative').checked = r.speculative === true; $('setAutoStart').checked = r.autoStartEngine;
      state.settingsDirty = true; $('settingsHint').textContent = r.speculative ? '已填入 Neutrino-2 性能推荐值（草稿头 + 高上下文请求；由运行时按显存自动平衡），点击“保存设置”生效' : '已填入 Neutrino-2 推荐值，点击“保存设置”生效'; return;
    }
    setSelect($('setCtx'), r.ctxSize); setSelect($('setGpuLayers'), r.gpuLayers); setSelect($('setFlash'), r.flashAttn); setSelect($('setParallel'), r.parallel); setSelect($('setCache'), r.cacheTypeK); $('setThreads').value = r.threads; $('setAutoStart').checked = r.autoStartEngine;
    $('setDiskMode').checked = r.diskMode; setSelect($('setSleepIdle'), r.sleepIdleSeconds); renderDiskModeState(r.diskMode, false);
    fillSampling(r);
    state.settingsDirty = true; $('settingsHint').textContent = '已填入 Loyal 推荐值，点击“保存设置”生效';
  });
  $('btnSamplingDefaults').addEventListener('click', () => {
    fillSampling(OFFICIAL_SAMPLING);
    state.settingsDirty = true; $('settingsHint').textContent = '已填入 Loyal 官方推荐采样值，点击“保存设置”生效';
  });
  $('settingsForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const cpuMax = Math.max(1, state.status?.system?.cpuCount || 64);
    if (state.status?.config?.kind === 'fermion') {
      const patch = { autoStartEngine: $('setAutoStart').checked, engine: { ctxSize: Number($('setCtx').value), kvMode: $('setCache').value, reasoningEffort: $('setEffort').value, speculative: $('setSpeculative').checked } };
      const btn = $('btnSaveSettings'); btn.disabled = true;
      try {
        const data = await admin('/api/config', { method: 'PUT', body: patch });
        state.settingsDirty = false; $('settingsHint').textContent = data.requiresRestart ? '已保存 · 重启 Neutrino-2 后生效' : '已保存并生效';
        toast(data.requiresRestart ? 'Neutrino-2 设置已保存。模型正在运行，请点击“重启”应用新参数。' : '设置已保存。', 'success', 4500); await refreshStatus();
      } catch (err) { toast(err.message, 'error', 5000); } finally { btn.disabled = false; }
      return;
    }
    const threads = Number($('setThreads').value);
    if (!Number.isInteger(threads) || threads < 1 || threads > cpuMax) { toast(`CPU 线程数需为 1–${cpuMax} 的整数。`, 'error'); $('setThreads').focus(); return; }
    let sampling;
    try { sampling = readSamplingInputs(); } catch (err) { toast(err.message, 'error', 4500); err.field.focus(); return; }
    const cache = $('setCache').value;
    const patch = { autoStartEngine: $('setAutoStart').checked, engine: { ctxSize: Number($('setCtx').value), gpuLayers: Number($('setGpuLayers').value), flashAttn: $('setFlash').value, threads, threadsBatch: threads, parallel: Number($('setParallel').value), cacheTypeK: cache, cacheTypeV: cache, ...sampling, diskMode: $('setDiskMode').checked, sleepIdleSeconds: Number($('setSleepIdle').value) } };
    const btn = $('btnSaveSettings'); btn.disabled = true;
    try {
      const data = await admin('/api/config', { method: 'PUT', body: patch });
      state.settingsDirty = false;
      $('settingsHint').textContent = data.requiresRestart ? '已保存 · 重启模型后生效' : '已保存并生效';
      toast(data.requiresRestart ? '设置已保存。模型正在运行，请点击“重启”应用新参数。' : '设置已保存。', 'success', 4500);
      await refreshStatus();
    } catch (err) { toast(err.message, 'error', 5000); }
    finally { btn.disabled = false; }
  });

  // -------------------------------------------------------------------------
  // Self test dialog
  // -------------------------------------------------------------------------
  async function runSelfTest() {
    const dialog = $('testDialog');
    if (!dialog.open) dialog.showModal();
    $('btnTestAgain').disabled = true;
    $('testBody').innerHTML = `<div class="test-loading"><span class="spinner"></span><span>正在通过本地 API 网关请求 ${esc(state.status?.config?.label || '当前模型')} 生成回复，以便快速验证完整链路…</span></div>`;
    $('testSummary').textContent = '正在检查本地推理链路…';
    try {
      const result = await admin('/api/selftest', { method: 'POST', body: {}, signal: AbortSignal.timeout(135000) });
      $('testBody').innerHTML = result.steps.map((step) => `<div class="test-step ${step.ok ? 'ok' : 'fail'}"><span class="test-icon">${step.ok ? '✓' : '!'}</span><div><strong>${esc(step.name)}</strong><p>${esc(step.detail || '')}</p>${step.ms !== undefined ? `<small>${fmtInt(step.ms)} ms</small>` : ''}</div></div>`).join('');
      $('testSummary').textContent = result.ok ? `✓ 全部通过 · 总耗时 ${fmtInt(result.totalMs)} ms` : `自检未通过 · 已用时 ${fmtInt(result.totalMs)} ms`;
      if (result.ok) toast('连通性自检全部通过，本地 API 可正常推理。'); else toast('自检未通过，请查看各步骤详情。', 'error');
    } catch (err) {
      $('testBody').innerHTML = `<div class="test-step fail"><span class="test-icon">!</span><div><strong>自检请求失败</strong><p>${esc(err.message)}</p></div></div>`;
      $('testSummary').textContent = '自检中断，请确认控制台在线。';
    } finally { $('btnTestAgain').disabled = false; }
  }
  $('btnSelfTest').addEventListener('click', runSelfTest);
  $('btnTestAgain').addEventListener('click', runSelfTest);
  $('btnCloseTest').addEventListener('click', () => $('testDialog').close());
  $('testDialog').addEventListener('click', (event) => { if (event.target === $('testDialog')) $('testDialog').close(); });

  // -------------------------------------------------------------------------
  // Navigation: one sliding pill + scroll-position based active section.
  // IntersectionObserver reports only changed entries and can flip between two
  // partially visible sections while scrolling. A single probe line below the
  // sticky header moves monotonically through the ordered sections instead.
  // -------------------------------------------------------------------------
  const nav = document.querySelector('.nav');
  const navIndicator = document.querySelector('.nav-indicator');
  const navLinks = [...document.querySelectorAll('.nav a')];
  const sections = navLinks.map((a) => document.querySelector(a.getAttribute('href'))).filter(Boolean);
  const topbar = document.querySelector('.topbar');
  let activeNavId = null;
  let navFrame = 0;
  let preferredTieId = null;
  let navClickLock = null;
  let navClickLockTimer = 0;
  let navClickSeq = 0;

  function positionNavIndicator() {
    if (!nav || !navIndicator) return;
    const activeLink = navLinks.find((a) => a.classList.contains('active')) || navLinks[0];
    if (!activeLink) return;
    const navRect = nav.getBoundingClientRect();
    const linkRect = activeLink.getBoundingClientRect();
    const x = linkRect.left - navRect.left - nav.clientLeft;
    navIndicator.style.width = `${linkRect.width}px`;
    navIndicator.style.transform = `translate3d(${x}px, 0, 0)`;
  }

  function setActiveNav(id) {
    if (!id || id === activeNavId) return;
    activeNavId = id;
    for (const link of navLinks) {
      const active = link.getAttribute('href') === `#${id}`;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'location'); else link.removeAttribute('aria-current');
    }
    positionNavIndicator();
  }

  function updateNavFromScroll() {
    navFrame = 0;
    if (!sections.length) return;
    // A nav click sets the destination immediately. Keep the pill on that
    // destination while CSS smooth scroll passes intermediate sections; the
    // click handler releases this lock on scrollend (or its fallback timer).
    if (navClickLock) return;
    const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    let current = sections[0].id;
    let currentTop = -Infinity;
    if (scrollY > 0) {
      const navRect = nav ? nav.getBoundingClientRect() : { bottom: 0 };
      const headerRect = topbar ? topbar.getBoundingClientRect() : { bottom: 0 };
      // Below the header and in the upper fifth of the viewport. This also
      // covers the resting position of an anchor click (sticky-header offset
      // plus the card's scroll-margin), so a clicked tab stays selected.
      const probe = Math.max(headerRect.bottom, navRect.bottom) + Math.max(140, window.innerHeight * 0.18);
      for (const section of sections) {
        const top = section.getBoundingClientRect().top;
        if (top > probe) break;
        if (top > currentTop + 0.5) {
          current = section.id;
          currentTop = top;
        } else if (Math.abs(top - currentTop) <= 0.5 && section.id === preferredTieId) {
          // 密钥 and 设置 share one row on desktop. Remember which half of
          // that row was explicitly chosen instead of letting DOM order win.
          current = section.id;
        }
      }
      const root = document.documentElement;
      // The short last section (logs) never reaches the probe on desktop.
      // Enter logs over the final 100 px of scroll, with the same range when
      // reversing, so trackpad jitter at the page bottom cannot flip the pill.
      if (window.innerHeight + scrollY >= root.scrollHeight - 100) current = sections[sections.length - 1].id;
    }
    setActiveNav(current);
  }

  function scheduleNavUpdate() {
    if (navFrame) return;
    navFrame = requestAnimationFrame(updateNavFromScroll);
  }

  if (nav && navIndicator && navLinks.length) {
    setActiveNav(sections[0]?.id || navLinks[0].getAttribute('href').slice(1));
    requestAnimationFrame(() => {
      positionNavIndicator();
      nav.classList.add('indicator-ready');
      updateNavFromScroll();
    });
    window.addEventListener('scroll', scheduleNavUpdate, { passive: true });
    window.addEventListener('resize', () => { positionNavIndicator(); scheduleNavUpdate(); }, { passive: true });
    for (const link of navLinks) {
      link.addEventListener('click', () => {
        const id = link.getAttribute('href').slice(1);
        const seq = ++navClickSeq;
        preferredTieId = id;
        navClickLock = id;
        clearTimeout(navClickLockTimer);
        setActiveNav(id);
        const release = () => {
          if (seq !== navClickSeq || navClickLock !== id) return;
          navClickLock = null;
          clearTimeout(navClickLockTimer);
          scheduleNavUpdate();
        };
        window.addEventListener('scrollend', release, { once: true });
        // Fallback for browsers without scrollend, or a click while already at
        // the anchor (which may not emit scrollend).
        navClickLockTimer = setTimeout(release, 2400);
      });
    }
    if ('ResizeObserver' in window) new ResizeObserver(() => positionNavIndicator()).observe(nav);
    // Web fonts may change label widths after first paint; system fonts are
    // already handled by ResizeObserver, this is a harmless final alignment.
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(positionNavIndicator).catch(() => {});
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------
  async function boot() {
    renderSnippet();
    await refreshStatus();
    await loadKeys();
    if (state.status) renderSnippet();
    setInterval(refreshStatus, 1600);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.shutdownRequested) refreshStatus(); });
  }
  boot();
})();
