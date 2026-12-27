'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, DIRS, loadConfig, readJsonFile } = require('./config.cjs');
const { isPidAlive, tasklistImage, killTree, readTail } = require('./engine.cjs');

const runtimeFile = path.join(DIRS.data, 'runtime.json');
const entry = path.join(__dirname, 'gateway.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ping(port, timeout = 1200) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(timeout) });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.app === 'loyal-local-panel' ? j : null;
  } catch { return null; }
}

function openBrowser(url) {
  try {
    const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* opening a browser is optional */ }
}

async function ensureRunning({ open = true } = {}) {
  const config = loadConfig();
  const url = `http://127.0.0.1:${config.panelPort}`;
  let live = await ping(config.panelPort);
  if (!live) {
    const out = fs.openSync(path.join(DIRS.logs, 'launcher.log'), 'a');
    const child = spawn(process.execPath, [entry], { cwd: ROOT, detached: true, windowsHide: true, stdio: ['ignore', out, out], env: process.env });
    child.unref();
    fs.closeSync(out);
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      live = await ping(config.panelPort);
      if (live) break;
    }
  }
  if (!live) {
    const tail = readTail(path.join(DIRS.logs, 'gateway.log'), 8).join('\n');
    console.error('Loyal 控制台启动失败。' + (tail ? '\n' + tail : ''));
    process.exitCode = 1;
    return false;
  }
  console.log(`Loyal 控制台已就绪：${url}（PID ${live.pid}）`);
  if (open) openBrowser(url);
  return true;
}

async function stopAll() {
  const config = loadConfig();
  const before = readJsonFile(runtimeFile, {}) || {};
  const live = await ping(config.panelPort);
  if (live) {
    try {
      await fetch(`http://127.0.0.1:${config.panelPort}/api/shutdown`, { method: 'POST', headers: { 'x-loyal-client': 'panel', 'Content-Length': '0' }, signal: AbortSignal.timeout(3000) });
    } catch { /* gateway may close connection while stopping */ }
    for (let i = 0; i < 80; i++) {
      await sleep(200);
      if (!isPidAlive(before.gatewayPid) && !(await ping(config.panelPort, 350))) break;
    }
  }
  const gwPid = before.gatewayPid;
  if (Number.isInteger(gwPid) && isPidAlive(gwPid)) {
    const image = tasklistImage(gwPid);
    if (image && /^node(\.exe)?$/i.test(image)) killTree(gwPid);
  }
  const after = readJsonFile(runtimeFile, {}) || {};
  const enginePid = before.enginePid || after.enginePid;
  const managedImage = (pid, kind) => {
    const image = tasklistImage(pid);
    return Boolean(image && (/^llama-server(\.exe)?$/i.test(image) || (kind === 'fermion' && /^python(\.exe)?$/i.test(image))));
  };
  if (Number.isInteger(enginePid) && isPidAlive(enginePid)) {
    if (managedImage(enginePid, before.engineKind || after.engineKind)) killTree(enginePid);
  }
  await sleep(300);
  const stillGateway = Number.isInteger(gwPid) && isPidAlive(gwPid);
  const stillEngine = Number.isInteger(enginePid) && isPidAlive(enginePid) && managedImage(enginePid, before.engineKind || after.engineKind);
  if (stillGateway || stillEngine) {
    console.error('部分进程未能停止：' + [stillGateway && `控制台 ${gwPid}`, stillEngine && `引擎 ${enginePid}`].filter(Boolean).join('、'));
    process.exitCode = 1;
    return false;
  }
  try {
    const current = readJsonFile(runtimeFile, null);
    if (current && (!isPidAlive(current.gatewayPid) && !isPidAlive(current.enginePid))) fs.rmSync(runtimeFile, { force: true });
  } catch { /* ignore */ }
  console.log('Loyal 控制台与本地模型服务已关闭。');
  return true;
}

(async () => {
  const action = process.argv[2] || 'open';
  const noOpen = process.argv.includes('--no-open');
  if (action === 'open' || action === 'start') {
    const ok = await ensureRunning({ open: !noOpen });
    process.exit(ok ? 0 : 1);
  } else if (action === 'stop') {
    const ok = await stopAll();
    process.exit(ok ? 0 : 1);
  } else if (action === 'status') {
    const config = loadConfig();
    const live = await ping(config.panelPort);
    const runtime = readJsonFile(runtimeFile, {}) || {};
    console.log(JSON.stringify({ running: Boolean(live), panel: live || null, runtime }, null, 2));
    process.exit(live ? 0 : 1);
  } else if (action === 'restart') {
    await stopAll();
    await sleep(400);
    const ok = await ensureRunning({ open: false });
    process.exit(ok ? 0 : 1);
  } else {
    console.error('用法: node src/launcher.cjs [open|start|stop|restart|status] [--no-open]');
    process.exit(2);
  }
})();
