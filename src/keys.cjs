'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DIRS, writeJsonAtomic, readJsonFile } = require('./config.cjs');

const KEYS_FILE = path.join(DIRS.data, 'keys.json');
const PREFIX = 'loy_live_';

function tokenDigest(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest();
}

function makeSecret() {
  return PREFIX + crypto.randomBytes(32).toString('base64url');
}

function maskKey(secret) {
  return `${secret.slice(0, PREFIX.length + 4)}••••••••${secret.slice(-4)}`;
}

class KeyStore {
  constructor(file = KEYS_FILE) {
    this.file = file;
    this.keys = [];
    this._dirty = false;
    this._load();
  }

  _load() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    let data;
    try {
      data = readJsonFile(this.file, null);
    } catch (err) {
      const broken = `${this.file}.broken-${Date.now()}`;
      fs.renameSync(this.file, broken);
    }
    if (!data || !Array.isArray(data.keys)) {
      this.keys = [];
      this.create('default');
      return;
    }
    this.keys = data.keys.filter((k) => k && typeof k.id === 'string' && typeof k.secret === 'string');
  }

  _save() {
    writeJsonAtomic(this.file, { version: 1, keys: this.keys }, 0o600);
    this._dirty = false;
  }

  _cleanName(name) {
    const n = String(name ?? '').trim();
    if (!n || n.length > 48) throw Object.assign(new Error('密钥名称长度需为 1–48 个字符'), { statusCode: 400, code: 'invalid_name' });
    return n;
  }

  create(name) {
    const record = {
      id: 'key_' + crypto.randomBytes(6).toString('hex'),
      name: this._cleanName(name),
      secret: makeSecret(),
      createdAt: new Date().toISOString(),
      rotatedAt: null,
      lastUsedAt: null,
      requests: 0,
    };
    this.keys.push(record);
    this._save();
    return record;
  }

  list() {
    return this.keys.map((k) => ({
      id: k.id, name: k.name, masked: maskKey(k.secret), createdAt: k.createdAt, rotatedAt: k.rotatedAt,
      lastUsedAt: k.lastUsedAt, requests: k.requests || 0,
    }));
  }

  reveal(id) {
    const record = this.keys.find((k) => k.id === id);
    if (!record) throw Object.assign(new Error('找不到该密钥'), { statusCode: 404, code: 'key_not_found' });
    return record.secret;
  }

  rotate(id) {
    const record = this.keys.find((k) => k.id === id);
    if (!record) throw Object.assign(new Error('找不到该密钥'), { statusCode: 404, code: 'key_not_found' });
    record.secret = makeSecret();
    record.rotatedAt = new Date().toISOString();
    record.lastUsedAt = null;
    record.requests = 0;
    this._save();
    return record;
  }

  remove(id) {
    const index = this.keys.findIndex((k) => k.id === id);
    if (index < 0) throw Object.assign(new Error('找不到该密钥'), { statusCode: 404, code: 'key_not_found' });
    if (this.keys.length === 1) throw Object.assign(new Error('至少保留一个可用密钥；如需更换请使用“轮换”'), { statusCode: 409, code: 'last_key' });
    const [removed] = this.keys.splice(index, 1);
    this._save();
    return removed;
  }

  // Constant-time comparison against every stored digest.
  authenticate(token) {
    if (typeof token !== 'string' || token.length < 16 || token.length > 256) return null;
    const presented = tokenDigest(token);
    let matched = null;
    for (const key of this.keys) {
      const expected = tokenDigest(key.secret);
      if (crypto.timingSafeEqual(presented, expected)) matched = key;
    }
    if (matched) this.noteUsage(matched);
    return matched;
  }

  noteUsage(record) {
    record.requests = (record.requests || 0) + 1;
    const now = Date.now();
    if (!this._lastSave || now - this._lastSave > 2000) {
      record.lastUsedAt = new Date(now).toISOString();
      this._save();
      this._lastSave = now;
    } else {
      record.lastUsedAt = new Date(now).toISOString();
      this._dirty = true;
    }
  }

  flush() {
    if (this._dirty) this._save();
  }
}

module.exports = { KeyStore, maskKey, tokenDigest, PREFIX, KEYS_FILE };
