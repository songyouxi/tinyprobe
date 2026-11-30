#!/usr/bin/env node
'use strict';
// tinyprobe hub + management console — zero dependencies.
// Usage: node hub.js [--port 47821] [--token SECRET] [--keep 180] [--state hub-state.json]
//
// Remote update model:
//   - Hub holds a desired version, a URL template (with {arch} and {ver}),
//     and a SHA256SUMS URL template.
//   - Each agent report carries its arch + version. If version differs from
//     desired and an update is armed for that arch, the report response
//     includes a one-shot "cmd: update" with the concrete download URL+sha256.
//   - Agent downloads, verifies sha256, replaces itself, restarts.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function arg(key, def) {
  const i = process.argv.indexOf('--' + key);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

// Load secrets from a hidden root-only env file so `ps` never shows plaintext.
const ENV_FILE = arg('envfile', '');
const env = {};
if (ENV_FILE) {
  try {
    for (const line of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const i = s.indexOf('=');
      if (i > 0) env[s.slice(0, i).trim()] = s.slice(i + 1).trim();
    }
  } catch (_) {}
}

const PORT = parseInt(arg('port', env.TP_PORT || '47821'), 10) || 47821;
const TOKEN = arg('token', env.TP_TOKEN || '');
const ADMIN_TOKEN = arg('admin-token', TOKEN || env.TP_ADMIN_TOKEN || 'admin');
const KEEP = Math.max(10, parseInt(arg('keep', '180'), 10) || 180);
const STATE_FILE = arg('state', env.TP_STATE || path.join(__dirname, 'hub-state.json'));
const FLAGS_DIR = path.join(path.dirname(env.TP_DL_DIR || path.join(__dirname, 'dist')), 'flags');

// Download a country flag PNG from flagcdn into our own hidden flags dir, so
// the console can show real flag images without relying on emoji fonts or CDN.
function ensureFlag(code) {
  if (!/^[A-Za-z]{2}$/.test(code || '')) return;
  const c = code.toLowerCase();
  const dest = path.join(FLAGS_DIR, c + '.png');
  if (fs.existsSync(dest)) return;
  try { fs.mkdirSync(FLAGS_DIR, { recursive: true }); } catch (_) { return; }
  const mod = require('https');
  const req = mod.get('https://flagcdn.com/w40/' + c + '.png', { timeout: 8000 }, res => {
    if (res.statusCode !== 200) { res.resume(); return; }
    const chunks = [];
    res.on('data', d => chunks.push(d));
    res.on('end', () => { try { fs.writeFileSync(dest, Buffer.concat(chunks)); } catch (_) {} });
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
}

/** @type {Map<string, {latest:any, history:any[], pending:any|null}>} */
const hosts = new Map();
// Names explicitly deleted by the operator. Reports from these are answered
// with a persistent uninstall command and never re-create the host record.
const removedNames = new Set();

// ---------- update config (persisted) ----------
const defaultUpdate = {
  version: '',                       // desired version, e.g. v1.1.0; empty = no updates
  urlTemplate: '',                   // e.g. https://raw.githubusercontent.com/OWNER/REPO/main/dist/probe-linux-{arch}
  sumsTemplate: '',                  // e.g. https://raw.githubusercontent.com/OWNER/REPO/main/dist/SHA256SUMS
  armed: false,                      // master switch: only when true are commands issued
  perArch: {},                       // { "amd64": {"version":"v1.1.0","url":"...","sha256":"..."} } manual override
  shaCache: {},                      // version -> { arch: sha }
  publicBase: '',                    // hub's own reachable base URL (set by bootstrap), for self-hosted updates
};

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s && s.update) Object.assign(update, s.update);
    if (s && s.hosts) {
      for (const [k, v] of Object.entries(s.hosts)) {
        hosts.set(k, { latest: v.latest || null, history: v.history || [], pending: null });
      }
    }
    if (s && Array.isArray(s.removed)) s.removed.forEach(n => removedNames.add(n));
  } catch (_) { /* fresh state */ }
}
const update = Object.assign({}, defaultUpdate);
loadState();

let saveTimer = null;
let lastStateWrite = 0;
const STATE_MIN_INTERVAL = 5000; // throttle: heavy report traffic must not thrash the disk

// Persist only what's needed to restore after a restart: the config and each
// host's latest snapshot (NOT the full 180-point history). This keeps the file
// small and the write cheap regardless of host count.
function saveState(immediate) {
  const now = Date.now();
  if (!immediate && now - lastStateWrite < STATE_MIN_INTERVAL) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const obj = { update, hosts: {}, removed: Array.from(removedNames) };
      for (const [k, v] of hosts) obj.hosts[k] = { latest: v.latest };
      fs.writeFileSync(STATE_FILE, JSON.stringify(obj));
      lastStateWrite = Date.now();
    } catch (e) { console.error('save state:', e.message); }
  }, immediate ? 0 : STATE_MIN_INTERVAL);
}

// ---------- helpers ----------
// IP geo lookup (ip-api.com, free, no key) with in-memory + on-disk cache.
const geoCache = {}; // ip -> {country, code, flag, city}
function flagOf(code) {
  if (!code || code.length !== 2) return '';
  return String.fromCodePoint(...code.toUpperCase().split('').map(c => 0x1F1E6 + c.charCodeAt(0) - 65));
}
function verKey(v){const p=String(v||'').replace(/^v/,'').split('.');return (parseInt(p[0])||0)*1000000+(parseInt(p[1])||0)*1000+(parseInt(p[2])||0)}
function normalizeCountry(code, name) {
  const special = { HK: '中国香港', MO: '中国澳门', TW: '中国台湾' };
  return special[code] || name || '';
}
function lookupGeo(ip) {
  if (!ip || geoCache[ip]) return;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return; // only public IPv4
  const url = 'http://ip-api.com/json/' + ip + '?lang=zh-CN&fields=status,country,countryCode,city';
  const mod = require('http');
  const req = mod.get(url, { timeout: 6000 }, res => {
    let b = '';
    res.on('data', c => { b += c; if (b > 10000) req.destroy(); });
    res.on('end', () => {
      try {
        const j = JSON.parse(b);
        if (j && j.status === 'success') {
          const code = j.countryCode || '';
          geoCache[ip] = { country: normalizeCountry(code, j.country), code, flag: flagOf(code), city: j.city || '' };
          if (code) ensureFlag(code);
        } else { geoCache[ip] = { country: '', code: '', flag: '', city: '' }; }
      } catch (_) { /* leave uncached so it can retry */ }
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
}
function human(b) {
  if (b == null) return '-';
  const u = ['B', 'K', 'M', 'G', 'T'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return b.toFixed(i ? 1 : 0) + u[i];
}
function readBody(req, cb, max = 2e6) {
  let size = 0;
  const chunks = [];
  req.on('data', c => {
    size += c.length;
    if (size > max) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => cb(Buffer.concat(chunks).toString('utf8')));
}
function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
}
function isAdmin(req) {
  if (!ADMIN_TOKEN) return true;
  const h = req.headers['x-admin-token'];
  return h === ADMIN_TOKEN || (req.headers['authorization'] || '').endsWith(ADMIN_TOKEN);
}

// ---------- SHA256SUMS fetching + cache ----------
function parseSums(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([0-9a-fA-F]{64})\s+(\S+)$/);
    if (m) out[path.basename(m[2])] = m[1].toLowerCase();
  }
  return out;
}
function fetchText(url, cb) {
  const mod = url.startsWith('https:') ? require('https') : require('http');
  const req = mod.get(url, { headers: { 'User-Agent': 'tinyprobe-hub' } }, res => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      return fetchText(new URL(res.headers.location, url).toString(), cb);
    }
    if (res.statusCode !== 200) { res.resume(); return cb(null, 'HTTP ' + res.statusCode); }
    let b = '';
    res.setEncoding('utf8');
    res.on('data', c => { b += c; if (b > 2e6) req.destroy(); });
    res.on('end', () => cb(b, null));
  });
  req.on('error', e => cb(null, e.message));
  req.setTimeout(10000, () => req.destroy(new Error('timeout')));
}
function refreshSums(cb) {
  if (!update.sumsTemplate || !update.version) return cb(null, 'no sumsTemplate/version');
  const url = update.sumsTemplate.replace('{ver}', update.version);
  if (update.shaCache[update.version]) return cb(update.shaCache[update.version], null);
  fetchText(url, (text, err) => {
    if (err) return cb(null, err);
    const sums = parseSums(text);
    update.shaCache[update.version] = sums;
    saveState();
    cb(sums, null);
  });
}

// ---------- GitHub Releases discovery ----------
const GITHUB_REPO = env.TP_REPO || 'songyouxi/tinyprobe';
let releasesCache = { at: 0, data: [] };
function fetchReleases(cb, force) {
  if (!force && Date.now() - releasesCache.at < 300000 && releasesCache.data.length) {
    return cb(releasesCache.data, null);
  }
  const url = 'https://api.github.com/repos/' + GITHUB_REPO + '/releases?per_page=30';
  fetchText(url, (text, err) => {
    if (err) return cb(releasesCache.data, err);
    try {
      const arr = JSON.parse(text);
      const list = (Array.isArray(arr) ? arr : []).map(r => ({
        tag: r.tag_name,
        name: r.name || r.tag_name,
        published: r.published_at,
        assets: (r.assets || []).map(a => a.name),
        hasLinux: (r.assets || []).some(a => /^probe-linux-/.test(a.name)),
        hasWindows: (r.assets || []).some(a => /^probe-windows-/.test(a.name)),
      })).filter(r => r.hasLinux);
      releasesCache = { at: Date.now(), data: list };
      cb(list, null);
    } catch (e) { cb(releasesCache.data, e.message); }
  });
}

// Decide the update command for one host. Returns null or a Command object.
// `h` is the stored host record so pending state persists across reports.
function commandFor(h) {
  const host = h.latest || {};
  const arch = host.arch;
  const cur = host.version || '';
  // Per-host one-off target takes priority (set from the console row button).
  const target = h.targetVersion || (update.armed ? update.version : '');
  if (!target) return null;
  if (verKey(target) <= verKey(cur) && cur !== 'dev') { h.targetVersion = null; return null; } // never downgrade
  if (cur === target && cur !== 'dev') { h.targetVersion = null; return null; }
  if (h.pending && h.pending.version === target && Date.now() - h.pending.at < 60000) return null;

  const repo = (update.repoBase || ('https://github.com/' + GITHUB_REPO + '/releases/download')).replace(/\/$/, '');
  let url = '';
  let sha = '';
  const ov = update.perArch[arch];
  if (ov && ov.version === target) {
    url = ov.url || '';
    sha = ov.sha256 || '';
  } else if (update.publicBase) {
    // Self-hosted update: agent downloads from this hub's /dl/ (no GitHub needed).
    const ext = host.platform === 'windows' ? '.exe' : '';
    const fname = 'probe-' + (host.platform === 'windows' ? 'windows' : 'linux') + '-' + arch + ext;
    url = update.publicBase.replace(/\/$/, '') + '/dl/' + target + '/' + fname;
    const sums = update.shaCache[target];
    if (sums) sha = sums[fname] || '';
  } else if (repo.includes('releases/download')) {
    const ext = host.platform === 'windows' ? '.exe' : '';
    url = repo.replace(/\/$/, '') + '/' + target + '/probe-' + (host.platform === 'windows' ? 'windows' : 'linux') + '-' + arch + ext;
    const sums = update.shaCache[target];
    if (sums) sha = sums['probe-' + (host.platform === 'windows' ? 'windows' : 'linux') + '-' + arch + ext] || '';
  } else if (update.urlTemplate) {
    url = update.urlTemplate.replace('{arch}', arch).replace('{ver}', target);
    const sums = update.shaCache[target];
    if (sums) sha = sums['probe-linux-' + arch] || '';
  }
  if (!url) return null;
  h.pending = { version: target, at: Date.now() };
  if (h.targetVersion === target) h.targetVersion = null; // one-shot
  return { cmd: 'update', version: target, url, sha256: sha };
}

// ---------- report handling ----------
function handleReport(req, res) {
  if (TOKEN && req.headers['x-token'] !== TOKEN) return json(res, 403, { error: 'forbidden' });
  readBody(req, body => {
    let d;
    try { d = JSON.parse(body); } catch (_) { return json(res, 400, { error: 'bad json' }); }
    if (!d || !d.name) return json(res, 400, { error: 'missing name' });
    // Deleted hosts are answered with uninstall and never re-registered.
    if (removedNames.has(d.name)) return json(res, 200, { ok: true, cmd: { cmd: 'uninstall' } });
    d.time = Date.now();
    // Record the real source IP from the TCP connection (or proxy header).
    // This is the agent's actual public IP, independent of what it self-reports.
    const xff = req.headers['x-forwarded-for'];
    d.ip = (xff ? xff.split(',')[0].trim() : (req.socket.remoteAddress || ''))
      .replace(/^::ffff:/, '');
    lookupGeo(d.ip);
    let h = hosts.get(d.name);
    if (!h) { h = { latest: null, history: [], pending: null, uninstall: false }; hosts.set(d.name, h); }
    h.latest = d;
    h.history.push(d);
    if (h.history.length > KEEP) h.history.splice(0, h.history.length - KEEP);
    saveState();
    // One-shot uninstall command takes priority over update.
    const resp = { ok: true };
    if (h.uninstall) {
      h.uninstall = false;
      resp.cmd = { cmd: 'uninstall' };
      // Drop the host record right after queueing the uninstall command.
      hosts.delete(d.name);
      saveState(true);
    } else {
      const cmd = commandFor(h);
      if (cmd) resp.cmd = cmd;
    }
    json(res, 200, resp);
  });
}

function snapshot() {
  const now = Date.now();
  const list = [];
  for (const [name, h] of hosts) {
    if (!h.latest || h.uninstall || removedNames.has(name)) continue;
    const l = h.latest;
    list.push({
      name, online: now - l.time < 15000, time: l.time,
      host: l.host, ip: l.ip || '', geo: geoCache[l.ip] || null, version: l.version || '', targetVersion: h.targetVersion || '', arch: l.arch, platform: l.platform,
      cpu: l.cpu, mem: l.mem, disk: l.disk, net: l.net, cpus: l.cpus,
      load: l.load, uptime: l.uptime,
      history: h.history.map(x => ({ t: x.time, cpu: x.cpu, m: x.mem && x.mem.percent })),
    });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  return {
    now, hosts: list,
    update: {
      version: update.version, armed: update.armed,
      urlTemplate: update.urlTemplate, sumsTemplate: update.sumsTemplate,
      hasSums: !!update.shaCache[update.version],
      perArch: update.perArch,
    },
  };
}

// ---------- API ----------
function handleApi(req, res, u) {
  if (u.pathname === '/api/data') return json(res, 200, snapshot());

  // Delete a host: mark for self-uninstall (agent removes its own hidden files
  // and service on next report) and drop the record immediately.
  if (u.pathname === '/api/host' && req.method === 'DELETE') {
    if (!isAdmin(req)) return json(res, 403, { error: 'admin token required' });
    const name = (u.searchParams.get('name') || '').trim();
    if (!name) return json(res, 400, { error: 'missing name' });
    const h = hosts.get(name);
    if (!h) return json(res, 404, { error: 'host not found' });
    // Keep a tombstone record with uninstall flag so the next report delivers
    // the uninstall command; it is hidden from the UI and pruned afterwards.
    h.uninstall = true;
    removedNames.add(name);
    hosts.delete(name);
    saveState(true);
    return json(res, 200, { ok: true, deleted: name, uninstallQueued: true });
  }

  // Auto-generate the agent install command from the ACTUAL request host/port.
  // So whatever address the operator used to reach the console is exactly what
  // gets baked into the agent — no manual IP/port/token stitching.
  if (u.pathname === '/api/bootstrap') {
    const name = (u.searchParams.get('name') || '').trim() || 'my-server';
    const os = (u.searchParams.get('os') || 'linux').toLowerCase() === 'windows' ? 'windows' : 'linux';
    const hostHdr = req.headers['host'] || ('127.0.0.1:' + PORT);
    // Derive the hub base URL from the Host header the browser actually used.
    const fwdProto = req.headers['x-forwarded-proto'];
    const proto = fwdProto ? fwdProto.split(',')[0] : 'http';
    const hubBase = proto + '://' + hostHdr;
    // Remember this reachable base so remote updates can be served by this hub
    // (agents may not be able to reach GitHub).
    if (hubBase && update.publicBase !== hubBase) { update.publicBase = hubBase; saveState(); }
    // Download strategy: by default serve everything from THIS hub (/dl/) so
    // agents never need to reach GitHub. Pass ?source=github to use releases.
    const source = (u.searchParams.get('source') || 'hub').toLowerCase();
    const ver = (update.version || 'v2.0.0');
    const version = (u.searchParams.get('version') || ver).trim();
    const token = TOKEN || '';
    const tokenB64 = token ? Buffer.from(token, 'utf8').toString('base64') : '';
    const githubRepo = (update.repoBase || 'https://github.com/songyouxi/tinyprobe/releases/download').replace(/\/$/, '');
    const repo = source === 'github' ? githubRepo : hubBase + '/dl';
    const installUrl = source === 'github'
      ? githubRepo.replace(/\/releases\/download.*$/, '') + '/raw/main/install.' + (os === 'windows' ? 'ps1' : 'sh')
      : hubBase + '/dl/install.' + (os === 'windows' ? 'ps1' : 'sh');
    const dlVersion = source === 'hub' ? 'latest' : version;
    let command;
    if (os === 'windows') {
      const setEnv = [
        '$env:HUB=' + JSON.stringify(hubBase),
        '$env:NAME=' + JSON.stringify(name),
        tokenB64 ? '$env:TOKEN_B64=' + JSON.stringify(tokenB64) : '',
        '$env:VERSION=' + JSON.stringify(dlVersion),
        '$env:REPO=' + JSON.stringify(repo),
      ].filter(Boolean).join('; ');
      command = setEnv + '; irm ' + installUrl + ' | iex';
    } else {
      const env = [
        'HUB=' + hubBase,
        'NAME=' + name,
        tokenB64 ? 'TOKEN_B64=' + tokenB64 : '',
        'VERSION=' + dlVersion,
        'REPO=' + repo,
      ].filter(Boolean).join(' ');
      command = 'curl -fsSL ' + installUrl + ' | ' + env + ' bash';
    }
    return json(res, 200, {
      command, hubBase, name, os, version, repo, source,
      token, hasToken: !!token, installUrl,
    });
  }

  if (u.pathname === '/api/update/config' && req.method === 'GET') {
    if (!isAdmin(req)) return json(res, 403, { error: 'admin token required' });
    return json(res, 200, update);
  }
  if (u.pathname === '/api/update/config' && req.method === 'POST') {
    if (!isAdmin(req)) return json(res, 403, { error: 'admin token required' });
    return readBody(req, body => {
      let cfg;
      try { cfg = JSON.parse(body); } catch (_) { return json(res, 400, { error: 'bad json' }); }
      for (const k of ['version', 'urlTemplate', 'sumsTemplate', 'armed', 'perArch', 'publicBase']) {
        if (k in cfg) update[k] = cfg[k];
      }
      saveState(true);
      // pre-fetch sums for the new version
      if (update.version && !update.shaCache[update.version]) {
        refreshSums(() => {});
      }
      json(res, 200, { ok: true, update });
    });
  }
  if (u.pathname === '/api/update/refresh-sums' && req.method === 'POST') {
    if (!isAdmin(req)) return json(res, 403, { error: 'admin token required' });
    delete update.shaCache[update.version];
    return refreshSums((sums, err) => json(res, err ? 500 : 200, err ? { error: err } : { ok: true, sums }));
  }
  if (u.pathname === '/api/update/force' && req.method === 'POST') {
    if (!isAdmin(req)) return json(res, 403, { error: 'admin token required' });
    return readBody(req, body => {
      let d = {};
      try { d = JSON.parse(body || '{}'); } catch (_) {}
      const name = d.name;
      const h = hosts.get(name);
      if (!h || !h.latest) return json(res, 404, { error: 'host not found' });
      h.pending = null; // clear suppression so next report gets the command
      json(res, 200, { ok: true, queued: name });
    });
  }
  // List published GitHub Releases with their assets (for the version picker).
  if (u.pathname === '/api/releases' && req.method === 'GET') {
    return fetchReleases((list, err) => json(res, 200, {
      releases: list, repo: GITHUB_REPO, cached: !!err, error: err || undefined,
    }), u.searchParams.get('refresh') === '1');
  }
  // Set a per-host one-off target version (independent of global armed/version).
  if (u.pathname === '/api/update/host' && req.method === 'POST') {
    if (!isAdmin(req)) return json(res, 403, { error: 'admin token required' });
    return readBody(req, body => {
      let d = {};
      try { d = JSON.parse(body || '{}'); } catch (_) {}
      const name = (d.name || '').trim();
      const version = (d.version || '').trim();
      if (!name || !version) return json(res, 400, { error: 'name and version required' });
      const h = hosts.get(name);
      if (!h || !h.latest) return json(res, 404, { error: 'host not found' });
      const cur = h.latest.version || '';
      if (verKey(version) <= verKey(cur)) return json(res, 400, { error: '只能升级到更高版本 (当前 ' + cur + ')' });
      h.targetVersion = version;
      h.pending = null;
      // best-effort: prefetch SHA256SUMS for this version from GitHub
      if (!update.shaCache[version]) {
        const sumsUrl = 'https://github.com/' + GITHUB_REPO + '/releases/download/' + version + '/SHA256SUMS';
        fetchText(sumsUrl, (text, err) => { if (!err && text) update.shaCache[version] = parseSums(text); });
      }
      saveState();
      json(res, 200, { ok: true, name, version });
    });
  }
  // Clear geo cache and re-query all host IPs (picks up country-name rules).
  if (u.pathname === '/api/geo/refresh' && req.method === 'POST') {
    if (!isAdmin(req)) return json(res, 403, { error: 'admin token required' });
    for (const k of Object.keys(geoCache)) delete geoCache[k];
    for (const h of hosts.values()) if (h.latest && h.latest.ip) lookupGeo(h.latest.ip);
    return json(res, 200, { ok: true, queued: hosts.size });
  }
  return json(res, 404, { error: 'not found' });
}

// ---------- console UI ----------
const HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>tinyprobe 控制台</title><style>
/* tinyprobe console — Apple-inspired light dashboard (麦田风格) */
:root{color-scheme:light;--bg:#f5f5f7;--card:#fff;--bd:rgba(0,0,0,.07);--line2:rgba(0,0,0,.12);--fg:#1d1d1f;--mut:#6e6e73;--t3:#a1a1a6;--ok:#1f9d4c;--bad:#d70015;--acc:#0071e3;--warn:#c76a00;--good-bg:#e7f6ec;--info-bg:#e6f0fc;--warn-bg:#fff1dc;--crit-bg:#fde8ea;--input-bg:#f5f5f7;--input-fg:#1d1d1f;--r:20px;--shadow:0 1px 2px rgba(0,0,0,.04),0 6px 20px rgba(0,0,0,.06);--shadow-h:0 2px 6px rgba(0,0,0,.06),0 16px 36px rgba(0,0,0,.10)}
:root[data-theme="dark"]{color-scheme:dark;--bg:#0d1117;--card:#161b22;--bd:#30363d;--line2:#30363d;--fg:#e6edf3;--mut:#8b949e;--t3:#6e7681;--ok:#3fb950;--bad:#f85149;--acc:#58a6ff;--warn:#d29922;--good-bg:#12261a;--info-bg:#10243d;--warn-bg:#2b2110;--crit-bg:#2d1416;--input-bg:#0d1117;--input-fg:#e6edf3;--shadow:0 2px 12px rgba(0,0,0,.3);--shadow-h:0 8px 28px rgba(0,0,0,.45)}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:radial-gradient(70% 50% at 12% -8%,rgba(0,113,227,.10),transparent 70%),radial-gradient(60% 45% at 95% 0%,rgba(255,36,66,.06),transparent 70%),var(--bg);color:var(--fg);font:14px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI",sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
header{padding:18px 26px 10px;display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.logo{font-size:21px;font-weight:700;letter-spacing:.02em}.logo i{font-style:normal;color:var(--acc)}
.clock{font-size:26px;font-weight:300;letter-spacing:-.01em;margin-left:auto}.clock small{display:block;font-size:11px;font-weight:400;color:var(--t3);text-align:right}
.iconbtn{background:var(--card);border:1px solid var(--line2);border-radius:999px;color:var(--fg);padding:6px 14px;cursor:pointer;font-size:12px;font-weight:500;box-shadow:var(--shadow)}
.tabs{display:flex;gap:3px;margin:2px 26px 4px;padding:4px;border-radius:999px;background:rgba(0,0,0,.05);width:max-content;max-width:calc(100% - 52px);flex-wrap:wrap}
:root[data-theme="dark"] .tabs{background:rgba(255,255,255,.06)}
.tab{padding:7px 16px;cursor:pointer;color:var(--mut);border-radius:999px;font-size:13px;font-weight:500;white-space:nowrap;transition:.2s;text-decoration:none}
.tab:hover{color:var(--fg)}.tab.active{background:var(--card);color:var(--fg);font-weight:600;box-shadow:var(--shadow)}
.view{display:none;padding:10px 26px 30px}.view.active{display:block}
.wrap{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:16px}
.card{position:relative;background:var(--card);border-radius:var(--r);box-shadow:var(--shadow);padding:18px 18px 14px;transition:transform .2s,box-shadow .2s;overflow:hidden}
.card:hover{transform:translateY(-2px);box-shadow:var(--shadow-h)}.card.off{opacity:.55}
.card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--ok)}
.card.off::before{background:var(--t3)}
.top{display:flex;align-items:center;gap:9px;margin-bottom:14px;flex-wrap:wrap}
.nm{font-weight:650;font-size:16px;letter-spacing:-.01em}
.light{display:inline-flex;align-items:center;gap:6px;padding:3px 11px;border-radius:999px;background:var(--card);box-shadow:inset 0 0 0 1px var(--line2);font-size:11px;color:var(--mut)}
.light::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--t3)}
.light.ok::before{background:#30d158}.light.bad::before{background:#ff3b30}.light.bad{color:var(--bad)}
.badge{font-size:11px;padding:2px 9px;border-radius:999px;background:var(--info-bg);color:var(--acc)}
.badge.ver{background:var(--good-bg);color:var(--ok)}.badge.old{background:var(--warn-bg);color:var(--warn)}
.sub{color:var(--mut);font-size:11px;width:100%}
.flag{width:17px;height:12px;object-fit:cover;vertical-align:-2px;border-radius:2px;margin-right:4px;box-shadow:0 0 0 1px rgba(0,0,0,.1)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px 16px}
.metric{background:var(--bg);border-radius:13px;padding:9px 11px}
.k{color:var(--mut);font-size:11px}.v{font-weight:600;font-size:14px;font-variant-numeric:tabular-nums;margin-top:2px}
.bar{height:5px;border-radius:3px;background:rgba(0,0,0,.08);overflow:hidden;margin-top:6px}.bar>i{display:block;height:100%;background:var(--ok);border-radius:3px;transition:width .5s}
.bar.warn>i{background:var(--warn)}.bar.crit>i{background:var(--bad)}
svg{width:100%;height:44px;display:block;margin-top:12px}polyline{fill:none;stroke-width:1}.cpu{stroke:var(--acc)}.mem{stroke:var(--warn)}
.empty{color:var(--mut);padding:56px;text-align:center;grid-column:1/-1;font-size:14px}
.panel{background:var(--card);border-radius:var(--r);box-shadow:var(--shadow);padding:22px 24px;max-width:880px}
.panel h3{margin:0 0 6px;font-size:17px;font-weight:650}
.hint{color:var(--mut);font-size:12px;margin-top:6px;line-height:1.6}
.toast{position:fixed;right:24px;bottom:24px;background:var(--fg);color:var(--card);padding:11px 18px;border-radius:12px;font-size:13px;display:none;z-index:9;box-shadow:var(--shadow-h)}
code{background:rgba(0,0,0,.06);padding:1px 6px;border-radius:5px;font-size:12px}
:root[data-theme="dark"] code{background:rgba(255,255,255,.08)}
.tag{font-size:11px;color:var(--mut)}
.btn{background:var(--acc);color:#fff;border:0;border-radius:999px;padding:8px 18px;cursor:pointer;font-size:13px;font-weight:600}
.btn:hover{filter:brightness(1.08)}.btn.ghost{background:var(--bg);border:1px solid var(--line2);color:var(--fg)}.btn:disabled{opacity:.5;cursor:not-allowed}
.field{margin-bottom:16px}.field label{display:block;color:var(--mut);font-size:12px;margin-bottom:6px;font-weight:500}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
select,input[type=text],input[type=password],textarea{background:var(--input-bg);color:var(--input-fg);border:1px solid var(--line2);border-radius:10px;padding:9px 12px;font:13px -apple-system,"PingFang SC",sans-serif;outline:none}
textarea.cmdbox{width:100%;min-height:110px;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;resize:vertical}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:12px}th,td{text-align:left;padding:11px 12px;border-bottom:1px solid var(--line)}th{color:var(--mut);font-weight:500;font-size:12px}

</style></head><body>
<header>
 <div class="logo">tiny<i>probe</i> <span class="tag" style="font-size:11px">中控控制台</span></div>
 <button class="iconbtn" id="themeBtn" onclick="toggleTheme()">🌙 暗色</button>
 <a class="iconbtn" href="/screen" target="_blank">中控大屏 ↗</a>
 <div class="clock"><span id="clock">--:--:--</span><small id="meta">连接中…</small></div>
</header>
<div class="tabs"><div class="tab active" data-v="hosts">主机</div><div class="tab" data-v="install">接入主机</div><div class="tab" data-v="update">远程更新</div></div>
<div class="view active" id="v-hosts"><div class="wrap" id="wrap"></div></div>
<div class="view" id="v-install">
 <div class="panel">
  <h3 style="margin-top:0">一键接入新主机</h3>
  <div class="hint">控制台已根据你当前访问的地址自动填好 <code>HUB</code> / <code>TOKEN</code> / <code>VERSION</code> / <code>REPO</code>。只需填节点名，复制命令到目标服务器执行即可自动互通。</div>
  <div class="field" style="margin-top:14px"><label>节点名 NAME（每台唯一）</label><input type="text" id="i-name" placeholder="web-01"></div>
   <div class="field"><label>目标系统</label><div class="row"><label class="tag"><input type="radio" name="i-os" value="linux" checked onchange="genInstall()"> Linux</label><label class="tag"><input type="radio" name="i-os" value="windows" onchange="genInstall()"> Windows</label></div></div>
  <div class="field"><label>生成的安装命令（已按本控制台地址拼好）</label>
   <div style="display:flex;gap:8px;align-items:flex-start">
    <textarea id="i-cmd" readonly class="cmdbox" style="flex:1;min-height:96px"></textarea>
   </div>
  </div>
  <div class="row">
   <button class="btn" id="btn-copy">复制命令</button>
   <button class="btn ghost" id="btn-gen">重新生成</button>
  </div>
  <div id="i-info" class="hint" style="margin-top:12px"></div>
  <div class="hint" style="margin-top:10px">
   <b>前提条件：</b>GitHub Release <code>v2.0.0</code> 已发布（含 15 个架构二进制 + SHA256SUMS）。若还没发，先按 README 建 Release，否则脚本会下载 404。
  </div>
 </div>
</div>
<div class="view" id="v-update">
 <div class="panel">
  <h3 style="margin-top:0">全局自动更新</h3>
  <div class="hint">版本列表来自 GitHub Releases，选择后自动拼接下载地址与 SHA256，无需手填。开启后，所有版本不符的探针会在下次上报时自动更新到所选版本。</div>
  <div class="field" style="margin-top:14px"><label>目标版本（GitHub 已发布）</label>
   <div class="row"><select id="c-version" style="flex:1;background:var(--input-bg);color:var(--input-fg);border:1px solid var(--bd);border-radius:6px;padding:9px 10px"><option value="">加载中…</option></select><button class="btn ghost" onclick="loadReleases(true)">&#8635; 刷新版本</button></div>
  </div>
  <div class="field"><label>管理令牌 admin-token</label><input type="password" id="c-admin" placeholder="留空则用浏览器会话已有的值"></div>
  <div class="row">
   <label class="tag"><input type="checkbox" id="c-armed"> 启用全局自动更新 (armed)</label>
   <button class="btn" id="btn-save">保存并启用</button>
  </div>
  <div id="cfg-msg" class="hint" style="margin-top:10px"></div>
 </div>
 <div class="panel" style="margin-top:14px">
  <h3 style="margin-top:0">按主机单独更新</h3>
  <div class="hint">每台主机可独立选择目标版本，互不影响；点「更新」后该主机下次上报即收到指令（无需开启全局 armed）。</div>
  <div class="field" style="margin-top:10px;max-width:420px"><label>管理令牌（与全局共用，填一次即可）</label><input type="password" id="h-admin" placeholder="输入管理令牌" oninput="syncAdmin(this.value)"></div>
  <table style="margin-top:10px"><thead><tr><th>主机(IP)</th><th>国家</th><th>架构</th><th>当前版本</th><th>目标版本</th><th>操作</th></tr></thead><tbody id="up-body"></tbody></table>
 </div>
</div>
<div class="toast" id="toast"></div>
<script>
const H=(v)=>String(v==null?'':v).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function flagImg(h){const g=h.geo||{};const c=(g.code||'').toLowerCase();return /^[a-z]{2}$/.test(c)?'<img src="/dl/flags/'+c+'.png" alt="'+H(g.country||c)+'" class="flag">':'🌐';}
function countryLabel(h){const g=h.geo||{};return flagImg(h)+' '+H(g.country||'');}
function hostName(h){return H(h.ip||h.name);}
function toast(m){const t=document.getElementById('toast');t.textContent=m;t.style.display='block';setTimeout(()=>t.style.display='none',2500)}
function bar(v){const c=v>=85?'crit':v>=65?'warn':'';return '<div class="bar '+c+'"><i style="width:'+Math.max(0,Math.min(100,v||0))+'%"></i></div>'}
function human(b){if(b==null)return '-';const u=['B','K','M','G','T'];let i=0;while(b>=1024&&i<u.length-1){b/=1024;i++}return b.toFixed(i?1:0)+u[i]}
function spark(h){if(!h||!h.length)return '';const w=100,hh=46,n=h.length;const mk=k=>h.map((p,i)=>(i/(n-1||1)*w).toFixed(1)+','+(hh-(p[k]||0)/100*hh).toFixed(1)).join(' ');return '<svg viewBox="0 0 '+w+' '+hh+'" preserveAspectRatio="none"><polyline class="cpu" points="'+mk('cpu')+'"/><polyline class="mem" points="'+mk('m')+'"/></svg>'}
let adminToken=sessionStorage.getItem('tp-admin')||'';
function syncAdmin(v){v=(v||'').trim();adminToken=v;if(v)sessionStorage.setItem('tp-admin',v);else sessionStorage.removeItem('tp-admin');
 for(const id of ['c-admin','h-admin']){const el=document.getElementById(id);if(el&&el.value!==v)el.value=v}}
function cfgHeaders(){const a=document.getElementById('c-admin'),b=document.getElementById('h-admin');const v=(a&&a.value.trim())||(b&&b.value.trim())||adminToken;if(v&&v!==adminToken)syncAdmin(v);return v?{'X-Admin-Token':v}:{}}
async function load(){
 try{
  if(!window._tokenLoaded){window._tokenLoaded=true;fetch('/api/bootstrap?name=__ui__').then(r=>r.json()).then(j=>{if(j&&j.token&&!adminToken)syncAdmin(j.token)}).catch(()=>{});}
  const s=await(await fetch('/api/data',{cache:'no-store'})).json();
  document.getElementById('meta').textContent='主机 '+s.hosts.length+' · 目标版本 '+(s.update.version||'未设置')+' · '+new Date(s.now).toLocaleTimeString();
  const w=document.getElementById('wrap');
  if(!s.hosts.length){w.innerHTML='<div class="empty">等待探针上报… 服务器执行：<code>curl -fsSL 安装URL | bash</code></div>'}
  else w.innerHTML=s.hosts.map(h=>{
   const l=h.online?'<span class="light ok">在线</span>':'<span class="light bad">离线</span>';
   const vu=(s.update.version&&h.version&&h.version!==s.update.version)?'<span class="badge old">'+H(h.version)+'</span>':'<span class="badge ver">'+H(h.version||'?')+'</span>';
   const m=h.mem||{},d=h.disk||{},n=h.net||{};
   return '<div class="card '+(h.online?'':'off')+'"><div class="top"><span class="nm">'+hostName(h)+'</span>'+l+vu+'<button class="iconbtn" style="margin-left:auto;padding:3px 12px" onclick="deleteHost(\\''+encodeURIComponent(h.name)+'\\')">删除</button><span class="sub">'+countryLabel(h)+' · '+H(h.arch||'')+' · '+H(h.cpus||'')+' 核 · 运行 '+Math.floor((h.uptime||0)/86400)+'天'+Math.floor((h.uptime||0)%86400/3600)+'时</span></div>'
    +'<div class="grid"><div class="metric"><div class="k">CPU</div><div class="v">'+h.cpu+'%</div>'+bar(h.cpu)+'</div>'
    +'<div class="metric"><div class="k">内存</div><div class="v">'+m.percent+'% · '+human(m.used)+'/'+human(m.total)+'</div>'+bar(m.percent)+'</div>'
    +'<div class="metric"><div class="k">磁盘 '+H(d.path||'')+'</div><div class="v">'+d.percent+'% · '+human(d.used)+'/'+human(d.total)+'</div>'+bar(d.percent)+'</div>'
    +'<div class="metric"><div class="k">网络</div><div class="v">↓'+human(n.rx)+'/s ↑'+human(n.tx)+'/s</div></div></div>'+spark(h.history)+'</div>'
  }).join('');
  // Only rebuild the update table when its data actually changes; rebuilding
  // every 2s closes an open <select> dropdown. Skip entirely while a select is focused.
  const tableSig=JSON.stringify(s.hosts.map(h=>[h.name,h.version,h.targetVersion||'']))+'|'+releaseTags.join(',');
  const tbl=document.getElementById('up-body');
  const activeSel=document.activeElement&&document.activeElement.tagName==='SELECT';
  if(tbl && tableSig!==window._tableSig && !activeSel){
   window._tableSig=tableSig;
   tbl.innerHTML=s.hosts.map(h=>'<tr><td>'+hostName(h)+'</td><td>'+countryLabel(h)+'</td><td>'+H(h.arch)+'</td><td>'+H(h.version||'?')+(h.targetVersion?' <span class="badge old">→'+H(h.targetVersion)+'</span>':'')+'</td><td><select id="tv-'+H(h.name)+'" onchange="hostSel['+H(h.name)+']=this.value" style="background:var(--input-bg);color:var(--input-fg);border:1px solid var(--bd);border-radius:5px;padding:5px;font:12px monospace;max-width:140px">'+releaseOptions(h.name,h.version)+'</select></td><td><button class="btn ghost" onclick="updateHost(\\''+encodeURIComponent(h.name)+'\\')">更新</button></td></tr>').join('');
  }
 }catch(e){document.getElementById('meta').textContent='连接失败: '+e.message}
}
async function forceUpdate(name){try{const r=await fetch('/api/update/force',{method:'POST',headers:Object.assign({'Content-Type':'application/json'},cfgHeaders()),body:JSON.stringify({name:decodeURIComponent(name)})});const j=await r.json();toast(j.ok?'已排队: '+decodeURIComponent(name):(j.error||'失败'))}catch(e){toast('失败: '+e.message)}}
async function deleteHost(name){
 const nm=decodeURIComponent(name);
 if(!confirm('确定删除主机 '+nm+' ？\\n将下发卸载指令，agent 会自动删除自己的隐藏文件与服务。'))return;
 try{const r=await fetch('/api/host?name='+encodeURIComponent(nm),{method:'DELETE',headers:cfgHeaders()});const j=await r.json();toast(j.ok?'已删除: '+nm:(j.error||'失败'));load()}catch(e){toast('失败: '+e.message)}
}
document.querySelectorAll('div.tab').forEach(t=>t.onclick=()=>{document.querySelectorAll('div.tab').forEach(x=>x.classList.toggle('active',x===t));document.querySelectorAll('.view').forEach(v=>v.classList.toggle('active',v.id==='v-'+t.dataset.v));if(t.dataset.v==='update'){loadReleases();loadCfg()}if(t.dataset.v==='install')genInstall()});
async function genInstall(){
 const name=document.getElementById('i-name').value.trim()||'my-server';
  const osEl=document.querySelector('input[name="i-os"]:checked');
  const os=osEl?osEl.value:'linux';
 try{
  const r=await fetch('/api/bootstrap?name='+encodeURIComponent(name)+'&os='+os);
  const j=await r.json();
  document.getElementById('i-cmd').value=j.command||'';
  document.getElementById('i-info').innerHTML='目标系统 <b>'+H(os)+'</b> · 控制端 <b>'+H(j.hubBase)+'</b> · 版本 <b>'+H(j.version)+'</b> · 令牌 <b>'+(j.hasToken?'已自动填入':'未启用')+'</b><br>命令里的 <code>HUB</code> 就是你访问本控制台的地址，无需再手改。';
 }catch(e){document.getElementById('i-info').textContent='生成失败: '+e.message}
}
document.getElementById('btn-gen').onclick=genInstall;
document.getElementById('i-name').addEventListener('input',()=>{clearTimeout(window._gi);window._gi=setTimeout(genInstall,300)});
document.getElementById('btn-copy').onclick=async()=>{
 const txt=document.getElementById('i-cmd').value;if(!txt){toast('请先生成命令');return}
 try{await navigator.clipboard.writeText(txt);toast('命令已复制')}catch(e){
  const ta=document.getElementById('i-cmd');ta.select();document.execCommand('copy');toast('命令已复制');
 }
};
let releaseTags=[];
const hostSel={}; // remember per-host dropdown choice across 2s re-renders
function verKey(v){const p=String(v||'').replace(/^v/,'').split('.');return (parseInt(p[0])||0)*1000000+(parseInt(p[1])||0)*1000+(parseInt(p[2])||0)}
function isUpgrade(cur,target){return verKey(target)>verKey(cur)}
function releaseOptions(name,cur){
 const chosen=hostSel[name]||'';
 const ck=verKey(cur);
 // sort releases newest first
 const tags=releaseTags.slice().sort((a,b)=>verKey(b)-verKey(a));
 if(!tags.length)return '<option value="">'+H(cur||'-')+'</option>';
 const opts=tags.map(v=>{
  const k=verKey(v);
  const up=k>ck, same=k===ck, down=k<ck;
  let label=H(v);
  if(same)label+=' (当前版本)';
  else if(down)label+=' (降级)';
  const dis=(down||same)?' disabled':'';
  const sel=same?' selected':'';
  return '<option value="'+H(v)+'"'+dis+sel+'>'+label+'</option>';
 }).join('');
 return opts;
}
async function loadReleases(force){
 try{const r=await fetch('/api/releases'+(force?'?refresh=1':''));const j=await r.json();releaseTags=(j.releases||[]).map(x=>x.tag).filter(Boolean);
  const sel=document.getElementById('c-version');const cfg=await(await fetch('/api/update/config',{headers:cfgHeaders()})).json().catch(()=>({}));
  sel.innerHTML='<option value="">-- 不自动更新 --</option>'+releaseTags.map(v=>'<option value="'+H(v)+'"'+(v===(cfg.version||'')?' selected':'')+'>'+H(v)+'</option>').join('');
  if(force)toast('版本列表已刷新 ('+releaseTags.length+')');
 }catch(e){const sel=document.getElementById('c-version');if(sel)sel.innerHTML='<option value="">加载失败，点刷新重试</option>'}
}
async function loadCfg(){try{const r=await fetch('/api/update/config',{headers:cfgHeaders()});if(!r.ok){document.getElementById('cfg-msg').textContent='需要管理令牌';return}const c=await r.json();const sel=document.getElementById('c-version');if(sel)sel.value=c.version||'';document.getElementById('c-armed').checked=!!c.armed;document.getElementById('i-info')&&0}catch(e){document.getElementById('cfg-msg').textContent=e.message}}
document.getElementById('btn-save').onclick=async()=>{
 const t=document.getElementById('c-admin').value.trim();if(t){adminToken=t;sessionStorage.setItem('tp-admin',t)}
 const v=document.getElementById('c-version').value.trim();
 const cfg={version:v,armed:document.getElementById('c-armed').checked,urlTemplate:'https://github.com/'+'songyouxi/tinyprobe/releases/download/{ver}/probe-linux-{arch}',sumsTemplate:'https://github.com/songyouxi/tinyprobe/releases/download/{ver}/SHA256SUMS'};
 try{const r=await fetch('/api/update/config',{method:'POST',headers:Object.assign({'Content-Type':'application/json'},cfgHeaders()),body:JSON.stringify(cfg)});const j=await r.json();toast(j.ok?'已保存':'失败');document.getElementById('cfg-msg').textContent=j.ok?('目标 '+v+', armed='+cfg.armed):(j.error||'')}catch(e){toast('失败: '+e.message)}
};
async function updateHost(name){
 const nm=decodeURIComponent(name);const sel=document.getElementById('tv-'+nm);const v=sel&&sel.value;
 if(!v){toast('请先选择目标版本');return}
 try{const r=await fetch('/api/update/host',{method:'POST',headers:Object.assign({'Content-Type':'application/json'},cfgHeaders()),body:JSON.stringify({name:nm,version:v})});const j=await r.json();toast(j.ok?(nm+' → '+v):(j.error||'失败'));load()}catch(e){toast('失败: '+e.message)}
}
(function(){const h=(location.hash||'').replace('#','');if(h==='install'||h==='update'){const t=Array.from(document.querySelectorAll('div.tab')).find(x=>x.dataset.v===h);if(t)t.click()}})();
function tickClock(){const d=new Date(),e=document.getElementById('clock');if(e)e.textContent=d.toLocaleTimeString('zh-CN',{hour12:false})}
setInterval(tickClock,1000);tickClock();
function applyTheme(t){document.documentElement.setAttribute('data-theme',t);const b=document.getElementById('themeBtn');if(b)b.textContent=t==='light'?'☀️ 亮色':'🌙 暗色'}
function toggleTheme(){const cur=document.documentElement.getAttribute('data-theme')||'dark';const next=cur==='light'?'dark':'light';localStorage.setItem('tp-theme',next);applyTheme(next)}
applyTheme(localStorage.getItem('tp-theme')||'light');
if(adminToken){const a=document.getElementById('c-admin'),b=document.getElementById('h-admin');if(a)a.value=adminToken;if(b)b.value=adminToken}
load();setInterval(load,2000);
</script></body></html>`;

// ------------------------------- BIG SCREEN -------------------------------
const SCREEN_HTML = String.raw`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>tinyprobe · 中控大屏</title><style>
/* tinyprobe big screen — Apple-inspired light dashboard (麦田风格) */
:root{color-scheme:light;--bg:#f5f5f7;--panel:#fff;--bd:rgba(0,0,0,.07);--line2:rgba(0,0,0,.12);--fg:#1d1d1f;--mut:#6e6e73;--t3:#a1a1a6;--cyan:#0071e3;--blue:#0a66d1;--grn:#1f9d4c;--org:#c76a00;--red:#d70015;--grid:rgba(0,113,227,.05);--shadow:0 1px 2px rgba(0,0,0,.04),0 6px 20px rgba(0,0,0,.06);--r:20px}
:root[data-theme="dark"]{color-scheme:dark;--bg:#0d1117;--panel:#161b22;--bd:#30363d;--line2:#30363d;--fg:#e6edf3;--mut:#8b949e;--t3:#6e7681;--cyan:#58a6ff;--blue:#2f8fff;--grn:#3fb950;--org:#d29922;--red:#f85149;--grid:rgba(47,143,255,.04);--shadow:0 2px 12px rgba(0,0,0,.3)}
*{box-sizing:border-box;margin:0;padding:0}
body{background:radial-gradient(70% 50% at 12% -8%,rgba(0,113,227,.10),transparent 70%),radial-gradient(60% 45% at 95% 0%,rgba(255,36,66,.06),transparent 70%),var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI",sans-serif;height:100vh;overflow:hidden;display:flex;flex-direction:column;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
.head{flex:0 0 72px;display:flex;align-items:center;justify-content:center;position:relative;border-bottom:1px solid var(--bd)}
.head h1{font-size:24px;letter-spacing:.02em;font-weight:700}.head h1 i{font-style:normal;color:var(--cyan)}
.head .en{position:absolute;top:46px;font-size:10px;letter-spacing:3px;color:var(--t3)}
.head .clock{position:absolute;right:26px;text-align:right;font-size:28px;font-weight:300;color:var(--fg)}
.head .clock small{display:block;font-size:11px;color:var(--mut)}.flag{width:17px;height:12px;object-fit:cover;vertical-align:-2px;border-radius:2px;margin-right:4px;box-shadow:0 0 0 1px rgba(0,0,0,.1)}
.theme-btn{position:absolute;right:190px;top:22px;background:var(--panel);border:1px solid var(--line2);color:var(--fg);border-radius:999px;padding:6px 14px;cursor:pointer;font-size:12px;box-shadow:var(--shadow)}
.theme-btn:hover{border-color:var(--cyan)}
.head .link{position:absolute;left:26px;font-size:12px;color:var(--mut)}.head .link a{color:var(--cyan);text-decoration:none;font-weight:500}
.grid{flex:1;display:grid;grid-template-columns:300px 1fr 300px;grid-template-rows:1fr 240px;gap:16px;padding:16px 20px;min-height:0}
.panel{background:var(--panel);border-radius:var(--r);box-shadow:var(--shadow);position:relative;padding:16px 18px;overflow:hidden}
.ttl{font-size:13px;color:var(--fg);font-weight:650;margin-bottom:12px;padding-left:11px;border-left:3px solid var(--cyan)}
.ttl small{float:right;color:var(--mut);font-size:11px;font-weight:400}
/* KPI */
.kpis{grid-column:2;grid-row:1;display:grid;grid-template-columns:repeat(4,1fr);grid-template-rows:110px 1fr;gap:16px;min-height:0}
.kpi{display:flex;flex-direction:column;align-items:center;justify-content:center;background:var(--panel);border-radius:var(--r);box-shadow:var(--shadow);position:relative}
.kpi .num{font-size:46px;font-weight:650;font-variant-numeric:tabular-nums;line-height:1;color:var(--cyan)}
.kpi .lbl{font-size:12px;color:var(--mut);margin-top:10px}
.kpi .unit{font-size:15px;color:var(--mut);margin-left:2px}
.chart{grid-column:2;grid-row:2;display:grid;grid-template-columns:1fr 1fr;gap:16px;min-height:0}
.chart .panel{display:flex;flex-direction:column}
.chart svg{width:100%;height:100%;flex:1}
/* left / right */
.left{grid-column:1;grid-row:1/3;display:flex;flex-direction:column;gap:16px;min-height:0}
.right{grid-column:3;grid-row:1/3;display:flex;flex-direction:column;gap:16px;min-height:0}
.donut-wrap{display:flex;align-items:center;gap:10px;flex:1}
.donut{width:118px;height:118px;flex:0 0 118px}
.legend{flex:1;font-size:12px}.legend div{display:flex;justify-content:space-between;padding:4px 0;color:var(--mut)}
.legend b{color:var(--fg);font-variant-numeric:tabular-nums}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
.bars{flex:1;display:flex;flex-direction:column;justify-content:space-around}
.brow{font-size:11px}.brow .t{display:flex;justify-content:space-between;color:var(--mut);margin-bottom:4px}
.btrack{height:7px;background:rgba(0,0,0,.08);border-radius:4px;overflow:hidden}.bfill{height:100%;border-radius:4px;transition:width .6s}
.alerts{flex:1;overflow:hidden;font-size:12px}.alert{padding:8px 10px;margin-bottom:7px;border-left:3px solid var(--org);background:var(--warn-bg,#fff1dc);border-radius:9px;color:var(--fg)}
.alert.crit{border-color:var(--red);background:var(--crit-bg,#fde8ea)}
.alert .tm{color:var(--mut);font-size:10px;margin-right:6px}
.ok-empty{color:var(--grn);font-size:12px;text-align:center;padding:20px 0}
.rank{flex:1;overflow:hidden;font-size:12px}.rk{display:flex;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid var(--bd)}
.rk .n{width:18px;color:var(--t3);text-align:center}.rk .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rk .mini{width:70px;height:6px;background:rgba(0,0,0,.08);border-radius:3px;overflow:hidden}.rk .mini i{display:block;height:100%}.rk .v{width:40px;text-align:right;font-variant-numeric:tabular-nums;color:var(--cyan)}
.matrix{grid-column:2;grid-row:1;display:none}
.archbar{display:flex;flex-wrap:wrap;gap:7px}.ach{font-size:11px;padding:4px 10px;border:1px solid var(--line2);border-radius:999px;color:var(--mut)}.ach b{color:var(--cyan);margin-left:5px}

</style></head><body>
<div class="head">
 <div class="link">控制台 <a href="/">/ 返回</a> · <a href="/#install">/ 接入命令</a></div>
 <button class="theme-btn" id="themeBtn" onclick="toggleTheme()">🌙 暗色</button>
 <h1>tiny<i>probe</i> 服务器监控中心</h1><div class="en">GLOBAL INFRASTRUCTURE MONITORING CENTER</div>
 <div class="clock"><span id="clock">--:--:--</span><small id="date">----</small></div>
</div>
<div class="grid">
 <!-- LEFT -->
 <div class="left">
  <div class="panel" style="flex:0 0 190px"><div class="ttl">在线状态 <small id="onlint">ONLINE / TOTAL</small></div><div class="donut-wrap"><svg class="donut" viewBox="0 0 42 42"><circle cx="21" cy="21" r="15.9" fill="none" stroke="#0c1e33" stroke-width="4"></circle><circle id="donutArc" cx="21" cy="21" r="15.9" fill="none" stroke="#00e59a" stroke-width="4" stroke-dasharray="0 100" stroke-linecap="round" transform="rotate(-90 21 21)"></circle></svg><div class="legend" id="onlLegend"></div></div></div>
  <div class="panel" style="flex:0 0 200px"><div class="ttl">集群资源 <small>CLUSTER LOAD</small></div><div class="bars" id="resBars"></div></div>
  <div class="panel" style="flex:1"><div class="ttl">架构分布 <small>ARCH</small></div><div class="archbar" id="archBar"></div></div>
 </div>
 <!-- CENTER -->
 <div class="kpis">
  <div class="kpi" style="color:var(--cyan)"><div class="num" id="kHosts">0</div><div class="lbl">主机总数 HOSTS</div></div>
  <div class="kpi" style="color:var(--grn)"><div class="num" id="kOnline">0</div><div class="lbl">在线节点 ONLINE</div></div>
  <div class="kpi" style="color:var(--org)"><div class="num" id="kCpu">0<span class="unit">%</span></div><div class="lbl">平均 CPU</div></div>
  <div class="kpi" style="color:var(--blue)"><div class="num" id="kMem">0<span class="unit">%</span></div><div class="lbl">平均内存</div></div>
  <div class="chart" style="grid-column:1/5;grid-row:2">
   <div class="panel"><div class="ttl">CPU 使用趋势 <small>ALL NODES AVG</small></div><svg id="cpuChart" viewBox="0 0 100 40" preserveAspectRatio="none"></svg></div>
   <div class="panel"><div class="ttl">内存使用趋势 <small>ALL NODES AVG</small></div><svg id="memChart" viewBox="0 0 100 40" preserveAspectRatio="none"></svg></div>
  </div>
 </div>
 <!-- RIGHT -->
 <div class="right">
  <div class="panel" style="flex:0 0 230px"><div class="ttl">实时告警 <small id="alertCount">0</small></div><div class="alerts" id="alerts"></div></div>
  <div class="panel" style="flex:1"><div class="ttl">CPU 负载 TOP <small>TOP NODES</small></div><div class="rank" id="rank"></div></div>
 </div>
</div>
<script>
const H=v=>String(v==null?'':v).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const flagImg=h=>{const g=h.geo||h||{};const c=(g.code||'').toLowerCase();return /^[a-z]{2}$/.test(c)?'<img src="/dl/flags/'+c+'.png" alt="'+H(g.country||c)+'" class="flag">':'🌐';};
const countryLabel=g=>flagImg(g)+' '+H((g&&g.country)||'');
const hostName=h=>H(h.ip||h.name);
const geoFlag=h=>{const base=H(h.ip||h.name);return flagImg(h)+' '+base;};
const human=b=>{if(b==null)return '-';const u=['B','K','M','G','T'];let i=0;while(b>=1024&&i<u.length-1){b/=1024;i++}return b.toFixed(i?1:0)+u[i]};
const cls=v=>v>=85?'#ff4d5e':v>=65?'#ffb020':'#00e59a';
function tickClock(){const d=new Date();document.getElementById('clock').textContent=d.toLocaleTimeString('zh-CN',{hour12:false});document.getElementById('date').textContent=d.toLocaleDateString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',weekday:'long'})}
setInterval(tickClock,1000);tickClock();
function line(svgId,vals,color){const el=document.getElementById(svgId);if(!vals.length){el.innerHTML='';return}const n=vals.length,w=100,h=40;const pts=vals.map((v,i)=>(i/(n-1||1)*w).toFixed(2)+','+(h-Math.min(100,v)/100*h).toFixed(2)).join(' ');const area='0,'+h+' '+pts+' '+w+','+h;el.innerHTML='<defs><linearGradient id="g'+svgId+'" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="'+color+'" stop-opacity=".35"/><stop offset="1" stop-color="'+color+'" stop-opacity="0"/></linearGradient></defs><polygon points="'+area+'" fill="url(#g'+svgId+')"/><polyline points="'+pts+'" fill="none" stroke="'+color+'" stroke-width="0.8"/>';}
function load(){
 try{fetch('/api/data',{cache:'no-store'}).then(r=>r.json()).then(s=>render(s)).catch(e=>{}) }catch(e){}
}
let cpuTrend=[],memTrend=[];
function render(s){
 const hs=s.hosts||[],total=hs.length,onl=hs.filter(h=>h.online).length;
 document.getElementById('kHosts').textContent=total;
 document.getElementById('kOnline').textContent=onl;
 const avg=(key)=>total?hs.reduce((a,h)=>a+(Number(h[key])||0),0)/total:0;
 const ac=avg('cpu'),am=hs.length?hs.reduce((a,h)=>a+(h.mem?.percent||0),0)/hs.length:0;
 document.getElementById('kCpu').innerHTML=ac.toFixed(1)+'<span class="unit">%</span>';
 document.getElementById('kMem').innerHTML=am.toFixed(1)+'<span class="unit">%</span>';
 // donut
 const pct=total?onl/total*100:0;document.getElementById('donutArc').setAttribute('stroke-dasharray',pct.toFixed(1)+' '+(100-pct).toFixed(1));
 document.getElementById('onlint').textContent=onl+' / '+total;
 document.getElementById('onlLegend').innerHTML='<div><span><i class="dot" style="background:#00e59a"></i>在线</span><b>'+onl+'</b></div><div><span><i class="dot" style="background:#ff4d5e"></i>离线</span><b>'+(total-onl)+'</b></div><div><span><i class="dot" style="background:#2f8fff"></i>在线率</span><b>'+pct.toFixed(0)+'%</b></div>';
 // cluster resources bars
 const sum=(f)=>hs.reduce((a,h)=>a+(f(h)||0),0);
 const memP=hs.length?hs.reduce((a,h)=>a+(h.mem?.percent||0),0)/hs.length:0;
 const diskP=hs.length?hs.reduce((a,h)=>a+(h.disk?.percent||0),0)/hs.length:0;
 const netRx=hs.reduce((a,h)=>a+(h.net?.rx||0),0),netTx=hs.reduce((a,h)=>a+(h.net?.tx||0),0);
 document.getElementById('resBars').innerHTML=[['CPU 平均',ac,'#00e5ff',ac.toFixed(1)+'%'],['内存平均',memP,'#2f8fff',memP.toFixed(1)+'%'],['磁盘平均',diskP,'#ffb020',diskP.toFixed(1)+'%'],['网络下行',Math.min(100,netRx/1e7*100),'#00e59a',human(netRx)+'/s'],['网络上行',Math.min(100,netTx/1e7*100),'#8b7cff',human(netTx)+'/s']].map(x=>'<div class="brow"><div class="t"><span>'+x[0]+'</span><span>'+x[3]+'</span></div><div class="btrack"><div class="bfill" style="width:'+Math.min(100,Math.max(0,x[1]))+'%;background:'+x[2]+'"></div></div></div>').join('');
 // arch distribution
 const ac2={};hs.forEach(h=>{const a=h.arch||'?';ac2[a]=(ac2[a]||0)+1});
 document.getElementById('archBar').innerHTML=Object.entries(ac2).sort((a,b)=>b[1]-a[1]).map(([k,v])=>'<span class="ach">'+H(k)+'<b>'+v+'</b></span>').join('')||'<span class="ach">无数据</span>';
 // trends
 cpuTrend.push(ac);memTrend.push(am);if(cpuTrend.length>60)cpuTrend.shift();if(memTrend.length>60)memTrend.shift();
 line('cpuChart',cpuTrend,'#00e5ff');line('memChart',memTrend,'#2f8fff');
 // alerts
 const al=[];hs.forEach(h=>{const m=h.mem?.percent||0,d=h.disk?.percent||0;
  if(!h.online)al.push({c:1,t:geoFlag(h)+' 节点离线'});
  if(m>=85)al.push({c:1,t:geoFlag(h)+' 内存 '+m.toFixed(0)+'%'});
  else if(m>=70)al.push({c:0,t:geoFlag(h)+' 内存偏高 '+m.toFixed(0)+'%'});
  if(d>=85)al.push({c:1,t:geoFlag(h)+' 磁盘 '+d.toFixed(0)+'%'});
  else if(d>=70)al.push({c:0,t:geoFlag(h)+' 磁盘偏高 '+d.toFixed(0)+'%'});
  if(h.cpu>=85)al.push({c:1,t:geoFlag(h)+' CPU '+h.cpu+'%'});
 });
 document.getElementById('alertCount').textContent=al.length+' 条';
 document.getElementById('alerts').innerHTML=al.length?al.slice(0,8).map(a=>'<div class="alert '+(a.c?'crit':'')+'"><span class="tm">'+new Date().toLocaleTimeString('zh-CN',{hour12:false}).slice(0,5)+'</span>'+a.t+'</div>').join(''):'<div class="ok-empty">✓ 一切正常，无告警</div>';
 // rank top cpu
 const top=[...hs].sort((a,b)=>(b.cpu||0)-(a.cpu||0)).slice(0,8);
 document.getElementById('rank').innerHTML=top.map((h,i)=>'<div class="rk"><span class="n">'+(i+1)+'</span><span class="nm">'+geoFlag(h)+'</span><span class="mini"><i style="width:'+(h.cpu||0)+'%;background:'+cls(h.cpu)+'"></i></span><span class="v">'+(h.cpu||0)+'%</span></div>').join('')||'<span class="ach">无数据</span>';
}
function applyTheme(t){document.documentElement.setAttribute('data-theme',t);const b=document.getElementById('themeBtn');if(b)b.textContent=t==='light'?'☀️ 亮色':'🌙 暗色'}
function toggleTheme(){const cur=document.documentElement.getAttribute('data-theme')||'dark';const next=cur==='light'?'dark':'light';localStorage.setItem('tp-theme',next);applyTheme(next)}
applyTheme(localStorage.getItem('tp-theme')||'light');
load();setInterval(load,2000);
</script></body></html>`;

const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch (_) { res.writeHead(400); return res.end('bad url'); }
  if (req.method === 'POST' && u.pathname === '/report') return handleReport(req, res);
  if (u.pathname.startsWith('/api/')) return handleApi(req, res, u);
  if (u.pathname === '/' || u.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(HTML);
  }
  if (u.pathname === '/screen') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(SCREEN_HTML);
  }
  // Self-hosted flag images: /dl/flags/{code}.png
  const fm = u.pathname.match(/^\/dl\/flags\/([a-z]{2})\.png$/i);
  if (fm) {
    const file = path.join(FLAGS_DIR, fm[1].toLowerCase() + '.png');
    fs.readFile(file, (err, data) => {
      if (err) {
        // Try to fetch on demand, respond 202 so the browser retries on next poll.
        ensureFlag(fm[1]);
        res.writeHead(404); return res.end('not found');
      }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public,max-age=86400' });
      res.end(data);
    });
    return;
  }
  // Self-hosted download source: serve installers + binaries so agents never
  // need to reach GitHub. Whitelist filenames to prevent path traversal.
  if (u.pathname.startsWith('/dl/')) {
    // Optional version segment is ignored: /dl/v2.0.0/probe-linux-amd64
    // resolves to the current dist file, enabling self-hosted remote updates.
    let name = u.pathname.slice(4).replace(/^\//, '');
    const vm = name.match(/^v?[\d.]+\/(.+)$/);
    if (vm) name = vm[1];
    name = name.replace(/^\//, '');
    const allowed = /^(install\.sh|install\.ps1|SHA256SUMS|probe-(linux|windows)-[a-z0-9]+(\.exe)?)$/.test(name);
    if (!allowed) { res.writeHead(404); return res.end('not found'); }
    const dlDir = env.TP_DL_DIR || path.join(__dirname, 'dist');
    const isInstaller = name === 'install.sh' || name === 'install.ps1';
    const target = isInstaller ? path.join(path.dirname(dlDir), name) : path.join(dlDir, name);
    fs.readFile(target, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      const ct = name.endsWith('.sh') || name.endsWith('.ps1') ? 'text/plain; charset=utf-8'
        : name === 'SHA256SUMS' ? 'text/plain; charset=utf-8' : 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': ct, 'Content-Length': data.length });
      res.end(data);
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});

server.listen(PORT, () => {
  console.log(`tinyprobe hub on http://0.0.0.0:${PORT}`);
  console.log(`console:  http://127.0.0.1:${PORT}`);
  console.log(`screen:   http://127.0.0.1:${PORT}/screen`);
  console.log(`state:    ${STATE_FILE}`);
  console.log(`admin:    ${ADMIN_TOKEN ? 'token set' : 'no token'}`);
});
