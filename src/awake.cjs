'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Keeps a tiny PowerShell helper alive. The Win32 execution-state request is
// owned by that helper thread, so it disappears automatically if this gateway
// or the helper exits for any reason.
class AwakeKeeper {
  constructor(options = {}) {
    this.scriptFile = options.scriptFile || path.join(__dirname, 'awake-helper.ps1');
    this.child = null;
    this.enabled = false;
    this.active = false;
    this.pid = null;
    this.since = null;
    this.lastError = null;
    this._pending = Promise.resolve();
  }

  info() {
    return {
      supported: process.platform === 'win32',
      enabled: this.enabled,
      active: this.active,
      pid: this.pid,
      since: this.since,
      lastError: this.lastError,
      scope: 'while-console-online',
      mode: 'SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED|ES_DISPLAY_REQUIRED)',
    };
  }

  setEnabled(enabled) {
    const next = this._pending.then(() => (enabled ? this._enable() : this._disable()));
    this._pending = next.catch(() => {});
    return next;
  }

  async _enable() {
    if (process.platform !== 'win32') {
      throw Object.assign(new Error('当前系统不支持 Windows 执行状态唤醒请求。'), { statusCode: 501, code: 'awake_unsupported' });
    }
    if (this.active && this.child) return this.info();
    await this._disable();
    this.enabled = true;
    this.lastError = null;
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptFile], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    try {
      await new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err); else resolve();
        };
        const timer = setTimeout(() => {
          finish(new Error('保持唤醒服务启动超时，请检查 PowerShell 是否可用。'));
          try { child.kill(); } catch { /* best effort */ }
        }, 10000);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
          if (stdout.includes('LOYAL_AWAKE_READY')) {
            this.active = true;
            this.pid = child.pid || null;
            this.since = Date.now();
            finish(null);
          }
        });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('error', (err) => {
          if (this.child === child) { this.child = null; this.active = false; this.pid = null; this.since = null; this.enabled = false; }
          this.lastError = `保持唤醒服务启动失败：${err.message}`;
          finish(new Error(this.lastError));
        });
        child.once('exit', (code, signal) => {
          const expected = !this.enabled;
          const wasChild = this.child === child;
          if (wasChild) {
            this.child = null;
            this.active = false;
            this.pid = null;
            this.since = null;
            if (!expected) {
              this.enabled = false;
              this.lastError = `保持唤醒服务意外退出（code=${code}, signal=${signal}）。${stderr.trim().split(/\r?\n/).slice(-1)[0] || ''}`.trim();
            }
          }
          if (!settled) finish(new Error(stderr.trim() || this.lastError || '保持唤醒服务未能启动。'));
        });
      });
    } catch (err) {
      this.enabled = false;
      this.active = false;
      this.pid = null;
      this.since = null;
      this.lastError = this.lastError || err.message;
      if (this.child === child) { try { child.kill(); } catch { /* ignore */ } this.child = null; }
      throw Object.assign(new Error(this.lastError), { statusCode: 503, code: 'awake_failed' });
    }
    return this.info();
  }

  async _disable() {
    this.enabled = false;
    const child = this.child;
    if (!child) {
      this.active = false;
      this.pid = null;
      this.since = null;
      return this.info();
    }
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try { child.stdin.write('STOP\n'); } catch { /* pipe may already be closed */ }
    await Promise.race([exited, sleep(900)]);
    if (this.child === child && child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch { /* best effort */ }
      await Promise.race([exited, sleep(900)]);
    }
    if (this.child === child) { this.child = null; this.active = false; this.pid = null; this.since = null; }
    return this.info();
  }

  async release() {
    try { return await this.setEnabled(false); } catch { return this.info(); }
  }
}

module.exports = { AwakeKeeper };
