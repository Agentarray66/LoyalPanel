/* Integrated Loyal Pulse — decoded telemetry + complete SSE console stream.
 * Status comes from app.js via `loyal:status` (one poll); this module only
 * consumes the raw log stream and never modifies engine/config/log files. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const fmtInt = (n) => Number(n || 0).toLocaleString('en-US');
  const TAU = Math.PI * 2;
  const CATS = {
    all: { label: '全部' }, prefill: { label: '预填充', badge: 'PRE' }, decode: { label: '生成', badge: 'GEN' },
    timing: { label: '计时', badge: 'TIME' }, lifecycle: { label: '生命周期', badge: 'LIFE' }, api: { label: '接口', badge: 'API' },
    warn: { label: '警告', badge: 'WARN' }, error: { label: '错误', badge: 'ERR' }, info: { label: '普通', badge: 'INFO' },
  };
  const FILTER_ORDER = ['all', 'prefill', 'decode', 'timing', 'lifecycle', 'api', 'warn', 'error', 'info'];
  const zeros = () => Object.fromEntries(FILTER_ORDER.map((k) => [k, 0]));
  const freshMetrics = () => ({
    phase: 'connecting', task: null, promptTokens: 0, promptProgress: null, promptRate: 0, promptElapsed: 0,
    genTokens: 0, genRate: 0, gen3: 0, ctxUsed: 0, history: [], timings: {}, promptStart: null,
    lastTg: 0, lastDecodeTg: null, lastDecodeTg3: null, lastDecodeTokens: null, lastTask: null, cancelled: false,
  });
  const state = {
    source: 'engine', es: null, lines: [], counts: zeros(), view: [], status: null,
    metrics: freshMetrics(), selected: null, paused: false, follow: true, unseen: 0,
    wrap: true, search: '', category: 'all', chars: 0, arrivalTimes: [], latencyMs: null,
    animations: {}, sparkSignature: '', radarSignature: '',
    modelId: null, kind: 'llama', lastLiveFinished: null,
  };

  function toast(message, kind = 'info') {
    const el = document.createElement('div'); el.className = `toast ${kind}`; el.textContent = message;
    const stack = $('toastStack'); if (!stack) return; stack.appendChild(el); setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, 3200);
  }
  function formatMs(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—';
    const v = Number(ms); if (v < 1000) return `${v.toFixed(0)} ms`;
    if (v < 60000) return `${(v / 1000).toFixed(2)} s`;
    return `${Math.floor(v / 60000)}m ${((v % 60000) / 1000).toFixed(1).padStart(4, '0')}s`;
  }
  function compactCount(n) {
    if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`; if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e4) return `${(n / 1e3).toFixed(1)}K`; return fmtInt(n);
  }

  // -------------------------------------------------------------------------
  // Raw line decoding. `raw` is never modified; metadata is supplementary.
  // -------------------------------------------------------------------------
  function parseEngine(raw) {
    const meta = {}; let cat = 'info';
    const clean = raw.replace(/\x1b\[[0-9;]*m/g, '');
    const prefix = clean.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)\s+([IWED])\s+(.*)$/s);
    const panel = clean.match(/^\[(\d{4}-\d\d-\d\dT[^\]]+)\]\s+(.*)$/s);
    let level = '';
    if (prefix) { meta['时刻'] = `${prefix[1]}.${prefix[2]}.${prefix[3]}.${prefix[4]}`; meta['级别'] = prefix[5]; level = prefix[5]; }
    else if (panel) { meta['时间'] = panel[1]; meta['来源'] = 'panel'; }
    const msg = prefix ? prefix[6] : panel ? panel[2] : clean;
    const m = state.metrics;
    const ensureTask = (task) => {
      if (m.task !== task) {
        m.task = task; m.promptTokens = 0; m.promptProgress = null; m.promptRate = 0; m.promptElapsed = 0;
        m.genTokens = 0; m.genRate = 0; m.gen3 = 0; m.history = []; m.promptStart = null; m.ctxUsed = 0; m.cancelled = false; m.timings = {};
      }
    };
    if (level === 'E') { cat = 'error'; m.phase = 'error'; }
    else if (level === 'W') cat = 'warn';
    let match;
    if ((match = clean.match(/\|\s*task\s+(\d+)\s*\|\s*prompt processing,\s*n_tokens\s*=\s*(\d+),\s*progress\s*=\s*([\d.]+),\s*t\s*=\s*([\d.]+)\s*s\s*\/\s*([\d.]+)\s*tokens per second/))) {
      const task = Number(match[1]); ensureTask(task); cat = 'prefill';
      m.phase = 'prompt'; m.promptTokens = Number(match[2]); m.promptProgress = Number(match[3]); m.promptElapsed = Number(match[4]); m.promptRate = Number(match[5]); m.ctxUsed = m.promptTokens;
      if (m.promptStart === null) m.promptStart = m.promptElapsed;
      meta['TASK'] = String(task); meta['阶段'] = 'prompt processing'; meta['N_TOKENS'] = fmtInt(m.promptTokens);
      meta['PROGRESS'] = `${(m.promptProgress * 100).toFixed(2)}%`; meta['ELAPSED'] = `${m.promptElapsed.toFixed(2)} s`; meta['SPEED'] = `${m.promptRate.toFixed(2)} tokens/s`;
    } else if ((match = clean.match(/\|\s*task\s+(\d+)\s*\|\s*n_gen\s*=\s*(\d+),\s*tg\s*=\s*([\d.]+)\s*t\/s,\s*tg_3s\s*=\s*([\d.]+)\s*t\/s/))) {
      const task = Number(match[1]); if (m.task !== task) ensureTask(task);
      cat = 'decode'; m.phase = 'generate'; m.genTokens = Number(match[2]); m.genRate = Number(match[3]); m.gen3 = Number(match[4]);
      m.ctxUsed = m.promptTokens + m.genTokens;
      m.history.push({ at: Date.now(), tg: m.genRate, tg3: m.gen3 }); if (m.history.length > 140) m.history.splice(0, m.history.length - 140);
      meta['TASK'] = String(task); meta['阶段'] = 'decode / n_gen'; meta['N_GEN'] = fmtInt(m.genTokens);
      meta['TG'] = `${m.genRate.toFixed(2)} tok/s`; meta['TG_3S'] = `${m.gen3.toFixed(2)} tok/s`;
      meta[m.promptTokens ? 'CONTEXT估算' : '已见上下文下界'] = m.promptTokens ? fmtInt(m.ctxUsed) : `${fmtInt(m.genTokens)} gen（短提示未逐块报告）`;
    } else if (clean.includes('prompt eval time') && (match = clean.match(/prompt eval time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+)\s*tokens\s*\([^)]*?([\d.]+)\s*tokens per second\)/))) {
      const task = Number((clean.match(/\|\s*task\s+(\d+)\s*\|/) || [0, m.task])[1]); ensureTask(task); cat = 'timing';
      m.timings.promptMs = Number(match[1]); m.timings.promptTokens = Number(match[2]); m.timings.promptTps = Number(match[3]);
      meta['TASK'] = String(task); meta['PROMPT_EVAL'] = formatMs(m.timings.promptMs); meta['TOKENS'] = fmtInt(m.timings.promptTokens); meta['SPEED'] = `${m.timings.promptTps} tokens/s`;
    } else if (!clean.includes('prompt eval time') && (match = clean.match(/\beval time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+)\s*tokens\s*\([^)]*?([\d.]+)\s*tokens per second\)/))) {
      const task = Number((clean.match(/\|\s*task\s+(\d+)\s*\|/) || [0, m.task])[1]); ensureTask(task); cat = 'timing';
      m.timings.evalMs = Number(match[1]); m.timings.evalTokens = Number(match[2]); m.timings.evalTps = Number(match[3]);
      if (m.timings.evalTokens > m.genTokens) m.genTokens = m.timings.evalTokens;
      meta['TASK'] = String(task); meta['EVAL'] = formatMs(m.timings.evalMs); meta['TOKENS'] = fmtInt(m.timings.evalTokens); meta['SPEED'] = `${m.timings.evalTps} tok/s`;
    } else if ((match = clean.match(/total time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+)\s*tokens/))) {
      cat = 'timing'; m.timings.totalMs = Number(match[1]); m.timings.totalTokens = Number(match[2]); meta['TOTAL'] = formatMs(m.timings.totalMs); meta['TOKENS'] = fmtInt(m.timings.totalTokens);
    } else if ((match = clean.match(/graphs reused\s*=\s*(\d+)/))) { cat = 'timing'; meta['GRAPHS_REUSED'] = match[1];
    } else if ((match = clean.match(/graph reallocs\s*=\s*(\d+)\s*\/\s*(\d+)\s*\(same size\)\s*\/\s*\(changed size\)/))) {
      cat = 'timing'; m.timings.reallocs = Number(match[1]); m.timings.reallocChecks = Number(match[2]); meta['REALLOCS'] = match[1]; meta['CHECKS'] = match[2];
    } else if ((match = clean.match(/release:\s*id\s*(\d+)\s*\|\s*task\s*(\d+)\s*\|\s*stop processing:\s*n_tokens\s*=\s*(\d+),\s*truncated\s*=\s*(\d+)/))) {
      cat = 'lifecycle'; const task = Number(match[2]); if (m.task !== task) ensureTask(task);
      if (m.genRate > 0) { m.lastTg = m.genRate; m.lastDecodeTg = m.genRate; m.lastDecodeTg3 = m.gen3; m.lastDecodeTokens = m.genTokens; }
      m.lastTask = task; m.phase = 'ready'; m.ctxUsed = Number(match[3]); m.genRate = 0; m.gen3 = 0; m.promptRate = 0;
      meta['SLOT'] = match[1]; meta['TASK'] = String(task); meta['N_TOKENS'] = fmtInt(Number(match[3])); meta['TRUNCATED'] = match[4]; meta['结果'] = 'stop processing';
    } else if (/entering sleeping state|handle_sleep: server is entering sleeping state/.test(clean)) {
      cat = 'lifecycle'; m.phase = 'sleep'; m.genRate = 0; m.gen3 = 0; m.promptRate = 0; m.ctxUsed = 0; m.lastTg = 0; meta['事件'] = '进入磁盘待命 · 卸载权重/KV';
    } else if (/exiting sleeping state|handle_sleep: server is exiting sleeping state/.test(clean)) {
      cat = 'lifecycle'; m.phase = 'loading'; meta['事件'] = '请求唤醒 · 重新载入模型';
    } else if (/panel: starting llama-server|load_model: loading model|llama threadpool init|load_model: initializing/.test(clean)) {
      cat = 'lifecycle'; m.phase = 'loading'; meta['事件'] = '模型载入 / 初始化';
    } else if (/model loaded|server_run_i: model loaded|listening on http:\/\/127/.test(clean)) {
      cat = 'lifecycle'; if (m.phase === 'loading' || m.phase === 'connecting') m.phase = 'ready'; meta['事件'] = m.phase === 'ready' ? '模型已就绪' : 'HTTP 服务监听';
    } else if (/stop: cancel task|cancel task, id_task/.test(clean)) {
      cat = 'lifecycle'; m.phase = 'ready'; m.genRate = 0; m.gen3 = 0; m.cancelled = true; meta['事件'] = '任务取消 / 已停止处理';
    } else if (/slot.*launch_slot_|slot.*selected slot|slot.*release:|slot.*processing task|slot.*update_slots|queue.*new task|slot.*accept/.test(clean)) {
      cat = 'lifecycle'; meta['事件'] = '调度 / 槽位状态';
    } else if (/warmup|warming up|initializing/i.test(clean)) { cat = 'lifecycle'; meta['事件'] = '预热 / 初始化'; }
    meta['分类'] = CATS[cat]?.label || '普通';
    return { cat, meta };
  }
  function makeEntry(raw, seq, source) {
    let cat = 'info'; let meta = {};
    if (source === 'engine') ({ cat, meta } = parseEngine(raw));
    else if (source === 'api') {
      try { const obj = JSON.parse(raw); for (const [k, v] of Object.entries(obj)) meta[k] = typeof v === 'object' ? JSON.stringify(v) : String(v); const code = Number(obj.status || 0); cat = code >= 500 ? 'error' : code >= 400 ? 'warn' : 'api'; meta['HTTP'] = `${code || '—'} ${code >= 400 ? '异常' : '正常'}`; }
      catch { cat = 'info'; meta['解析'] = '非 JSON 行，原文保留'; }
    } else {
      const m = raw.match(/^\[([^\]]+)\]\s*(.*)$/); if (m) { meta['时间'] = m[1]; meta['内容'] = m[2]; }
      cat = /\b(error|failed|exception|fatal)\b/i.test(raw) ? 'error' : /\bwarn(ing)?\b/i.test(raw) ? 'warn' : 'info';
    }
    meta['分类'] = CATS[cat]?.label || cat; meta['来源'] = source === 'engine' ? 'engine.log' : source === 'api' ? 'api.log' : 'gateway.log';
    return { seq, raw, cat, label: CATS[cat]?.badge || 'INFO', meta, source };
  }

  // -------------------------------------------------------------------------
  // Stream ingestion & rendering
  // -------------------------------------------------------------------------
  function resetStream(source) {
    state.lines = []; state.view = []; state.counts = zeros(); state.chars = 0; state.arrivalTimes = []; state.latencyMs = null; state.selected = null; state.unseen = 0;
    if (source === 'engine') state.metrics = freshMetrics();
    renderInspector();
  }
  function activeFilter() { return state.category !== 'all' || state.search.trim() !== ''; }
  function matches(entry) {
    if (state.category !== 'all' && entry.cat !== state.category) return false;
    const q = state.search.trim().toLowerCase(); return !q || entry.raw.toLowerCase().includes(q);
  }
  function rowElement(entry, isNew) {
    const row = document.createElement('div');
    row.className = `log-row cat-${entry.cat}${isNew ? ' new-row' : ''}${state.selected?.seq === entry.seq ? ' selected' : ''}`;
    row.dataset.seq = String(entry.seq); row.setAttribute('role', 'listitem');
    const seq = document.createElement('span'); seq.className = 'log-seq'; seq.textContent = String(entry.seq).padStart(5, '0');
    const badge = document.createElement('span'); badge.className = 'log-badge'; badge.textContent = entry.label;
    const text = document.createElement('code'); text.className = 'log-text'; text.textContent = entry.raw;
    row.append(seq, badge, text); return row;
  }
  function appendRows(entries, isNew) { if (!entries.length) return; const frag = document.createDocumentFragment(); for (const entry of entries) frag.appendChild(rowElement(entry, isNew)); $('terminal').appendChild(frag); }
  function rebuildView() {
    const terminal = $('terminal'); const frag = document.createDocumentFragment(); const view = [];
    for (const entry of state.lines) if (matches(entry)) { view.push(entry); frag.appendChild(rowElement(entry, false)); }
    state.view = view; terminal.replaceChildren(frag); if (state.follow) terminal.scrollTop = terminal.scrollHeight;
    $('visibleCount').textContent = `显示 ${fmtInt(view.length)} / ${fmtInt(state.lines.length)} 行`;
  }
  function ingest(rawLines, snapshot, source, eventAt) {
    if (snapshot) resetStream(source);
    const entries = [];
    for (const raw of rawLines) { state.chars += raw.length; const entry = makeEntry(raw, state.lines.length + 1, source); state.lines.push(entry); state.counts[entry.cat]++; entries.push(entry); }
    if (!snapshot && rawLines.length) {
      const now = Date.now(); for (let i = 0; i < rawLines.length; i++) state.arrivalTimes.push(now);
      if (eventAt) { const t = Date.parse(eventAt); if (Number.isFinite(t)) state.latencyMs = Math.max(0, now - t); }
    }
    state.arrivalTimes = state.arrivalTimes.filter((t) => Date.now() - t <= 5000);
    if (!state.paused) {
      if (snapshot || activeFilter()) rebuildView();
      else {
        const passing = entries.filter(matches); appendRows(passing, true); state.view.push(...passing);
        const terminal = $('terminal'); if (state.follow) terminal.scrollTop = terminal.scrollHeight; else state.unseen += passing.length;
        $('visibleCount').textContent = `显示 ${fmtInt(state.view.length)} / ${fmtInt(state.lines.length)} 行`;
      }
    }
    refreshUi();
  }
  function updateFollowUi() {
    const el = $('followState'); let cls = ''; let text = '实时跟随';
    if (state.paused) { cls = 'paused'; text = '视图已暂停 · 后台继续接收'; } else if (!state.follow) { cls = 'manual'; text = '浏览历史中 · 新行继续保留'; }
    el.className = `follow-state ${cls}`; el.lastElementChild.textContent = text;
    const jump = $('jumpBottom'); jump.hidden = state.paused || state.follow || state.unseen === 0;
    if (!jump.hidden) jump.textContent = `↓ 跳到最新日志（${fmtInt(state.unseen)} 条新行）`;
  }
  function setStreamState(kind, text) { const el = $('streamConnPill'); el.className = `stream-state ${kind === 'on' ? 'on' : kind === 'connecting' ? '' : 'warn'}`; $('streamConnText').textContent = text; }
  function updateRate() {
    const now = Date.now(); state.arrivalTimes = state.arrivalTimes.filter((t) => now - t <= 5000); const count = state.arrivalTimes.length;
    const span = count ? Math.min(5, Math.max(1, (now - Math.min(...state.arrivalTimes)) / 1000)) : 1;
    $('statRate').textContent = (count / span).toFixed(1); $('statLatency').textContent = state.latencyMs === null ? '—' : String(Math.min(9999, Math.round(state.latencyMs)));
  }
  function updateSpeedValue(to) {
    const el = $('speedValue'); const prev = state.animations.speed;
    if (prev && prev.target !== undefined && Math.abs(prev.target - to) < 0.0005) return;
    if (prev?.raf) cancelAnimationFrame(prev.raf);
    const from = parseFloat(el.textContent) || 0; const start = performance.now(); const anim = { raf: 0 };
    const step = (now) => { const p = Math.min(1, (now - start) / 430); const eased = 1 - (1 - p) ** 3; el.textContent = (from + (to - from) * eased).toFixed(2); if (p < 1) anim.raf = requestAnimationFrame(step); };
    anim.target = to; anim.raf = requestAnimationFrame(step); state.animations.speed = anim;
  }
  function drawSpark() {
    const data = state.metrics.history.slice(-100).map((p) => p.tg3);
    const signature = `${data.length}:${data[data.length - 1] ?? ''}:${data[0] ?? ''}`;
    if (signature === state.sparkSignature) return;
    state.sparkSignature = signature;
    if (!data.length) { $('sparkLine').setAttribute('d', ''); $('sparkArea').setAttribute('d', ''); $('sparkDot').setAttribute('cx', '-10'); return; }
    const vals = data.length === 1 ? [data[0], data[0]] : data; const max = Math.max(8, Math.max(...vals) * 1.2);
    const pts = vals.map((v, i) => [i / (vals.length - 1) * 420, 90 - (v / max) * 78]);
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
    $('sparkLine').setAttribute('d', line); $('sparkArea').setAttribute('d', `${line} L420 100 L0 100 Z`);
    const last = pts[pts.length - 1]; $('sparkDot').setAttribute('cx', last[0].toFixed(1)); $('sparkDot').setAttribute('cy', last[1].toFixed(1));
  }

  function refreshUi() {
    const m = state.metrics; const phase = m.phase; const section = $('pulse'); if (!section) return;
    section.dataset.phase = phase;
    // One large, genuinely live rate: tg_3s during decode; prefill tokens/s during prompt.
    let liveSpeed = 0; let mode = 'IDLE · 等待任务';
    if (phase === 'generate') { liveSpeed = m.gen3; mode = state.kind === 'fermion' ? 'GEN · Fermion 解码速率' : 'GEN · 近 3 秒速率'; }
    else if (phase === 'prompt') { liveSpeed = m.promptRate; mode = 'PREFILL · 预填充吞吐'; }
    else if (phase === 'ready') mode = 'READY · 等待任务';
    else if (phase === 'sleep') mode = 'STANDBY · 磁盘待命';
    else if (phase === 'loading') mode = 'LOADING · 载入权重';
    updateSpeedValue(liveSpeed); $('speedMode').textContent = mode;
    const trend = $('speedTrend');
    if (phase === 'generate') {
      const prev = m.history.length > 1 ? m.history[m.history.length - 2].tg3 : m.gen3; const diff = m.gen3 - prev;
      if (Math.abs(diff) < 0.015) { trend.className = 'pulse-trend flat'; trend.textContent = '→ 瞬时持平'; }
      else if (diff > 0) { trend.className = 'pulse-trend'; trend.textContent = `▲ +${diff.toFixed(2)} 走强`; }
      else { trend.className = 'pulse-trend down'; trend.textContent = `▼ ${diff.toFixed(2)} 回落`; }
    } else if (phase === 'prompt') { trend.className = 'pulse-trend flat'; trend.textContent = `进度 ${(100 * (m.promptProgress || 0)).toFixed(1)}%`; }
    else if (phase === 'ready' && m.lastDecodeTg) { trend.className = 'pulse-trend flat'; trend.textContent = `最近平均 ${m.lastDecodeTg.toFixed(2)} tok/s`; }
    else { trend.className = 'pulse-trend flat'; trend.textContent = '— 等待采样'; }
    $('speedTg').textContent = phase === 'generate' ? (state.kind === 'fermion' ? '实时' : m.genRate.toFixed(2)) : m.lastDecodeTg ? m.lastDecodeTg.toFixed(2) : '—';
    const shownTokens = phase === 'prompt' ? m.promptTokens : phase === 'generate' ? m.genTokens : m.lastDecodeTokens;
    $('genTokens').textContent = shownTokens === null || shownTokens === undefined ? '—' : fmtInt(shownTokens);
    $('genTokensLabel').textContent = phase === 'prompt' ? '已处理 prompt tokens' : '本轮生成 tokens';
    drawSpark();
    const ctxSize = (state.kind === 'fermion' ? Number(state.status?.engine?.runtime?.maxSeq) : 0) || state.status?.config?.engine?.ctxSize || 8192; const used = Math.max(0, Number(m.ctxUsed) || 0); const pct = clamp(used / ctxSize * 100, 0, 100);
    const arc = $('ctxGaugeArc'); const C = 2 * Math.PI * 51; arc.style.strokeDashoffset = String(C * (1 - pct / 100)); arc.setAttribute('class', `pulse-gauge-arc${pct > 85 ? ' warm' : ''}`);
    $('ctxPct').textContent = `${pct.toFixed(1)}%`; $('ctxUsed').textContent = used ? `${phase === 'generate' && !m.promptTokens ? '≥' : ''}${fmtInt(used)}` : '—'; $('ctxTotal').textContent = fmtInt(ctxSize);
    $('ctxPrompt').textContent = m.promptTokens ? fmtInt(m.promptTokens) : '—'; $('ctxGen').textContent = m.genTokens ? fmtInt(m.genTokens) : '—'; $('ctxFree').textContent = `窗口余量 ${fmtInt(Math.max(0, ctxSize - used))} tokens`;
    $('ctxModeChip').textContent = state.kind === 'fermion' ? `${state.status?.engine?.runtime?.kvLabel || ('Fermion-KV ' + (state.status?.config?.engine?.kvMode || 'auto'))} · ${Math.round(ctxSize / 1024)}K` : `${state.status?.config?.engine?.cacheTypeK || 'f16'} · ${Math.round(ctxSize / 1024)}K`;
    $('taskPill').textContent = `TASK ${m.task ?? '—'}`;
    const pp = m.promptProgress === null ? 0 : clamp(m.promptProgress * 100, 0, 100);
    $('promptProgressBar').style.width = `${pp}%`; $('promptProgressPct').textContent = m.promptProgress === null ? '—' : `${pp.toFixed(1)}%`;
    $('promptTokensVal').textContent = m.promptTokens ? fmtInt(m.promptTokens) : '—'; $('promptSpeedVal').textContent = m.promptRate ? `${m.promptRate.toFixed(1)} tok/s` : m.timings.promptTps ? `${m.timings.promptTps} tok/s` : '—'; $('promptTimeVal').textContent = m.timings.promptMs ? formatMs(m.timings.promptMs) : m.promptElapsed ? `${m.promptElapsed.toFixed(2)} s` : '—';
    const generating = phase === 'generate'; const genBar = $('genProgressBar'); genBar.style.width = generating || m.timings.evalMs ? '100%' : '0%'; genBar.classList.toggle('streaming', generating);
    $('genProgressVal').textContent = generating ? `${fmtInt(m.genTokens)} tok` : m.lastDecodeTokens !== null && m.lastDecodeTokens !== undefined ? `${fmtInt(m.lastDecodeTokens)} tok` : '—';
    $('genTokensVal').textContent = generating ? fmtInt(m.genTokens) : m.lastDecodeTokens !== null && m.lastDecodeTokens !== undefined ? fmtInt(m.lastDecodeTokens) : '—';
    $('genAvgVal').textContent = m.timings.evalTps ? `${m.timings.evalTps} tok/s` : generating ? `${m.genRate.toFixed(2)} tok/s` : m.lastDecodeTg ? `${m.lastDecodeTg.toFixed(2)} tok/s` : '—'; $('genTimeVal').textContent = m.timings.evalMs ? formatMs(m.timings.evalMs) : '—';
    $('timingPrompt').textContent = m.timings.promptMs ? formatMs(m.timings.promptMs) : '—'; $('timingEval').textContent = m.timings.evalMs ? formatMs(m.timings.evalMs) : '—'; $('timingTotal').textContent = m.timings.totalMs ? formatMs(m.timings.totalMs) : '—'; $('timingRealloc').textContent = m.timings.reallocs !== undefined ? `${m.timings.reallocs} / ${m.timings.reallocChecks}` : '—';
    $('statLines').textContent = fmtInt(state.lines.length); $('statChars').textContent = compactCount(state.chars);
    for (const s of ['engine', 'api', 'gateway']) $('tabCount' + s[0].toUpperCase() + s.slice(1)).textContent = s === state.source ? fmtInt(state.lines.length) : '·';
    $('visibleCount').textContent = `显示 ${fmtInt(state.view.length)} / ${fmtInt(state.lines.length)} 行`;
    const pause = $('btnPause'); pause.classList.toggle('paused', state.paused); pause.setAttribute('aria-pressed', String(state.paused)); pause.lastElementChild.textContent = state.paused ? '继续跟随' : '暂停视图';
    $('terminal').classList.toggle('wrap', state.wrap); $('terminal').classList.toggle('nowrap', !state.wrap); $('btnWrap').textContent = `自动换行：${state.wrap ? '开' : '关'}`; $('btnWrap').classList.toggle('active', state.wrap); $('btnWrap').setAttribute('aria-pressed', String(state.wrap));
    updateFollowUi(); renderChips(); renderRadar();
  }
  function renderChips() { for (const btn of $('filterChips').children) { const key = btn.dataset.cat; btn.classList.toggle('active', key === state.category); btn.querySelector('b').textContent = fmtInt(key === 'all' ? state.lines.length : state.counts[key] || 0); } }
  function renderRadar() {
    const signature = `${state.lines.length}:${FILTER_ORDER.slice(1).map((key) => state.counts[key] || 0).join(',')}`;
    if (signature === state.radarSignature) return;
    state.radarSignature = signature;
    const box = $('catRadar'); box.replaceChildren(); const total = state.lines.length || 1;
    for (const key of FILTER_ORDER.slice(1)) {
      const count = state.counts[key] || 0; const row = document.createElement('div'); row.className = `radar-item ${key}`;
      const dot = document.createElement('i'); const label = document.createElement('span'); label.textContent = CATS[key].label;
      const bar = document.createElement('span'); bar.className = 'radar-bar'; const fill = document.createElement('em'); fill.style.width = `${(count / total) * 100}%`; bar.appendChild(fill);
      const num = document.createElement('b'); num.textContent = fmtInt(count); row.append(dot, label, bar, num); box.appendChild(row);
    }
  }
  function renderInspector() {
    const entry = state.selected; $('inspectorEmpty').hidden = Boolean(entry); $('inspectorBody').hidden = !entry; $('inspectorSeq').textContent = entry ? `#${String(entry.seq).padStart(5, '0')}` : '未选择'; if (!entry) return;
    $('inspectorBadge').className = `cat-badge ${entry.cat}`; $('inspectorBadge').textContent = entry.label; $('inspectorSource').textContent = entry.source === 'engine' ? 'engine.log' : entry.source === 'api' ? 'api.log · JSONL' : 'gateway.log';
    const grid = $('inspectorMeta'); grid.replaceChildren();
    for (const [k, v] of Object.entries(entry.meta)) {
      const cell = document.createElement('div'); const label = document.createElement('span'); label.textContent = k; const val = document.createElement('b'); val.textContent = v;
      if (/SPEED|^TG|PROGRESS/i.test(k)) val.classList.add('mint'); if (/WARN|错误|异常|^级别$/.test(k) && /[WE]|错误|异常/.test(v)) val.classList.add('gold'); cell.append(label, val); grid.appendChild(cell);
    }
    $('inspectorRaw').textContent = entry.raw;
  }

  // -------------------------------------------------------------------------
  // Telemetry: fed by the console's single /api/status poll in app.js.
  // -------------------------------------------------------------------------
  function renderTelemetry(s) {
    const e = s.engine || {}; const kind = s.config?.kind || 'llama';
    if (state.modelId !== s.activeModel) {
      state.modelId = s.activeModel; state.kind = kind; state.metrics = freshMetrics(); state.sparkSignature = ''; state.lastLiveFinished = null;
      if (state.animations.speed?.raf) cancelAnimationFrame(state.animations.speed.raf); state.animations = {};
    }
    const m = state.metrics;
    if (kind === 'fermion') {
      if (e.status === 'starting') m.phase = 'loading';
      else if (e.status === 'stopped') { m.phase = 'stopped'; m.genRate = 0; m.gen3 = 0; }
      else if (e.status === 'error') { m.phase = 'error'; m.genRate = 0; m.gen3 = 0; }
      else if (e.status === 'running') {
        const live = s.live;
        if (live && live.model === s.config.modelAlias && live.active) {
          // Fermion streams OpenAI chunks but does not print llama.cpp n_gen rows.
          // Derive a live estimate from emitted text deltas; final usage replaces it when available.
          const measured = Number(s.engine?.runtime?.lastDecodeTps) || 0; const rate = measured > 0 ? measured : (live.rate || 0);
          m.phase = 'generate'; m.task = null; m.genRate = rate; m.gen3 = rate; m.genTokens = live.tokens || 0;
          m.promptTokens = 0; m.promptRate = 0; m.ctxUsed = 0; m.timings = { totalMs: live.durationMs || (Date.now() - live.startedAt), evalMs: live.firstTokenAt ? Math.max(1, Date.now() - live.firstTokenAt) : undefined };
          const last = m.history[m.history.length - 1]; if (!last || last.at !== live.startedAt && (Math.abs(last.tg3 - m.gen3) > 0.004 || last.genTokens !== m.genTokens)) { m.history.push({ at: live.startedAt, tg: m.genRate, tg3: m.gen3, genTokens: m.genTokens }); if (m.history.length > 140) m.history.splice(0, m.history.length - 140); }
        } else if (live && live.model === s.config.modelAlias && !live.active && live.finishedAt && state.lastLiveFinished !== live.finishedAt) {
          state.lastLiveFinished = live.finishedAt;
          if (live.tokens > 0) {
            const measured = Number(s.engine?.runtime?.lastDecodeTps) || 0; const rate = measured > 0 ? measured : live.rate;
            m.lastTg = rate; m.lastDecodeTg = rate; m.lastDecodeTg3 = rate; m.lastDecodeTokens = live.tokens;
            m.timings = { totalMs: live.durationMs, evalMs: live.firstTokenAt ? Math.max(1, live.finishedAt - live.firstTokenAt) : undefined, evalTps: rate };
          }
          m.phase = 'ready'; m.genRate = 0; m.gen3 = 0; m.genTokens = 0; m.task = null;
        } else if (['stopped', 'error', 'loading', 'sleep', 'connecting', ''].includes(m.phase)) m.phase = 'ready';
        else if (m.phase === 'generate') { m.phase = 'ready'; m.genRate = 0; m.gen3 = 0; m.genTokens = 0; }
      }
    } else {
      if (e.status === 'stopped') m.phase = 'stopped'; else if (e.status === 'error') m.phase = 'error'; else if (e.status === 'starting') m.phase = 'loading';
      else if (e.status === 'running' && e.sleeping && !['prompt', 'generate', 'loading'].includes(m.phase)) m.phase = 'sleep';
      else if (e.status === 'running' && !e.sleeping && ['sleep', 'stopped', 'loading', 'connecting', ''].includes(m.phase)) m.phase = 'ready';
    }
    const g = s.gpu;
    if (g) {
      const total = g.memoryTotalMiB || 0; const used = g.memoryUsedMiB || 0; const gpct = total ? clamp(used / total * 100, 0, 100) : 0;
      $('gpuMemUsed').textContent = fmtInt(Math.round(used)); $('gpuMemPct').textContent = `${gpct.toFixed(1)}%`; $('gpuMemBar').style.width = `${gpct}%`; $('gpuMemFree').textContent = `空闲 ${fmtInt(Math.round(g.memoryFreeMiB || 0))} MiB`;
      const u = g.utilization === null || g.utilization === undefined ? 0 : Number(g.utilization); $('gpuUtil').textContent = g.utilization === null || g.utilization === undefined ? '—' : String(Math.round(u)); $('gpuUtilBar').style.width = `${clamp(u, 0, 100)}%`;
      $('gpuUtilState').textContent = u >= 85 ? '高负载' : u >= 35 ? '活跃' : u >= 5 ? '轻载' : '空闲'; $('gpuUtilHint').textContent = u >= 35 ? '计算中' : '实时采样';
      const temp = g.temperature === null || g.temperature === undefined ? null : Number(g.temperature); $('gpuTemp').textContent = temp === null ? '—' : temp.toFixed(1); $('gpuTempBar').style.width = `${temp === null ? 0 : clamp(temp, 0, 100)}%`; $('tempState').textContent = temp === null ? '—' : temp >= 80 ? '偏热' : temp >= 65 ? '温升' : '正常'; $('tempHint').textContent = temp === null ? '—' : temp >= 80 ? '注意散热' : '0–100°C量程';
      const pw = g.powerDraw === null || g.powerDraw === undefined ? null : Number(g.powerDraw); $('gpuPower').textContent = pw === null ? '—' : pw.toFixed(1); $('gpuPowerBar').style.width = `${pw === null ? 0 : clamp(pw, 0, 100)}%`; $('gpuPowerHint').textContent = pw === null ? '—' : pw >= 70 ? '高功耗' : pw >= 20 ? '活跃绘制' : '低功耗';
    }
    const sys = s.system || {}; const rt = Number(sys.memoryTotal || 0); const rf = Number(sys.memoryFree || 0); const ru = Math.max(0, rt - rf); const rp = rt ? clamp(ru / rt * 100, 0, 100) : 0;
    $('ramUsed').textContent = (ru / 1024 ** 3).toFixed(2); $('ramPct').textContent = `${rp.toFixed(1)}%`; $('ramBar').style.width = `${rp}%`; $('ramTotal').textContent = `/ ${(rt / 1024 ** 3).toFixed(1)} GB`; $('ramFree').textContent = `可用 ${(rf / 1024 ** 3).toFixed(2)} GB`;
    const cpu = sys.cpuUsage === null || sys.cpuUsage === undefined ? null : Number(sys.cpuUsage); $('cpuUsage').textContent = cpu === null ? '—' : cpu.toFixed(1); $('cpuBar').style.width = `${cpu === null ? 0 : clamp(cpu, 0, 100)}%`; $('cpuModel').textContent = (sys.cpuModel || 'CPU').replace(/\s+CPU\s+/i, ' '); $('cpuModel').title = sys.cpuModel || ''; $('cpuCores').textContent = sys.cpuCount ? `${sys.cpuCount} 逻辑线程` : '—';
    const effectiveCtx = kind === 'fermion' ? Number(s.engine?.runtime?.maxSeq) : 0; const ctxSize = effectiveCtx || s.config?.engine?.ctxSize || 8192; $('ctxModeChip').textContent = kind === 'fermion' ? `${s.engine?.runtime?.kvLabel || ('Fermion-KV ' + (s.config?.engine?.kvMode || 'auto'))} · ${Math.round(ctxSize / 1024)}K` : `${s.config?.engine?.cacheTypeK || 'f16'} · ${Math.round(ctxSize / 1024)}K`; $('ctxTotal').textContent = fmtInt(ctxSize);
    refreshUi();
  }
  window.addEventListener('loyal:status', (event) => { state.status = event.detail; renderTelemetry(event.detail); });

  // -------------------------------------------------------------------------
  // SSE connection & controls
  // -------------------------------------------------------------------------
  function connectSource(source) {
    if (state.es) { state.es.close(); state.es = null; }
    state.source = source;
    for (const tab of $('sourceTabs').children) { const active = tab.dataset.source === source; tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); }
    $('btnDownload').href = `/api/logs/download?source=${source}`; $('terminalTitle').textContent = `${source === 'engine' ? 'engine.log' : source === 'api' ? 'api.log · JSONL' : 'gateway.log'} — 完整输出流`;
    $('tabCountEngine').textContent = '·'; $('tabCountApi').textContent = '·'; $('tabCountGateway').textContent = '·'; resetStream(source); refreshUi(); setStreamState('connecting', '正在连接实时流…');
    const es = new EventSource(`/api/logs/stream?source=${encodeURIComponent(source)}&tail=0&_=${Date.now()}`); state.es = es;
    es.onopen = () => { if (state.es === es) setStreamState('on', '实时流已连接'); };
    es.onerror = () => { if (state.es === es) setStreamState('warn', '实时流重连中…'); };
    const snapshot = (ev) => { if (state.es !== es) return; const data = JSON.parse(ev.data); $('streamFileInfo').textContent = `${data.file} · ${fmtInt(data.size)} B · 原始逐行`; state.follow = true; setStreamState('on', '实时流已连接'); ingest(data.lines || [], true, source, data.at); };
    es.addEventListener('snapshot', snapshot); es.addEventListener('reset', snapshot);
    es.addEventListener('lines', (ev) => { if (state.es !== es) return; const data = JSON.parse(ev.data); ingest(data.lines || [], false, source, data.at); });
  }
  function bindControls() {
    const box = $('filterChips');
    for (const key of FILTER_ORDER) {
      const b = document.createElement('button'); b.type = 'button'; b.className = `filter-chip${key === 'all' ? ' active' : ''}`; b.dataset.cat = key;
      const s = document.createElement('span'); s.textContent = CATS[key].label; const n = document.createElement('b'); n.textContent = '0'; b.append(s, n);
      b.addEventListener('click', () => { state.category = key; for (const c of box.children) c.classList.toggle('active', c.dataset.cat === key); rebuildView(); refreshUi(); }); box.appendChild(b);
    }
    $('sourceTabs').addEventListener('click', (ev) => { const btn = ev.target.closest('.source-tab'); if (!btn || btn.dataset.source === state.source) return; connectSource(btn.dataset.source); });
    let searchTimer = 0; $('searchInput').addEventListener('input', (ev) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.search = ev.target.value; rebuildView(); refreshUi(); }, 140); });
    document.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k' && !ev.altKey) { ev.preventDefault(); $('searchInput').focus(); $('searchInput').select(); }
      if (ev.key === 'Escape' && document.activeElement === $('searchInput')) { $('searchInput').value = ''; state.search = ''; rebuildView(); refreshUi(); $('searchInput').blur(); }
    });
    $('btnPause').addEventListener('click', () => { state.paused = !state.paused; if (!state.paused) { state.follow = true; state.unseen = 0; rebuildView(); } refreshUi(); toast(state.paused ? `视图已暂停；后台仍持续接收，当前 ${fmtInt(state.lines.length)} 行。` : `已恢复实时视图，共 ${fmtInt(state.lines.length)} 行。`, state.paused ? 'info' : 'success'); });
    $('btnWrap').addEventListener('click', () => { state.wrap = !state.wrap; refreshUi(); });
    $('btnCopy').addEventListener('click', async () => { const text = state.view.map((e) => e.raw).join('\n'); if (!text) { toast('当前视图没有可复制的日志行。', 'info'); return; } try { await navigator.clipboard.writeText(text); toast(`已复制当前视图 ${fmtInt(state.view.length)} 行完整原文。`, 'success'); } catch { toast('浏览器拒绝了剪贴板访问，请使用下载功能。', 'error'); } });
    $('btnCopyLine').addEventListener('click', async () => { if (!state.selected) return; try { await navigator.clipboard.writeText(state.selected.raw); toast(`已复制第 ${state.selected.seq} 行完整原文。`, 'success'); } catch { toast('浏览器拒绝了剪贴板访问。', 'error'); } });
    $('terminal').addEventListener('click', (ev) => { const row = ev.target.closest('.log-row'); if (!row) return; const seq = Number(row.dataset.seq); const entry = state.lines[seq - 1]; if (!entry) return; state.selected = entry; for (const r of $('terminal').querySelectorAll('.log-row.selected')) r.classList.remove('selected'); row.classList.add('selected'); renderInspector(); });
    $('terminal').addEventListener('scroll', () => { const el = $('terminal'); const near = el.scrollHeight - el.scrollTop - el.clientHeight < 38; if (near) { state.follow = true; state.unseen = 0; } else state.follow = false; updateFollowUi(); }, { passive: true });
    $('jumpBottom').addEventListener('click', () => { state.follow = true; state.unseen = 0; const el = $('terminal'); el.scrollTop = el.scrollHeight; updateFollowUi(); });
  }
  bindControls(); renderRadar(); renderInspector(); connectSource('engine'); setInterval(updateRate, 450);
})();
