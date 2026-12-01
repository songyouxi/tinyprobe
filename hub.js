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
// Source IP -> canonical node name. Used so an agent reporting a placeholder
// name is keyed by its real IP (stable identity without operator typing NAME).
const ipToName = new Map();
// Old node name -> new node name after an operator rename. Reports that still
// carry the old name are folded into the SAME host record (alias lookup), so a
// rename never forks a duplicate node or loses history/pending state. This is
// more reliable than IP alone (an agent may legitimately change egress IP).
const renamedAliases = new Map();

// A name the agent self-reports that carries no operator intent. Such reports
// are re-keyed to the agent's real source IP so the node shows a meaningful,
// stable identity without the operator having to type a NAME.
function isPlaceholderName(n) {
  const s = String(n || '').trim().toLowerCase();
  return !s || s === 'my-server' || s === 'my_server' || s === '__ui__' || s === 'hostname';
}

// ---------- update config (persisted) ----------
const defaultUpdate = {
  version: '',                       // desired version, e.g. v1.1.0; empty = no updates
  urlTemplate: '',                   // e.g. https://raw.githubusercontent.com/OWNER/REPO/main/dist/probe-linux-{arch}
  sumsTemplate: '',                  // e.g. https://raw.githubusercontent.com/OWNER/REPO/main/dist/SHA256SUMS
  armed: false,                      // master switch: only when true are commands issued
  perArch: {},                       // { "amd64": {"version":"v1.1.0","url":"...","sha256":"..."} } manual override
  shaCache: {},                      // version -> { arch: sha }
  publicBase: '',                    // hub's own reachable base URL (set by bootstrap), for self-hosted updates
  localSums: {},                     // version -> { fname: sha } from hub's own dist/SHA256SUMS (self-hosted truth)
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
    if (s && s.ipToName) for (const [ip, name] of Object.entries(s.ipToName)) ipToName.set(ip, name);
    if (s && s.renamedAliases) for (const [old, neu] of Object.entries(s.renamedAliases)) renamedAliases.set(old, neu);
    // Back-compat: older state never persisted ipToName; rebuild it from each
    // host's last known source IP so placeholder dedup keeps working after upgrade.
    for (const [name, h] of hosts) {
      const ip = h.latest && h.latest.ip;
      if (ip && !ipToName.has(ip)) ipToName.set(ip, name);
    }
  } catch (_) { /* fresh state */ }
}
const update = Object.assign({}, defaultUpdate);
loadState();

// Load the hub's OWN dist/SHA256SUMS. For self-hosted /dl/ updates this is the
// authoritative hash: it matches the exact bytes the agent downloads from us,
// unlike GitHub's SHA256SUMS which may describe a different build. /dl/ ignores
// the version path segment and always serves the current dist, so one hash set
// applies to every version we hand out from /dl/.
const LOCAL_SUMS_KEY = '__local__';
function loadLocalSums() {
  try {
    const dlDir = env.TP_DL_DIR || path.join(__dirname, 'dist');
    const text = fs.readFileSync(path.join(dlDir, 'SHA256SUMS'), 'utf8');
    const sums = parseSums(text);
    if (Object.keys(sums).length) update.localSums[LOCAL_SUMS_KEY] = sums;
  } catch (_) { /* no local sums yet */ }
}
loadLocalSums();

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
      obj.ipToName = Object.fromEntries(ipToName);
      obj.renamedAliases = Object.fromEntries(renamedAliases);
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
const UPDATE_RETRY_MS = 90 * 1000; // re-issue a per-host target if agent hasn't upgraded yet
const UPDATE_MAX_ATTEMPTS = 12;    // give up after ~18 minutes to avoid infinite loops
function commandFor(h) {
  const host = h.latest || {};
  const arch = host.arch;
  const cur = host.version || '';
  // Per-host one-off target takes priority (set from the console row button).
  const target = h.targetVersion || (update.armed ? update.version : '');
  if (!target) return null;
  if (cur === target && cur !== 'dev') { h.targetVersion = null; h.pending = null; h.updateAttempts = 0; return null; }
  if (verKey(target) <= verKey(cur) && cur !== 'dev') { h.targetVersion = null; h.pending = null; return null; } // never downgrade
  // Backoff between issue attempts so a slow/busy agent isn't flooded.
  if (h.pending && h.pending.version === target && Date.now() - h.pending.at < UPDATE_RETRY_MS) return null;
  // Per-host targets get a bounded number of attempts (download/SHA/restart can
  // fail once and succeed later); global armed targets keep retrying but each
  // report still respects the backoff above.
  if (h.targetVersion && (h.updateAttempts || 0) >= UPDATE_MAX_ATTEMPTS) return null;

  const repo = (update.repoBase || ('https://github.com/' + GITHUB_REPO + '/releases/download')).replace(/\/$/, '');
  let url = '';
  let sha = '';
  const ext = host.platform === 'windows' ? '.exe' : '';
  const fname = 'probe-' + (host.platform === 'windows' ? 'windows' : 'linux') + '-' + arch + ext;
  const ov = update.perArch[arch];
  if (ov && ov.version === target) {
    url = ov.url || '';
    sha = ov.sha256 || '';
  } else if (update.publicBase) {
    // Self-hosted update: agent downloads from this hub's /dl/. Use the sums
    // served by THIS hub (local dist) when available, not GitHub's, so the
    // hash always matches the bytes actually delivered.
    url = update.publicBase.replace(/\/$/, '') + '/dl/' + target + '/' + fname;
    const sums = update.localSums && update.localSums[LOCAL_SUMS_KEY];
    if (sums && sums[fname]) sha = sums[fname];
    else if (update.shaCache[target] && update.shaCache[target][fname]) sha = update.shaCache[target][fname];
  } else if (repo.includes('releases/download')) {
    url = repo.replace(/\/$/, '') + '/' + target + '/' + fname;
    const sums = update.shaCache[target];
    if (sums) sha = sums[fname] || '';
  } else if (update.urlTemplate) {
    url = update.urlTemplate.replace('{arch}', arch).replace('{ver}', target);
    const sums = update.shaCache[target];
    if (sums) sha = sums['probe-linux-' + arch] || '';
  }
  if (!url) return null;
  h.pending = { version: target, at: Date.now() };
  if (h.targetVersion) h.updateAttempts = (h.updateAttempts || 0) + 1;
  // NOTE: do NOT clear targetVersion here. Clearing it on ISSUE meant a single
  // SHA mismatch / restart failure permanently abandoned a per-host update.
  // It is cleared only on confirmed success (agent reports the new version) or
  // after UPDATE_MAX_ATTEMPTS bounded retries.
  return { cmd: 'update', version: target, url, sha256: sha };
}

// ---------- report handling ----------
function handleReport(req, res) {
  if (TOKEN && req.headers['x-token'] !== TOKEN) return json(res, 403, { error: 'forbidden' });
  readBody(req, body => {
    let d;
    try { d = JSON.parse(body); } catch (_) { return json(res, 400, { error: 'bad json' }); }
    if (!d) return json(res, 400, { error: 'bad json' });
    // Record the real source IP from the TCP connection (or proxy header).
    // This is the agent's actual public IP, independent of what it self-reports.
    const xff = req.headers['x-forwarded-for'];
    d.ip = (xff ? xff.split(',')[0].trim() : (req.socket.remoteAddress || ''))
      .replace(/^::ffff:/, '');
    lookupGeo(d.ip);

    // Resolve the canonical node name:
    //  1) old name after an operator rename  -> the new name (alias fold)
    //  2) an agent with no real NAME          -> its real source IP
    //  3) otherwise the reported name is used as-is (existing agents unaffected)
    const reported = String(d.name).trim();
    if (renamedAliases.has(reported)) d.name = renamedAliases.get(reported);
    if (isPlaceholderName(d.name)) {
      // Reuse a name already assigned to this IP when possible (stable across
      // "my-server" -> rename flows); otherwise the IP itself becomes the name.
      d.name = ipToName.get(d.ip) || d.ip || d.name;
    }
    if (!d.name) return json(res, 400, { error: 'missing name' });
    // Keep the IP -> canonical name association current (handles egress-IP reuse).
    if (d.ip) ipToName.set(d.ip, d.name);

    // Deleted hosts are answered with uninstall and never re-registered.
    if (removedNames.has(d.name)) return json(res, 200, { ok: true, cmd: { cmd: 'uninstall' } });
    d.time = Date.now();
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
      host: l.host, ip: l.ip || '', geo: geoCache[l.ip] || null, version: l.version || '', targetVersion: h.targetVersion || '', arch: l.arch, platform: l.platform, distro: l.distro || '',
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

  // Rename a host: move its record to a new key, remember the alias so reports
  // still carrying the old name are folded into the SAME node, and update the
  // source-IP mapping. targetVersion/pending/history all travel with the record.
  if (u.pathname === '/api/host/rename' && req.method === 'POST') {
    if (!isAdmin(req)) return json(res, 403, { error: 'admin token required' });
    return readBody(req, body => {
      let d = {};
      try { d = JSON.parse(body || '{}'); } catch (_) {}
      const oldName = (d.oldName || '').trim();
      const newName = (d.newName || '').trim();
      if (!oldName || !newName) return json(res, 400, { error: 'oldName and newName required' });
      if (oldName === newName) return json(res, 200, { ok: true, unchanged: true, name: newName });
      const h = hosts.get(oldName);
      if (!h) return json(res, 404, { error: 'host not found: ' + oldName });
      if (hosts.has(newName)) return json(res, 400, { error: '新节点名已存在: ' + newName });
      if (removedNames.has(newName)) return json(res, 400, { error: '新节点名已被删除过: ' + newName });
      // Move the record (preserve history, pending, targetVersion).
      hosts.delete(oldName);
      hosts.set(newName, h);
      if (h.latest) h.latest.name = newName;
      // Alias chain: if oldName itself was an alias target, re-point everything
      // that resolved to oldName so no stale report can re-create it.
      renamedAliases.set(oldName, newName);
      for (const [k, v] of renamedAliases) if (v === oldName) renamedAliases.set(k, newName);
      // Keep source-IP association current.
      const ip = h.latest && h.latest.ip;
      if (ip) ipToName.set(ip, newName);
      saveState(true);
      return json(res, 200, { ok: true, oldName, newName });
    });
  }

  // Auto-generate the agent install command from the ACTUAL request host/port.
  // So whatever address the operator used to reach the console is exactly what
  // gets baked into the agent — no manual IP/port/token stitching.
  if (u.pathname === '/api/bootstrap') {
    const requestedName = (u.searchParams.get('name') || '').trim();
    // A blank / placeholder NAME is intentional: omit NAME entirely from the
    // install command so the agent reports no name and the hub keys it by its
    // real source IP. Only an explicitly typed name is baked into the command.
    const hasName = !!requestedName && !isPlaceholderName(requestedName);
    const name = requestedName || 'my-server'; // for the JSON echo only
    const os = (u.searchParams.get('os') || 'linux').toLowerCase() === 'windows' ? 'windows' : 'linux';
    const hostHdr = req.headers['host'] || ('127.0.0.1:' + PORT);
    // Derive the hub base URL from the Host header the browser actually used.
    const fwdProto = req.headers['x-forwarded-proto'];
    const proto = fwdProto ? fwdProto.split(',')[0] : 'http';
    const hubBase = proto + '://' + hostHdr;
    // Only initialise publicBase when it is still empty. A previous version
    // overwrote it on EVERY bootstrap from the request Host, which let any
    // caller reset an operator-configured reachable base (e.g. the public
    // IP:port) back to an unreachable domain. Never clobber an existing value.
    if (!update.publicBase && hubBase) { update.publicBase = hubBase; saveState(); }
    // Download strategy: by default serve everything from THIS hub (/dl/) so
    // agents never need to reach GitHub. Pass ?source=github to use releases.
    const source = (u.searchParams.get('source') || 'hub').toLowerCase();
    const ver = (update.version || 'v2.3.0');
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
        hasName ? '$env:NAME=' + JSON.stringify(requestedName) : '',
        tokenB64 ? '$env:TOKEN_B64=' + JSON.stringify(tokenB64) : '',
        '$env:VERSION=' + JSON.stringify(dlVersion),
        '$env:REPO=' + JSON.stringify(repo),
      ].filter(Boolean).join('; ');
      command = setEnv + '; irm ' + installUrl + ' | iex';
    } else {
      const env = [
        'HUB=' + hubBase,
        hasName ? 'NAME=' + requestedName : '',
        tokenB64 ? 'TOKEN_B64=' + tokenB64 : '',
        'VERSION=' + dlVersion,
        'REPO=' + repo,
      ].filter(Boolean).join(' ');
      command = 'curl -fsSL ' + installUrl + ' | ' + env + ' bash';
    }
    return json(res, 200, {
      command, hubBase, name: hasName ? requestedName : '', os, version, repo, source,
      token, hasToken: !!token, installUrl, nameFromIp: !hasName,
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
      h.updateAttempts = 0;
      // prefetch GitHub SHA256SUMS only when NOT self-hosting via /dl/
      if (!update.publicBase && !update.shaCache[version]) {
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

// Full design system from mdldm-maitian (Apple-style light dashboard)
const MT_CSS = `/* 麦田 v7：浅色、干净。品牌 Logo 全彩，状态用常规的绿 / 蓝 / 橙 / 红 */
:root{color-scheme:light;--bg:#f5f5f7;--card:#fff;--t1:#1d1d1f;--t2:#6e6e73;--t3:#a1a1a6;--line:rgba(0,0,0,.07);--line2:rgba(0,0,0,.12);
 --accent:#0071e3;--good:#1f9d4c;--good-bg:#e7f6ec;--info:#0a66d1;--info-bg:#e6f0fc;--warn:#c76a00;--warn-bg:#fff1dc;--crit:#d70015;--crit-bg:#fde8ea;
 --p-bilibili:#00a1d6;--p-douyin:#1d1d1f;--p-xhs:#ff2442;--p-channels:#fa9d3b;--p-kuaishou:#ff6600;--p-youtube:#a8071a;--p-x:#6e6e73;--p-wechat:#07c160;--p-instagram:#d6246e;--p-threads:#101010;--p-zsz:#5e5ce6;
 --gap:16px;--r:20px;--shadow:0 1px 2px rgba(0,0,0,.04),0 6px 20px rgba(0,0,0,.05);--shadow-h:0 2px 4px rgba(0,0,0,.05),0 16px 36px rgba(0,0,0,.09)}
*{box-sizing:border-box}html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--t1);font:14px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Helvetica Neue",sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;overflow-x:hidden}
a{color:inherit;text-decoration:none}
.bgfx{position:fixed;inset:0;z-index:0;pointer-events:none;background:radial-gradient(70% 50% at 15% -5%,rgba(0,113,227,.07),transparent 70%),radial-gradient(60% 45% at 95% 0%,rgba(255,36,66,.05),transparent 70%),var(--bg)}.bgfx i{display:none}
/* 顶栏 */
.top{display:flex;align-items:center;gap:16px;min-width:0;padding:0 2px}
.logo{font-size:22px;font-weight:700;letter-spacing:.04em;white-space:nowrap}.logo i{font-style:normal;color:var(--accent)}
.top .logo{display:inline-flex;align-items:center;gap:10px}.logo .avatar{width:36px;height:36px;border-radius:50%;object-fit:cover;flex:none;box-shadow:0 0 0 2px #fff,0 1px 8px rgba(0,0,0,.16)}
.tag{color:var(--t3);font-size:12px;letter-spacing:.08em;white-space:nowrap}
.nav{display:flex;gap:2px;margin-left:8px;padding:3px;border-radius:999px;background:rgba(0,0,0,.05)}
.nav a{padding:5px 14px;border-radius:999px;color:var(--t2);font-size:13px;font-weight:500;white-space:nowrap;transition:background .2s,color .2s}.nav a:hover{color:var(--t1)}
.nav a.on{background:#fff;color:var(--t1);font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.12)}
.lights{margin-left:auto;display:flex;gap:6px;font-size:12px;color:var(--t2);white-space:nowrap}
.light{padding:4px 11px 4px 9px;border-radius:999px;background:#fff;box-shadow:inset 0 0 0 1px var(--line)}
.light::before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:7px;background:var(--t3);vertical-align:1px}
.light.ok::before{background:#30d158}.light.warn::before{background:#ff9f0a}.light.bad::before{background:#ff3b30}.light.bad{color:var(--crit);box-shadow:inset 0 0 0 1px rgba(215,0,21,.3)}
.clock{font-size:28px;font-weight:300;letter-spacing:-.01em;white-space:nowrap;margin-left:6px}.clock small{font-size:12px;font-weight:400;color:var(--t3);margin-right:10px}
/* 卡片 */
.panel,.node{position:relative;background:var(--card);border-radius:var(--r);box-shadow:var(--shadow);min-width:0;min-height:0;
 transform:perspective(1100px) rotateX(var(--rx,0deg)) rotateY(var(--ry,0deg));transition:transform .5s cubic-bezier(.2,.8,.2,1),box-shadow .35s}
.panel:hover,.node:hover{box-shadow:var(--shadow-h)}
.panel{padding:18px 20px;display:flex;flex-direction:column}
.ph{display:flex;align-items:baseline;gap:8px;margin-bottom:12px;flex:none}.ph h3{margin:0;font-size:15px;font-weight:600}.ph .note{margin-left:auto;font-size:12px;color:var(--t3);text-align:right}
.pb{flex:1;min-height:0;position:relative}.scroll{overflow:hidden}
.eyebrow{font-size:11.5px;font-weight:600;color:var(--accent);letter-spacing:.04em}
.val{font:600 40px/1.1 -apple-system,"SF Pro Display","PingFang SC",sans-serif;letter-spacing:-.025em;white-space:nowrap;color:var(--t1)}
.lab,.nums .lab{font-size:12px;color:var(--t2)}
.cap{font-size:12px;color:var(--t3);margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cap .ht{display:inline-block;white-space:nowrap;will-change:transform}
.cap.scroll{text-overflow:clip;-webkit-mask-image:linear-gradient(90deg,#000 0,#000 88%,transparent 100%);mask-image:linear-gradient(90deg,#000 0,#000 88%,transparent 100%)}
.cap.scroll .ht{animation:hslide var(--dur,14s) ease-in-out infinite}
.gpill{font-size:12px;padding:3px 10px;border-radius:999px;background:var(--bg);color:var(--t2);white-space:nowrap;display:inline-block}.gpill b{color:var(--good);font-weight:600;margin-left:4px}.gpill b.neg{color:var(--crit)}
.pill{display:inline-flex;align-items:center;gap:3px;padding:1px 8px;border-radius:999px;font-weight:600;margin-right:6px}.pill.up{color:var(--good);background:var(--good-bg)}.pill.down{color:var(--crit);background:var(--crit-bg)}
/* 平台 Logo：品牌全彩 */
.lg{--s:22px;display:inline-flex;align-items:center;justify-content:center;width:var(--s);height:var(--s);border-radius:27%;flex:none;background:var(--bg,#1d1d1f);overflow:hidden;box-shadow:0 1px 2px rgba(0,0,0,.12),inset 0 1px 0 rgba(255,255,255,.25)}
.lg svg{width:60%;height:60%}.lg img{width:100%;height:100%;object-fit:cover;display:block}
.sw{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:8px;flex:none}
/* 状态标签 */
.st-chip{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:500;white-space:nowrap;padding:2px 10px 2px 4px;border-radius:999px;background:var(--bg);color:var(--t2)}
.st-chip i{font-style:normal;width:16px;height:16px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;color:#fff;background:var(--t3)}
.st-chip.published{background:var(--good-bg);color:var(--good)}.st-chip.published i{background:var(--good)}
.st-chip.scheduled{background:var(--info-bg);color:var(--info)}.st-chip.scheduled i{background:var(--info)}
.st-chip.awaiting_user,.st-chip.filled{background:var(--warn-bg);color:var(--warn)}.st-chip.awaiting_user i,.st-chip.filled i{background:#ff9f0a}
.st-chip.failed,.st-chip.not_logged_in{background:var(--crit-bg);color:var(--crit)}.st-chip.failed i,.st-chip.not_logged_in i{background:var(--crit)}
.empty{color:var(--t3);font-size:13px;display:flex;align-items:center;justify-content:center;height:100%;text-align:center;padding:10px}
svg{display:block}svg text{fill:var(--t3);font-size:11px}svg .bar{transform-box:fill-box;transform-origin:bottom;animation:rise .8s cubic-bezier(.2,.8,.2,1) both}@keyframes rise{from{transform:scaleY(0)}}
#tip{position:fixed;z-index:30;pointer-events:none;background:rgba(29,29,31,.92);color:#fff;font-size:12px;padding:6px 11px;border-radius:9px;white-space:pre;display:none;box-shadow:0 10px 24px rgba(0,0,0,.18)}
/* —— 首屏 —— */
.screen{position:relative;z-index:1;height:100vh;min-height:780px;display:grid;grid-template-rows:auto minmax(0,1.55fr) minmax(0,1fr) auto;gap:var(--gap);padding:18px 22px 20px}
.r1{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(0,1.05fr) minmax(0,.85fr);gap:var(--gap);min-height:0}
.hero{flex-direction:row;padding:0;overflow:hidden;container-type:size;transform:none!important}
.hero .amb{position:absolute;inset:-15%;background-size:cover;background-position:center;filter:blur(70px) saturate(140%);opacity:.32;pointer-events:none}
.hero .amb::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,rgba(255,255,255,0) 10%,rgba(255,255,255,.7) 48%,#fff 70%)}
.hero .stage{flex:none;width:42cqw;height:100%;display:flex;align-items:center;justify-content:center;perspective:1300px;position:relative}
.hero .float{animation:floaty 7s ease-in-out infinite;transform-style:preserve-3d}@keyframes floaty{0%,100%{transform:translateY(-6px)}50%{transform:translateY(6px)}}
.hero .cv{display:block;position:relative;height:min(82cqh,calc(35cqw / .75));aspect-ratio:3/4;border-radius:16px;transform-style:preserve-3d;transform:rotateY(calc(14deg + var(--hy,0deg))) rotateX(calc(4deg + var(--hx,0deg)));transition:transform .5s cubic-bezier(.2,.8,.2,1)}
.hero .cv img{display:block;width:100%;height:100%;object-fit:cover;border-radius:16px;box-shadow:0 0 0 1px rgba(0,0,0,.06),-26px 36px 60px -24px rgba(0,0,0,.4),-8px 12px 20px -10px rgba(0,0,0,.2)}
.hero .cv .glare{position:absolute;inset:0;border-radius:16px;pointer-events:none;background:linear-gradient(115deg,rgba(255,255,255,.45) 0%,rgba(255,255,255,.06) 30%,transparent 48%)}
.hero .cv .edge{position:absolute;inset:0;border-radius:16px;transform:translateZ(-12px) translateX(-5px);background:linear-gradient(90deg,#e4e4e8,#b8b8be)}
.hero .tagz{position:absolute;white-space:nowrap;font-size:12.5px;font-weight:600;padding:6px 13px;border-radius:999px;background:rgba(255,255,255,.88);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);color:var(--t1);box-shadow:0 10px 24px -8px rgba(0,0,0,.25),inset 0 0 0 1px rgba(0,0,0,.05)}
.hero .tagz.a{left:-20px;top:24px;transform:translateZ(60px);background:var(--accent);color:#fff}
.hero .tagz.b{right:-8px;bottom:30px;transform:translateZ(85px)}.hero .tagz.b i{display:inline-block;width:7px;height:7px;border-radius:50%;background:#30d158;margin-right:7px}
.hero .inf{flex:1;min-width:0;display:flex;flex-direction:column;padding:18px 24px 14px 6px;position:relative;overflow:hidden}
.hero h2{flex:none;margin:2px 0 2px;font:600 24px/1.18 -apple-system,"SF Pro Display","PingFang SC",sans-serif;letter-spacing:-.015em;white-space:nowrap;overflow:hidden;text-overflow:clip}
.hero h2 .ht{display:inline-block;white-space:nowrap;will-change:transform}
.hero h2.scroll{-webkit-mask-image:linear-gradient(90deg,#000 0,#000 86%,transparent 100%);mask-image:linear-gradient(90deg,#000 0,#000 86%,transparent 100%)}
.hero h2.scroll .ht{animation:hslide var(--dur,12s) ease-in-out infinite}
@keyframes hslide{0%,8%{transform:translateX(0)}44%,56%{transform:translateX(var(--dx,-60px))}92%,100%{transform:translateX(0)}}
.hero .subt{flex:none;font-size:14.5px;color:var(--t2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hero .when{flex:none;margin-top:10px;display:inline-flex;gap:6px;font-size:12.5px;color:var(--t1);padding:5px 12px;border-radius:999px;background:var(--bg);width:fit-content;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hero .when .stx{color:var(--t3)}
.hero .when #cd:empty{display:none}
.hero .when #cd:not(:empty)+.stx::before{content:"· ";color:var(--t3)}
.plats{display:flex;flex-wrap:nowrap;gap:6px;margin-top:8px;min-height:0;overflow:hidden}
.pl{flex:0 1 auto;display:flex;align-items:center;gap:5px;padding:4px 9px 4px 5px;border-radius:12px;background:rgba(0,0,0,.035);min-width:0;transition:background .2s,transform .2s}a.pl:hover{background:rgba(0,0,0,.07);transform:translateY(-1px)}
.pl .lg{--s:18px}.pl div{min-width:0;flex:1;display:flex;align-items:baseline;gap:6px}.pl b{font-size:12.5px;font-weight:600;white-space:nowrap}.pl span{margin-left:0;font-size:11px;color:var(--info);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pl.on span{color:var(--good)}.pl.todo span{color:var(--warn);font-weight:600}.pl.bad span{color:var(--crit);font-weight:600}
.nums{flex:none;display:flex;gap:30px;margin-top:auto;padding-top:14px}.hero .val{font-size:40px}
.cmp{flex:none;font-size:12px;color:var(--t2);margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.cmp .tr{height:6px;border-radius:99px;background:var(--bg);margin-top:6px;position:relative;overflow:hidden}.cmp .tr i{position:absolute;inset:0 auto 0 0;border-radius:99px;background:var(--accent)}
/* 首页大卡右侧：3 天汇总 / 平台构成 / 发布后趋势 */
.hero .nums{display:flex;gap:18px;margin-top:8px;padding-top:0}.hero .nums>div{flex:1 1 0;min-width:0}
.hero .nums .val{font-size:30px;line-height:1.1;letter-spacing:-.02em}
.hero .nums .lab{font-size:11.5px;color:var(--t2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dl{display:flex;align-items:center;gap:4px;font-size:10.5px;color:var(--t3);margin-top:2px;white-space:nowrap;overflow:hidden}
.dl i{font-style:normal;font-weight:600}
.dl .up{color:#2bb673}.dl .dn{color:#e5533d}.dl .eq,.dl.mut{color:var(--t3)}
.vis{flex:1;min-height:50px;display:flex;flex-direction:column;gap:5px;margin-top:7px;overflow:hidden}
.vis-c{flex:none;display:flex;align-items:center;gap:8px;min-height:14px}
.cb{flex:1;min-width:0;display:flex;gap:1px;height:8px;border-radius:99px;overflow:hidden;background:var(--bg)}
.cb i{display:block;height:100%}
.cl{flex:none;max-width:66%;height:15px;display:flex;align-items:center;gap:6px;font-size:9.5px;color:var(--t3);white-space:nowrap;overflow:hidden}
.cl .dot{display:inline-block;width:5px;height:5px;border-radius:50%;margin-right:3px;vertical-align:1px}
.cl b{font-weight:600;color:var(--t1)}
.cl .sep{flex:none;width:1px;height:9px;background:var(--line2)}
.cl .mut{color:var(--t3)}
.cl>span{flex:none;white-space:nowrap}
.cl .lv{flex:none;color:var(--t2);font-weight:500;white-space:nowrap}
.cl .lv b{color:var(--t1)}
.vt2{flex:1;min-height:46px;display:flex;gap:12px}
.vbox{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.vth{font-size:9.5px;color:var(--t3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bars{flex:1;min-height:24px;display:flex;align-items:flex-end;gap:8px;padding-top:7px}
.bar{flex:1;height:100%;display:flex;flex-direction:column;justify-content:flex-end}
.bt{width:100%;max-width:34px;margin:0 auto;display:flex;flex-direction:column-reverse;border-radius:4px 4px 0 0;overflow:hidden;min-height:2px}
.bt i{display:block;min-height:1px}
.nov{font-size:9.5px;color:var(--t3);text-align:center;padding-bottom:3px;border-bottom:1px dashed var(--line2)}
.ln{flex:1;min-height:24px;width:100%;overflow:visible}
.lnone{flex:1;display:flex;align-items:center;justify-content:center;font-size:10px;color:var(--t3);border:1px dashed var(--line2);border-radius:8px}
.blabs{display:flex;gap:8px;font-size:8.5px;line-height:1.15;color:var(--t3)}
.blabs span{flex:1;text-align:center;white-space:nowrap;overflow:hidden}
.blabs b{display:block;font-size:9px;color:var(--t2);font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@container (max-height:470px){.hero .subt{display:none}.hero h2{font-size:23px}.hero .val{font-size:32px}.plats{gap:5px}.pl b{display:none}.pl span{margin-left:0}.pl .lg{--s:15px}}
.fans .headline{display:flex;align-items:flex-end;gap:16px;flex-wrap:wrap}.fans .g{display:flex;gap:6px;flex-wrap:wrap;padding-bottom:7px}.val.xl{font-size:52px}
.fans-comp{flex:none;margin:2px 0 4px}
.comp-bar{display:flex;height:14px;border-radius:7px;overflow:hidden;background:var(--bg);gap:2px}
.comp-bar i{display:block;height:100%;min-width:10px;border-radius:3px}
.comp-legend{display:flex;flex-wrap:wrap;gap:3px 14px;margin-top:7px;font-size:12px;color:var(--t2);align-items:center}
.comp-legend .cl{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
.comp-legend .dot{width:9px;height:9px;border-radius:3px;flex:none}
.comp-legend b{color:var(--t1);font-weight:700;margin-left:2px}
.comp-legend small{color:var(--t3)}
.comp-legend .zero{opacity:.45}
.ins{display:flex;flex-direction:column;gap:8px;overflow:hidden}
.in{display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px;padding:9px 12px;border-radius:12px;background:var(--bg);font-size:13px;line-height:1.5;color:var(--t2)}
.in em{font-style:normal;font-size:11px;font-weight:600;padding:2px 8px;border-radius:99px;height:fit-content;margin-top:1px;color:var(--info);background:var(--info-bg)}
.in em.k3{color:var(--good);background:var(--good-bg)}.in em.k4{color:#5e5ce6;background:#eeeefd}.in b{color:var(--t1);font-weight:600}
.cards{display:grid;grid-template-columns:repeat(var(--n,7),minmax(0,1fr));gap:var(--gap);min-height:0}
.pc{padding:15px 16px 14px;overflow:hidden}.pc::after{content:"";position:absolute;right:-30%;top:-45%;width:85%;aspect-ratio:1;border-radius:50%;background:var(--c);opacity:.08;filter:blur(36px);pointer-events:none}
.pc>*{position:relative}.pc .nm{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;min-width:0}.pc .nm .lg{--s:25px;flex:none}.pc .nm small{margin-left:auto;font-weight:400;font-size:9px;color:var(--t3);white-space:nowrap}
.pc .val{font-size:30px;margin-top:10px}.pc .gl{display:flex;gap:6px;margin-top:5px;flex-wrap:wrap}
.pc .sp{flex:1;min-height:28px;margin:8px -4px 6px;position:relative}.pc .sp svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.pc .ft{display:grid;grid-template-columns:1fr 1fr;gap:2px 8px;font-size:11.5px;color:var(--t3);border-top:1px solid var(--line);padding-top:8px}.pc .ft b{display:block;color:var(--t1);font-size:13.5px;font-weight:600}
.strip{flex-direction:row;align-items:center;gap:26px;padding:11px 20px;font-size:12.5px;color:var(--t2);white-space:nowrap;overflow:hidden}
.strip h3{margin:0;font-size:13px;font-weight:600;color:var(--t1)}.strip b{color:var(--t1);font-size:15px;font-weight:600;margin:0 4px 0 6px}.strip .go{margin-left:auto;color:var(--accent)}.strip .feedline{color:var(--t3);overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1;text-align:right}
body.kiosk{cursor:none}body.kiosk .nav{display:none}body.kiosk .screen{zoom:1.12;height:calc(100vh/1.12)}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
/* —— 下钻页 —— */
.page{position:relative;z-index:1;width:100%;padding:18px 22px 60px}.page .top{margin-bottom:22px}.page .panel{transform:none}
.h1{font:600 32px/1.2 -apple-system,"SF Pro Display","PingFang SC",sans-serif;letter-spacing:-.02em;margin:6px 2px 4px}.lead{color:var(--t2);margin:0 2px 20px;font-size:14px}
.sec{margin:28px 2px 12px;display:flex;align-items:baseline;gap:10px}.sec h2{margin:0;font-size:18px;font-weight:600}.sec .note{margin-left:auto;font-size:12px;color:var(--t3)}.sec .note a{color:var(--accent)}
.grid{display:grid;gap:var(--gap)}
/* 系统页两列：集成卡随内容增高；自动任务 / 最近动态同高滚动 */
.sys-2col{display:grid;grid-template-columns:1fr;gap:var(--gap);align-items:start;margin-top:var(--gap)}
@media(min-width:768px){.sys-2col{grid-template-columns:1fr 1fr}}
.sys-2col .panel{min-width:0}
.sys-2col .sys-tasks,.sys-2col .sys-feed{height:100%;min-height:227px;max-height:360px;overflow:hidden;align-self:stretch}
.sys-scroll{flex:1;min-height:0;overflow:auto;padding-right:4px}
.sys-scroll::-webkit-scrollbar{width:6px}
.sys-scroll::-webkit-scrollbar-thumb{background:rgba(0,0,0,.15);border-radius:3px}
.g4{grid-template-columns:repeat(4,minmax(0,1fr))}.g3{grid-template-columns:repeat(3,minmax(0,1fr))}.g2{grid-template-columns:repeat(2,minmax(0,1fr))}
.tile .lab{font-size:12.5px;color:var(--t2)}.tile .val{font-size:34px;margin-top:4px}.tile .dl{font-size:12px;color:var(--t2);margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tw{overflow-x:auto;margin:0 -6px}table{border-collapse:collapse;width:100%;font-size:13.5px}th,td{padding:10px;text-align:left;white-space:nowrap;border-bottom:1px solid var(--line)}
th{font-size:12px;font-weight:500;color:var(--t3)}td.n,th.n{text-align:right}tbody tr:last-child td{border-bottom:0}tbody tr:hover{background:rgba(0,0,0,.02)}
td .lg{--s:22px;vertical-align:-6px;margin-right:9px}th .lg{--s:17px;vertical-align:-4px;margin-right:6px}td.n b{font-weight:600}td small{color:var(--t3);font-size:12px;margin-left:6px}
td a:not(.lg){color:var(--accent)}
.epc{display:inline-flex;align-items:center;gap:10px;vertical-align:middle}.epc img,.epc>i{width:56px;aspect-ratio:4/3;object-fit:cover;border-radius:6px;box-shadow:0 0 0 1px var(--line);background:var(--bg);display:block}.epc>span{display:flex;flex-direction:column;line-height:1.3}.epc b{color:var(--t1);font-weight:600}.epc small{margin:2px 0 0!important;font-size:11.5px}
.pc .ft>div{min-width:0}.pc .ft>div>span{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cellbar{display:block;height:3px;border-radius:9px;background:var(--bg);margin-top:5px;overflow:hidden}.cellbar i{display:block;height:100%;background:var(--accent);border-radius:9px}
.chartbox{height:260px;position:relative}
.wall{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:20px}
.poster{padding:0;overflow:hidden;display:block;transition:transform .3s,box-shadow .3s}.poster:hover{transform:translateY(-4px);box-shadow:var(--shadow-h)}
.poster .im{aspect-ratio:4/3;background:var(--bg) center/cover}.poster .tx{padding:14px 16px 16px}.poster .ep{font-size:12px;color:var(--t3)}.poster .ep small{margin-left:6px}
.poster h3{margin:4px 0 10px;font-size:15px;font-weight:600;line-height:1.35;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.poster .mt{display:flex;gap:6px;flex-wrap:wrap}
.btn{font:inherit;font-size:13px;font-weight:500;padding:7px 16px;border-radius:999px;border:0;background:rgba(0,0,0,.06);color:var(--t1);cursor:pointer;transition:background .2s,transform .15s;white-space:nowrap}
.btn:hover{background:rgba(0,0,0,.1)}.btn:active{transform:scale(.97)}.btn.pri{background:var(--accent);color:#fff}.btn.pri:hover{background:#0062c4}.btn:disabled{opacity:.4;cursor:default}.btns{display:flex;gap:8px;flex-wrap:wrap}
.copy{white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:1.65;color:var(--t2);background:var(--bg);border-radius:12px;padding:12px 14px;margin-top:10px;max-height:280px;overflow:auto}.copy b{color:var(--t1)}
details{border-top:1px solid var(--line);padding:11px 0}details:first-of-type{border-top:0}summary{cursor:pointer;display:flex;gap:10px;align-items:center;list-style:none}summary::-webkit-details-marker{display:none}
summary .lg{--s:24px}summary b{width:70px;font-weight:600;flex:none}summary span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--t2);font-size:13px}summary::after{content:"＋";color:var(--t3)}details[open] summary::after{content:"－"}
.shot{max-width:100%;border-radius:12px;box-shadow:0 0 0 1px var(--line);margin-top:10px}
.mono{font:12px/1.7 ui-monospace,"SF Mono",Menlo,monospace;color:var(--t2);white-space:pre-wrap;word-break:break-all;max-height:340px;overflow:auto}
.kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px 18px;font-size:13.5px}.kv dt{color:var(--t3)}.kv dd{margin:0}
.ephero{display:grid;grid-template-columns:minmax(0,300px) minmax(0,1fr);gap:28px;padding:24px;align-items:center}.ephero img{width:100%;border-radius:14px;box-shadow:0 20px 40px -18px rgba(0,0,0,.35),0 0 0 1px rgba(0,0,0,.05)}
.prow{display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid var(--line);font-size:13.5px}
.prow.pl-row{flex-wrap:wrap}
.pl-name{flex:1 1 170px;min-width:0;overflow-wrap:anywhere}
.system-actions{margin-top:var(--gap)}
.page :is(.pl-row,.sys-itg,.settings-panel,.schedule-panel) :focus-visible{outline:2px solid var(--accent);outline-offset:3px}
@media(max-width:640px){.pl-name{flex-basis:calc(100% - 50px)}.pl-name .pl-sub{display:block;margin-left:0}}
.pl-sub{display:inline-block;margin-left:10px;color:var(--t3);font-size:12px;font-weight:400}
.btn.pl-login{width:85px;padding-left:0;padding-right:0;text-align:center;box-sizing:border-box}.prow:first-child{border-top:0}.prow .d{flex:1;color:var(--t3);font-size:12px}.prow .n{display:flex;align-items:center}
.fd{display:grid;grid-template-columns:46px minmax(0,150px) 66px minmax(0,1fr);gap:8px;font-size:12.5px;padding:6px 0;color:var(--t2)}
.fd .rs,.fd .ep{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.plat-tag{display:inline-block;font-size:10.5px;font-weight:600;color:var(--t2);background:rgba(0,0,0,.05);border-radius:999px;padding:1px 7px;line-height:1.6}.fd+.fd{border-top:1px solid var(--line)}.fd .tm,.fd .ep{color:var(--t3)}.fd .ep{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.fd .rs{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:20;background:rgba(29,29,31,.92);color:#fff;padding:9px 18px;border-radius:999px;font-size:13px;box-shadow:0 14px 30px rgba(0,0,0,.2)}
.traffic-switch{margin:14px 0 18px}.traffic-switch [aria-pressed=true]{background:var(--accent);color:#fff}
.back{display:inline-block;color:var(--accent);font-size:13px;margin:0 2px 8px}
@media (max-width:1100px){.screen{height:auto;min-height:0;display:block;padding:14px}.screen>*{margin-bottom:var(--gap)}.top{flex-wrap:wrap;gap:10px 12px}.lights{margin-left:0;flex-wrap:wrap;order:5;width:100%}.clock{margin-left:auto;font-size:22px;order:2}.nav{margin-left:0;order:3}.tag{display:none}
 .r1{grid-template-columns:minmax(0,1fr)}.hero{container-type:normal;flex-direction:column}.hero .stage{width:100%;height:auto;padding:26px 0 8px}.hero .cv{height:auto;width:52%}.hero .inf{padding:10px 18px 20px}.hero h2{font-size:22px}.hero .val{font-size:30px}.hero .tagz.a{left:8px;top:12px}.hero .tagz.b{right:8px}.plats{grid-template-columns:repeat(2,minmax(0,1fr))}.hero .when{white-space:normal}.fans .ph .note{display:none}.panel{max-width:100%}.nums{gap:16px;flex-wrap:wrap}
 .fans .pb{height:200px;flex:none}.cards{grid-template-columns:repeat(2,minmax(0,1fr))}.pc .sp{height:34px;flex:none}.strip{flex-wrap:wrap;gap:8px 18px;white-space:normal}.strip .feedline{display:none}.val.xl{font-size:44px}
 .page{padding:14px 14px 50px}.g4,.g3{grid-template-columns:repeat(2,minmax(0,1fr))}.g2{grid-template-columns:minmax(0,1fr)}.h1{font-size:24px}.ephero{grid-template-columns:1fr;padding:18px}.ephero img{max-width:240px}.chartbox{height:200px}.tile .val{font-size:28px}}
/* 大卡轮播（2026-11-13）：多期待发布/刚发布时，右上角切换 */
.hero{transition:opacity .18s}.hero.fade{opacity:.35}
.ctabs{flex:none;display:flex;gap:5px;flex-wrap:nowrap;justify-content:flex-end;margin:-6px 0 10px;overflow:visible}.ctabs::-webkit-scrollbar{display:none}
.ct{flex:none;position:relative;overflow:hidden;font:500 11px/1 -apple-system,"PingFang SC",sans-serif;color:var(--t2);background:rgba(255,255,255,.7);border:0;border-radius:999px;padding:5px 9px 5px 7px;cursor:pointer;box-shadow:inset 0 0 0 1px rgba(0,0,0,.06);display:inline-flex;align-items:center;gap:6px;max-width:220px;white-space:nowrap;text-overflow:ellipsis}
.ct:hover{color:var(--t1);background:#fff}
.ct.on{color:#fff;background:var(--t1);box-shadow:none}
.ct i{width:7px;height:7px;border-radius:50%;flex:none;background:#c7c7cc}.ct i.ok{background:#30d158}.ct i.warn{background:#ff9f0a}.ct i.wait{background:#0a84ff}
.ct u{position:absolute;left:0;bottom:0;height:2px;background:rgba(255,255,255,.75);animation:ctbar 9s linear forwards;text-decoration:none}
@keyframes ctbar{from{width:0}to{width:100%}}
.hero:hover .ct u{animation-play-state:paused}
@media (prefers-reduced-motion:reduce){.ct u{display:none}}

.st-chip.planned{background:transparent;color:var(--t2);box-shadow:inset 0 0 0 1px rgba(0,0,0,.12)}
/* 系统页平台状态：未检查（中性）/ 已停用（灰化） */
.st-chip.idle{background:rgba(0,0,0,.05);color:var(--t2);box-shadow:none}
.st-chip.idle i{background:var(--t3)}
.st-chip.off{background:var(--t3);color:#fff;box-shadow:none}
.st-chip.off i{background:rgba(255,255,255,.3);color:#fff}
.pl-row.off .pl-name{color:var(--t2)}.st-chip.planned i{background:transparent;color:var(--t3)}
.fnl{display:block;height:4px;border-radius:2px;background:var(--bg);margin-top:4px}.fnl i{display:block;height:100%;border-radius:2px}


/* 平台与账号 */
.settings-panel{margin-top:var(--gap)}.settings-panel>summary{display:list-item;list-style:disclosure-closed;cursor:pointer;font-weight:600}.settings-panel[open]>summary{list-style:disclosure-open;margin-bottom:18px}
.account-enabled{display:inline-flex;align-items:center;gap:7px;font-size:13px;white-space:nowrap}
.settings-panel input[type=checkbox]{accent-color:var(--accent);width:16px;height:16px;margin:0}
.account-row{border:0;border-top:1px solid var(--line);margin:0;padding:12px 0;display:flex;align-items:center;gap:12px;min-width:0}.account-row:first-child{border-top:0}
.account-name{min-width:100px;width:200px;max-width:100%;font:inherit;padding:8px 10px;border:1px solid var(--line2);border-radius:9px;background:var(--card);color:var(--t1)}.account-uid{font-size:12px;color:var(--t2);min-width:110px}.account-row .btns{margin-left:auto}.account-enabled{margin-right:8px}
.settings-footer{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:16px}.settings-footer [role=status]{color:var(--crit);font-size:13px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.settings-panel :focus-visible{outline:2px solid var(--accent);outline-offset:3px}
@media(max-width:760px){.account-row{flex-wrap:wrap}.account-name{flex:1;width:auto}.account-uid{min-width:0}.account-row .btns{margin-left:0;width:100%}.account-enabled{margin-left:auto}}

.schedule-summary{display:flex;flex-wrap:wrap;gap:16px 40px;margin:0 0 16px}.schedule-summary dt,.schedule-field legend{font-size:14px;font-weight:600}.schedule-summary dd{margin:5px 0 0;font-size:14px;color:var(--t2)}
.schedule-field{min-width:0;border:0;padding:0;margin:0}.schedule-field legend{padding:0}.schedule-field small{display:block;margin-top:5px}.schedule-field [hidden]{display:none}.schedule-panel .settings-footer{margin:16px 0 0}

/* 集成卡片（飞书 / 知识站）：两卡同高；按钮与输入框留出间距 */
.sys-2col.sys-itg{align-items:stretch}
.sys-2col.sys-itg .panel{height:100%}
#site-body{flex:1;display:flex;flex-direction:column;min-height:0}
.site-off{flex:1;display:flex;align-items:center;color:var(--t3);font-size:13px;line-height:1.55;padding:4px 0 8px}
.inp{width:100%;font:inherit;font-size:13.5px;padding:9px 12px;border:1px solid var(--line2);border-radius:12px;background:#fff;outline:none}
.inp:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(0,113,227,.12)}
.lab{display:block;font-size:12px;color:var(--t2);margin:10px 0 5px}
.sys-2col .btns{margin-top:14px}
.swrow{display:flex;align-items:center;gap:10px;font-size:13.5px;margin-top:14px;cursor:pointer}
.swrow small{color:var(--t3);font-size:12px}
.swrow.alone{margin:0 0 0 auto;cursor:default}
.switch{appearance:none;-webkit-appearance:none;width:38px;height:22px;border-radius:999px;background:#e4e4e8;position:relative;cursor:pointer;flex:none;transition:background .2s;border:0;padding:0}
.switch:checked{background:#34c759}
.switch::after{content:"";position:absolute;left:2px;top:2px;width:18px;height:18px;background:#fff;border-radius:50%;box-shadow:0 1px 2px rgba(0,0,0,.2);transition:left .2s}
.switch:checked::after{left:18px}
.switch:disabled{opacity:.4;cursor:default}
.istate{font-size:12.5px;margin-bottom:10px}
.istate.ok{color:var(--good)}.istate.bad{color:var(--crit)}.istate.idle{color:var(--t3)}
.fine{font-size:12px;color:var(--t3);margin-top:12px}
.sys-2col details{margin-top:10px;border-top:1px solid var(--line);padding-top:10px}
.sys-2col summary{display:list-item;list-style:disclosure-closed;font-size:13px;color:var(--t2);cursor:pointer}.sys-2col details[open]>summary{list-style:disclosure-open}
.sys-2col .grid2{display:grid;grid-template-columns:1fr;gap:0 16px;margin-top:10px}
@media(min-width:768px){.sys-2col .grid2{grid-template-columns:1fr 1fr}}

/* 日历 */
.cal{padding:0;overflow:hidden}.cal-h,.cal-g{display:grid;grid-template-columns:repeat(7,minmax(0,1fr))}
.cal-h div{padding:10px 12px;font-size:12px;color:var(--t3);border-bottom:1px solid rgba(0,0,0,.06)}
.cal-d{min-height:118px;padding:8px;border-right:1px solid rgba(0,0,0,.05);border-bottom:1px solid rgba(0,0,0,.05);display:flex;flex-direction:column;gap:6px}
.cal-d:nth-child(7n){border-right:0}.cal-d.past{background:rgba(0,0,0,.015)}.cal-d.past .cal-n{color:var(--t3)}
.cal-d.today{background:rgba(0,113,227,.05)}.cal-n{font-size:13px;font-weight:600;color:var(--t2)}.cal-n span{margin-left:6px;font-size:11px;color:#fff;background:var(--accent);padding:1px 7px;border-radius:999px}
.cal-e{display:flex;gap:7px;align-items:center;text-decoration:none;color:var(--t1);background:#fff;border-radius:10px;padding:5px;box-shadow:0 1px 3px rgba(0,0,0,.08),inset 0 0 0 1px rgba(0,0,0,.04)}
.cal-e:hover{box-shadow:0 4px 12px rgba(0,0,0,.12)}.cal-e img{width:30px;height:40px;object-fit:cover;border-radius:5px;flex:none}
.cal-e div{min-width:0}.cal-e b{display:block;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.cal-e span{font-size:11px;color:var(--t3);white-space:nowrap}
.cal-e span i,.cal-lg i{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px;background:#c7c7cc}
.cal-e.ok span i,.cal-lg i.ok{background:#30d158}.cal-e.sch span i,.cal-lg i.sch{background:#0a84ff}.cal-e.todo span i,.cal-lg i.todo{background:#ff9f0a}.cal-e.bad span i,.cal-lg i.bad{background:#ff3b30}.cal-e.plan span i,.cal-lg i.plan{background:transparent;box-shadow:inset 0 0 0 1.5px #8e8e93}
.cal-e.plan{background:transparent;box-shadow:inset 0 0 0 1px rgba(0,0,0,.12)}
.cal-lg{display:flex;gap:18px;flex-wrap:wrap;margin-top:12px;font-size:12px;color:var(--t2)}
@media (max-width:760px){.cal-d{min-height:84px;padding:5px}.cal-e img{display:none}.cal-e b{font-size:11px}.cal-e span{display:none}}

/* 小鹅通销售：期间、趋势和订单使用同一份汇总。 */
.screen:has(.sales-dashboard){height:auto;min-height:100vh;grid-template-rows:auto minmax(320px,1.55fr) minmax(160px,1fr) auto}
.sales-dashboard{padding:18px 22px;transform:none}.sales-header{display:flex;align-items:center;gap:14px;margin-bottom:16px}.sales-header h3{font-size:17px;margin:0}.sales-header>time,.sales-activity h4 time,.sales-page-title>time{font-size:12px;color:var(--t2);font-weight:400}.sales-controls{display:flex;align-items:center;gap:18px;margin-left:auto}.sales-controls a{font-size:13px;color:var(--accent)}
.sales-dashboard :focus-visible,.sales-summary :focus-visible,.sales-activity :focus-visible{outline:2px solid var(--accent);outline-offset:4px}
.sales-periods{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:28px}.sales-period{min-width:0}.sales-period h4{display:flex;gap:9px;align-items:center;margin:0 0 9px;font-size:14px;font-weight:600}.sales-live{font-size:11px;font-weight:400;border-radius:99px;padding:2px 7px;color:var(--info);background:var(--info-bg)}
.sales-period dl{margin:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px 14px}.sales-period dl>div{min-width:0}.sales-period dt{font-size:12px;color:var(--t2);margin-bottom:3px}.sales-period dd{margin:0;font-size:14px;font-weight:600;overflow-wrap:anywhere}.sales-period .sales-paid{grid-column:1/-1}.sales-period .sales-paid dd{font-size:27px;line-height:1.2;letter-spacing:-.02em}
.sales-bottom{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,1fr);gap:30px;margin-top:18px;padding-top:16px;border-top:1px solid var(--line)}.sales-bottom h4{margin:0 0 8px;font-size:13px;font-weight:500}.sales-chart{display:block;width:100%;height:170px;overflow:visible}.sales-chart line{stroke:var(--line)}.sales-chart rect{fill:var(--accent)}.sales-chart text{fill:var(--t2);font:11px -apple-system,"PingFang SC",sans-serif}
.sales-activity h4{display:flex;gap:12px;align-items:baseline}.sales-activity h4 time{margin-left:auto}.sales-orders{list-style:none;padding:0;margin:0}.sales-orders li{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 18px;padding:8px 0;border-bottom:1px solid var(--line);font-size:12px;min-width:0}.sales-orders li:last-child{border-bottom:0}.sales-order-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}.sales-orders b{font-size:13px;font-weight:600}.sales-orders time{color:var(--t2)}.sales-state{justify-self:end;color:var(--t2)}.sales-state.paid{color:var(--info)}.sales-state.refunded,.sales-state.refunding,.sales-state.partial_refund{color:var(--crit)}.sales-empty{display:flex;align-items:center;justify-content:center;min-height:100px;color:var(--t2);font-size:13px}.sales-error{font-size:12px;color:var(--crit);margin:12px 0 0;overflow-wrap:anywhere}
.sales-page-title{display:flex;align-items:center;gap:18px;flex-wrap:wrap;margin:6px 2px 20px}.sales-page-title .h1{margin:0}.sales-page-title>time{margin-left:auto}.sales-summary{padding:24px}.sales-page-charts{margin-top:var(--gap)}.sales-activity-full .sales-orders li{grid-template-columns:minmax(0,1fr) 120px 150px 100px;padding:11px 0}.sales-activity-full .sales-orders b{text-align:right}.sales-activity-full .sales-orders time{text-align:right}.sales-activity-full .sales-order-title{font-size:14px}
@media(max-width:1100px){.screen:has(.sales-dashboard){display:block;min-height:0}.sales-periods{gap:20px}.sales-period dl{gap:8px}.sales-period .sales-paid dd{font-size:23px}.sales-bottom{gap:20px}.sales-dashboard{padding:18px}.sales-header{flex-wrap:wrap}.sales-controls{gap:12px}}
@media(max-width:760px){.sales-periods{grid-template-columns:1fr;gap:18px}.sales-period{display:grid;grid-template-columns:74px minmax(0,1fr);gap:12px}.sales-period h4{display:block;margin:0}.sales-period h4 .sales-live{display:table;margin-top:6px}.sales-period dl{grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}.sales-period .sales-paid dd{font-size:25px}.sales-bottom{grid-template-columns:1fr;gap:20px}.sales-chart{height:150px}.sales-header>time{margin-left:auto}.sales-controls{width:100%;margin:0;justify-content:space-between}.sales-page-title>time{width:100%;margin:0}.sales-activity-full .sales-orders li{grid-template-columns:minmax(0,1fr) auto;gap:3px 12px}.sales-activity-full .sales-orders time{text-align:left}.sales-summary{padding:20px}}
/* 大屏首卡：平台多时换行，不把播放数截成「2..」 */
.plats{flex-wrap:wrap;row-gap:6px}
.plats .pl{flex:0 0 auto}
.pl span{overflow:visible;text-overflow:clip}

/* 档案的本地审核备注不参与发布。 */
.archive-notes form, .archive-notes fieldset { display: grid; gap: 10px; min-width: 0; }
.archive-notes p { color: var(--t3); }
.archive-notes label { display: grid; gap: 4px; }
.archive-notes input, .archive-notes textarea { box-sizing: border-box; width: 100%; font: inherit; padding: 8px; }
.archive-notes textarea { min-height: 64px; resize: vertical; }
.archive-notes fieldset > button { justify-self: start; }
`;

// ---------- console UI ----------
const HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>tinyprobe · 服务器监控中心</title>
<style>${MT_CSS}
/* ---- tinyprobe adaptations ---- */
:root{--input-bg:#f5f5f7;--input-fg:#1d1d1f}
:root[data-theme="dark"]{color-scheme:dark;--bg:#0d1117;--card:#161b22;--t1:#e6edf3;--t2:#8b949e;--t3:#6e7681;--line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.14);--accent:#58a6ff;--good:#3fb950;--info:#58a6ff;--warn:#d29922;--crit:#f85149;--input-bg:#0d1117;--input-fg:#e6edf3;--shadow:0 2px 12px rgba(0,0,0,.3)}
.view{display:none;padding:0 26px 26px;overflow:auto}.view.active{display:block}
.wrap.cards{grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:16px}
.node{background:var(--card);border-radius:var(--r);padding:18px 18px 14px;box-shadow:var(--shadow);min-width:0;position:relative;transition:transform .2s,box-shadow .2s;overflow:hidden}
.node:hover{transform:translateY(-2px);box-shadow:var(--shadow-h)}.node.off{opacity:.55}
.node::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--good)}.node.off::before{background:var(--t3)}
.node .top{display:flex;align-items:center;gap:8px;margin-bottom:12px;flex-wrap:wrap;padding:0}
.node .nm{font-weight:650;font-size:15px;color:var(--t1)}
.node .sub{color:var(--t2);font-size:11px;width:100%}
.flag{width:17px;height:12px;object-fit:cover;vertical-align:-2px;border-radius:2px;margin-right:4px;box-shadow:0 0 0 1px rgba(0,0,0,.1)}
.metrics{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.metric{background:var(--bg);border-radius:13px;padding:9px 11px}.k{color:var(--t2);font-size:11px}.v{font-weight:600;font-size:14px;color:var(--t1);font-variant-numeric:tabular-nums;margin-top:2px}
.bar{height:5px;border-radius:3px;background:rgba(0,0,0,.08);overflow:hidden;margin-top:6px}.bar>i{display:block;height:100%;background:var(--good);border-radius:3px}.bar.warn>i{background:var(--warn)}.bar.crit>i{background:var(--crit)}
:root[data-theme="dark"] .bar{background:rgba(255,255,255,.08)}
svg.spark{width:100%;height:42px;display:block;margin-top:10px}polyline{fill:none;stroke-width:1}.cpu{stroke:var(--accent)}.mem{stroke:var(--warn)}
.badge{font-size:11px;padding:2px 9px;border-radius:999px;background:var(--info-bg);color:var(--info)}.badge.ver{background:var(--good-bg);color:var(--good)}.badge.old{background:var(--warn-bg);color:var(--warn)}
.panel{margin-bottom:16px;max-width:920px}.panel h3{margin:0 0 4px;font-size:17px;font-weight:650;color:var(--t1)}
.hint{color:var(--t2);font-size:12px;line-height:1.6}.field{margin-bottom:14px}.field label{display:block;color:var(--t2);font-size:12px;margin-bottom:6px}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
input[type=text],input[type=password],select,textarea{background:var(--input-bg);color:var(--input-fg);border:1px solid var(--line2);border-radius:10px;padding:9px 12px;font:13px -apple-system,"PingFang SC",sans-serif;outline:none}
textarea.cmdbox{width:100%;min-height:110px;font:12px/1.6 ui-monospace,Menlo,monospace;resize:vertical}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:10px}th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line)}th{color:var(--t2);font-weight:500;font-size:12px}
.btn{background:var(--accent);color:#fff;border:0;border-radius:999px;padding:8px 18px;cursor:pointer;font-size:13px;font-weight:600}.btn.ghost{background:var(--bg);border:1px solid var(--line2);color:var(--t1)}
.toast{position:fixed;right:24px;bottom:24px;background:var(--t1);color:var(--card);padding:11px 18px;border-radius:12px;font-size:13px;display:none;z-index:99;box-shadow:var(--shadow-h)}
code{background:rgba(0,0,0,.06);padding:1px 6px;border-radius:5px;font-size:12px}:root[data-theme="dark"] code{background:rgba(255,255,255,.08)}
.empty{color:var(--t3);padding:56px;text-align:center;font-size:14px}
.iconbtn{background:var(--card);border:1px solid var(--line2);color:var(--t1);border-radius:999px;padding:6px 14px;cursor:pointer;font-size:12px}
.copyip{padding:3px 10px;font-size:11px;opacity:.75}.copyip:hover{opacity:1;color:var(--accent)}
.osico{font-size:15px;vertical-align:-1px;margin-right:2px}
.distro{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:5px;color:#fff;font-size:11px;font-weight:700;vertical-align:-3px;margin-right:5px}
.nav .tab{padding:6px 15px;cursor:pointer;color:var(--t2);border-radius:999px;font-size:13px;font-weight:500;white-space:nowrap}
.nav .tab.active{background:var(--card);color:var(--t1);font-weight:600;box-shadow:var(--shadow)}
</style></head><body>
<div class="bgfx"><i></i><i></i><i></i></div>
<div class="screen" id="app" style="display:flex;flex-direction:column;min-height:100vh">
 <div class="top" style="flex:none">
  <div class="logo">tiny<i>probe</i></div><div class="tag">服务器监控中心</div>
  <div class="nav" id="nav"><div class="tab active" data-v="hosts">主机</div><div class="tab" data-v="install">接入</div><div class="tab" data-v="update">更新</div></div>
  <div class="lights"><span class="light ok" id="statusLight">守护进程 运行中</span><button class="iconbtn" id="themeBtn" onclick="toggleTheme()">🌙 暗色</button><a class="iconbtn" href="/screen" target="_blank">大屏 ↗</a></div>
  <div class="clock"><span id="clock"></span><small id="meta">连接中…</small></div>
 </div>
 <div class="view active" id="v-hosts"><div class="wrap cards" id="wrap"></div></div>
 <div class="view" id="v-install">
  <div class="panel"><h3>一键接入新主机</h3>
   <div class="hint">控制台已根据你当前访问的地址自动填好 HUB / TOKEN / VERSION / REPO。<b>节点名留空即可</b>：agent 会用它的真实 IP 作为节点名自动接入（也可填固定名）。复制命令到目标服务器执行即可。</div>
   <div class="field" style="margin-top:14px"><label>节点名 NAME（留空 = 用服务器真实 IP 自动命名）</label><input type="text" id="i-name" placeholder="留空自动用 IP，或填 web-01"></div>
   <div class="field"><label>目标系统</label><div class="row"><label class="tag"><input type="radio" name="i-os" value="linux" checked onchange="genInstall()"> Linux</label><label class="tag"><input type="radio" name="i-os" value="windows" onchange="genInstall()"> Windows</label></div></div>
   <div class="field"><label>生成的安装命令</label><textarea id="i-cmd" readonly class="cmdbox"></textarea></div>
   <div class="row"><button class="btn" id="btn-copy">复制命令</button><button class="btn ghost" id="btn-gen">重新生成</button></div>
   <div id="i-info" class="hint" style="margin-top:12px"></div>
  </div>
 </div>
 <div class="view" id="v-update">
  <div class="panel"><h3>全局自动更新</h3>
   <div class="hint">版本列表来自 GitHub Releases，选择后自动拼接下载地址与 SHA256。开启后版本不符的探针下次上报即自动更新。</div>
   <div class="field" style="margin-top:14px"><label>目标版本（GitHub 已发布）</label><div class="row"><select id="c-version" style="flex:1"><option value="">加载中…</option></select><button class="btn ghost" onclick="loadReleases(true)">↻ 刷新版本</button></div></div>
   <div class="field"><label>管理令牌 admin-token</label><input type="password" id="c-admin" placeholder="留空则用浏览器会话已有的值"></div>
   <div class="row"><label class="tag"><input type="checkbox" id="c-armed"> 启用全局自动更新 (armed)</label><button class="btn" id="btn-save">保存并启用</button></div>
   <div id="cfg-msg" class="hint" style="margin-top:10px"></div>
  </div>
  <div class="panel"><h3>按主机单独更新</h3>
   <div class="hint">每台主机可独立选择目标版本，互不影响；点「更新」后该主机下次上报即收到指令。</div>
   <div class="field" style="margin-top:10px;max-width:420px"><label>管理令牌（与全局共用）</label><input type="password" id="h-admin" placeholder="输入管理令牌" oninput="syncAdmin(this.value)"></div>
   <table><thead><tr><th>主机(IP)</th><th>国家</th><th>架构</th><th>当前版本</th><th>目标版本</th><th>操作</th></tr></thead><tbody id="up-body"></tbody></table>
  </div>
 </div>
</div>
<div id="editModal" style="display:none;position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.35);align-items:center;justify-content:center">
 <div style="background:var(--card);border-radius:18px;padding:22px 24px;width:min(440px,92vw);box-shadow:var(--shadow-h)">
  <div style="font-size:17px;font-weight:650;margin-bottom:4px">编辑主机</div>
  <div class="hint" style="margin-bottom:12px">改名后 agent 用旧名上报仍会归到同一台（按 IP/旧名关联）。</div>
  <input type="hidden" id="ed-old">
  <div class="field"><label>节点名</label><input type="text" id="ed-name" class="inp" style="width:100%"></div>
  <div class="field"><label>当前版本（只读）</label><input type="text" id="ed-version" class="inp" style="width:100%" readonly></div>
  <div class="field"><label>目标更新版本（留空 = 不改；只能升不能降）</label><input type="text" id="ed-target" class="inp" style="width:100%" placeholder="例如 v2.3.0"></div>
  <div id="ed-msg" class="hint" style="color:var(--crit);min-height:18px"></div>
  <div class="row" style="margin-top:14px;justify-content:flex-end">
   <button class="btn ghost" onclick="closeEdit()">取消</button>
   <button class="btn ghost" id="ed-delete" onclick="document.getElementById('ed-old').value&&deleteHost(encodeURIComponent(document.getElementById('ed-old').value))">删除主机</button>
   <button class="btn" onclick="saveEdit()">保存</button>
  </div>
 </div>
</div>
<div class="toast" id="toast"></div>
<script>
const H=(v)=>String(v==null?'':v).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function flagImg(h){const g=h.geo||{};const c=(g.code||'').toLowerCase();return /^[a-z]{2}$/.test(c)?'<img src="/dl/flags/'+c+'.png" alt="'+H(g.country||c)+'" class="flag">':'🌐';}
function countryLabel(h){const g=h.geo||{};return flagImg(h)+' '+H(g.country||'');}
function hostName(h){return H(h.ip||h.name);}
// 系统图标：按 Linux 发行版显示彩色徽章，Windows 🪟 / macOS 🍎 / 其它 💻。
function osIcon(h){
 const p=String((h&&h.platform)||'').toLowerCase();
 const d=String((h&&h.distro)||'').toLowerCase();
 if(p.indexOf('windows')>=0)return '<span class="osico" title="Windows">🪟</span>';
 if(p.indexOf('darwin')>=0||p.indexOf('mac')>=0)return '<span class="osico" title="macOS">🍎</span>';
 if(p.indexOf('linux')>=0){
  const M={ubuntu:['#E95420','U'],debian:['#A80030','D'],centos:['#262577','C'],rocky:['#10A0E0','R'],almalinux:['#0E7A3C','A'],fedora:['#294172','F'],alpine:['#0D597F','A'],arch:['#1796D6','A'],opensuse:['#73BA25','S'],'opensuse-leap':['#73BA25','S'],sles:['#73BA25','S'],rhel:['#EE0000','R'],redhat:['#EE0000','R'],linuxmint:['#4C8C2B','M'],amzn:['#FF9900','A']};
  const m=M[d];
  if(m){const t=d.charAt(0).toUpperCase()+d.slice(1);return '<span class="distro" style="background:'+m[0]+'" title="'+H(t)+'">'+m[1]+'</span>'}
  return '<span class="osico" title="Linux">🐧</span>';
 }
 return '<span class="osico" title="未知系统">💻</span>';
}
// 点击复制 IP：优先 navigator.clipboard，fallback 用隐藏 textarea + execCommand。
async function copyIp(enc){
 const ip=decodeURIComponent(enc);
 try{
  if(navigator.clipboard&&navigator.clipboard.writeText){await navigator.clipboard.writeText(ip)}
  else{var ta=document.createElement('textarea');ta.value=ip;ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta)}
  toast('IP 已复制');
 }catch(e){
  try{var ta2=document.createElement('textarea');ta2.value=ip;ta2.style.position='fixed';ta2.style.opacity='0';document.body.appendChild(ta2);ta2.select();document.execCommand('copy');document.body.removeChild(ta2);toast('IP 已复制')}
  catch(e2){toast('复制失败: '+e2.message)}
 }
}
// 编辑模式：内联弹层，改节点名 / 指定更新版本 / 删除入口。
function openEdit(enc){
 const nm=decodeURIComponent(enc);
 const h=(window._hostMap||{})[nm]||{};
 document.getElementById('ed-old').value=nm;
 document.getElementById('ed-name').value=nm;
 document.getElementById('ed-version').value=h.version||'';
 document.getElementById('ed-target').value=h.targetVersion||'';
 document.getElementById('ed-msg').textContent='';
 document.getElementById('editModal').style.display='flex';
}
function closeEdit(){document.getElementById('editModal').style.display='none'}
async function saveEdit(){
 const oldName=document.getElementById('ed-old').value.trim();
 const newName=document.getElementById('ed-name').value.trim();
 const target=document.getElementById('ed-target').value.trim();
 const msg=document.getElementById('ed-msg');
 try{
  if(newName&&newName!==oldName){
   const r=await fetch('/api/host/rename',{method:'POST',headers:Object.assign({'Content-Type':'application/json'},cfgHeaders()),body:JSON.stringify({oldName:oldName,newName:newName})});
   const j=await r.json();if(!j.ok){msg.textContent=j.error||'改名失败';return}
  }
  if(target){
   const who=newName||oldName;
   const r2=await fetch('/api/update/host',{method:'POST',headers:Object.assign({'Content-Type':'application/json'},cfgHeaders()),body:JSON.stringify({name:who,version:target})});
   const j2=await r2.json();if(!j2.ok){msg.textContent=j2.error||'设置版本失败';return}
  }
  msg.style.color='var(--good)';msg.textContent='已保存';toast('已保存');
  setTimeout(()=>{closeEdit();load()},600);
 }catch(e){msg.style.color='var(--crit)';msg.textContent='失败: '+e.message}
}
function toast(m){const t=document.getElementById('toast');t.textContent=m;t.style.display='block';setTimeout(()=>t.style.display='none',2500)}
function bar(v){const c=v>=85?'crit':v>=65?'warn':'';return '<div class="bar '+c+'"><i style="width:'+Math.max(0,Math.min(100,v||0))+'%"></i></div>'}
function human(b){if(b==null)return '-';const u=['B','K','M','G','T'];let i=0;while(b>=1024&&i<u.length-1){b/=1024;i++}return b.toFixed(i?1:0)+u[i]}
function spark(h){if(!h||!h.length)return '';const w=100,hh=46,n=h.length;const mk=k=>h.map((p,i)=>(i/(n-1||1)*w).toFixed(1)+','+(hh-(p[k]||0)/100*hh).toFixed(1)).join(' ');return '<svg class="spark" viewBox="0 0 '+w+' '+hh+'" preserveAspectRatio="none"><polyline class="cpu" points="'+mk('cpu')+'"/><polyline class="mem" points="'+mk('m')+'"/></svg>'}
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
  else{window._hostMap={};s.hosts.forEach(h=>{window._hostMap[h.name]=h});w.innerHTML=s.hosts.map(h=>{
   const l=h.online?'<span class="light ok">在线</span>':'<span class="light bad">离线</span>';
   const vu=(s.update.version&&h.version&&h.version!==s.update.version)?'<span class="badge old">'+H(h.version)+'</span>':'<span class="badge ver">'+H(h.version||'?')+'</span>';
   const m=h.mem||{},d=h.disk||{},n=h.net||{};
   const encName=encodeURIComponent(h.name), encIp=encodeURIComponent(h.ip||h.name);
   return '<div class="node '+(h.online?'':'off')+'"><div class="top"><span class="nm">'+osIcon(h)+' '+hostName(h)+'</span><button class="iconbtn copyip" title="copy IP" onclick="copyIp(\\''+encIp+'\\')">⧉ IP</button>'+l+vu+'<button class="iconbtn" onclick="openEdit(\\''+encName+'\\')">编辑</button><button class="iconbtn" style="margin-left:auto;padding:3px 12px" onclick="deleteHost(\\''+encName+'\\')">删除</button><span class="sub">'+countryLabel(h)+' · '+H(h.arch||'')+' · '+H(h.cpus||'')+' 核 · 运行 '+Math.floor((h.uptime||0)/86400)+'天'+Math.floor((h.uptime||0)%86400/3600)+'时</span></div>'
    +'<div class="metrics"><div class="metric"><div class="k">CPU</div><div class="v">'+h.cpu+'%</div>'+bar(h.cpu)+'</div>'
    +'<div class="metric"><div class="k">内存</div><div class="v">'+m.percent+'% · '+human(m.used)+'/'+human(m.total)+'</div>'+bar(m.percent)+'</div>'
    +'<div class="metric"><div class="k">磁盘 '+H(d.path||'')+'</div><div class="v">'+d.percent+'% · '+human(d.used)+'/'+human(d.total)+'</div>'+bar(d.percent)+'</div>'
    +'<div class="metric"><div class="k">网络</div><div class="v">↓'+human(n.rx)+'/s ↑'+human(n.tx)+'/s</div></div></div>'+spark(h.history)+'</div>'
  }).join('');}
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
 const name=document.getElementById('i-name').value.trim();
  const osEl=document.querySelector('input[name="i-os"]:checked');
  const os=osEl?osEl.value:'linux';
 try{
  const r=await fetch('/api/bootstrap?name='+encodeURIComponent(name)+'&os='+os);
  const j=await r.json();
  document.getElementById('i-cmd').value=j.command||'';
  document.getElementById('i-info').innerHTML='目标系统 <b>'+H(os)+'</b> · 控制端 <b>'+H(j.hubBase)+'</b> · 版本 <b>'+H(j.version)+'</b> · 令牌 <b>'+(j.hasToken?'已自动填入':'未启用')+'</b>'+(j.nameFromIp?'<br>节点名留空：agent 将用<b>真实 IP</b> 自动命名':'')+'<br>命令里的 <code>HUB</code> 就是你访问本控制台的地址，无需再手改。';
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
<title>tinyprobe · 中控大屏</title>
<style>${MT_CSS}
/* ---- tinyprobe big-screen adaptations ---- */
:root{--input-bg:#f5f5f7}
:root[data-theme="dark"]{color-scheme:dark;--bg:#0d1117;--card:#161b22;--t1:#e6edf3;--t2:#8b949e;--t3:#6e7681;--line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.14);--accent:#58a6ff;--good:#3fb950;--info:#58a6ff;--warn:#d29922;--crit:#f85149;--input-bg:#0d1117}
body{height:100vh;overflow:hidden;display:flex;flex-direction:column}
.screen{display:flex;flex-direction:column;height:100vh;overflow:hidden}
.top{flex:none}
.board{flex:1;min-height:0;display:grid;grid-template-columns:minmax(240px,300px) 1fr minmax(240px,300px);gap:16px;padding:16px 22px;overflow:hidden}
.kpi-row{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;min-height:0}
.kpi{background:var(--card);border-radius:var(--r);box-shadow:var(--shadow);padding:18px;display:flex;flex-direction:column;align-items:center;justify-content:center;position:relative;overflow:hidden}
.kpi::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--accent)}
.kpi:nth-child(2)::before{background:var(--good)}.kpi:nth-child(3)::before{background:var(--warn)}.kpi:nth-child(4)::before{background:var(--info)}
.kpi .num{font:650 44px/1 -apple-system,"SF Pro Display",sans-serif;letter-spacing:-.03em;color:var(--t1)}
.kpi .lbl{font-size:12px;color:var(--t2);margin-top:10px}
.kpi .unit{font-size:15px;color:var(--t3);margin-left:2px}
.charts{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:16px;flex:1;min-height:0}
.panel.chart{display:flex;flex-direction:column;min-height:0}
.chart svg{width:100%;height:100%;flex:1;min-height:120px}
.col{display:flex;flex-direction:column;gap:16px;min-height:0}
.col .panel{display:flex;flex-direction:column;min-height:0;flex:1}
.donut-wrap{display:flex;align-items:center;gap:10px;flex:1}
.donut{width:112px;height:112px;flex:0 0 112px}
.legend{flex:1;font-size:12px}.legend div{display:flex;justify-content:space-between;padding:3px 0;color:var(--t2)}
.legend b{color:var(--t1);font-variant-numeric:tabular-nums}
.bars{flex:1;display:flex;flex-direction:column;justify-content:space-around}
.brow{font-size:11px}.brow .t{display:flex;justify-content:space-between;color:var(--t2);margin-bottom:3px}
.btrack{height:7px;background:rgba(0,0,0,.08);border-radius:4px;overflow:hidden}.bfill{height:100%;border-radius:4px;transition:width .6s}
:root[data-theme="dark"] .btrack{background:rgba(255,255,255,.1)}
.alerts{flex:1;overflow:auto;font-size:12px}.alert{padding:8px 10px;margin-bottom:7px;border-left:3px solid var(--warn);background:var(--warn-bg,#fff1dc);border-radius:9px;color:var(--t1)}
.alert.crit{border-color:var(--crit);background:var(--crit-bg,#fde8ea)}
.alert .tm{color:var(--t3);font-size:10px;margin-right:6px}
.ok-empty{color:var(--good);font-size:12px;text-align:center;padding:20px 0}
.rank{flex:1;overflow:auto;font-size:12px}.rk{display:flex;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid var(--line)}
.rk .n{width:18px;color:var(--t3);text-align:center}.rk .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--t1)}
.rk .mini{width:70px;height:6px;background:rgba(0,0,0,.08);border-radius:3px;overflow:hidden}.rk .mini i{display:block;height:100%}.rk .v{width:40px;text-align:right;font-variant-numeric:tabular-nums;color:var(--accent)}
.flag{width:17px;height:12px;object-fit:cover;vertical-align:-2px;border-radius:2px;margin-right:4px;box-shadow:0 0 0 1px rgba(0,0,0,.1)}
.distro{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:5px;color:#fff;font-size:11px;font-weight:700;vertical-align:-3px;margin-right:5px}
.archbar{display:flex;flex-wrap:wrap;gap:7px}.ach{font-size:11px;padding:4px 10px;border:1px solid var(--line2);border-radius:999px;color:var(--t2)}.ach b{color:var(--accent);margin-left:5px}
.theme-btn{cursor:pointer}
</style></head><body>
<div class="bgfx"><i></i><i></i><i></i></div>
<div class="screen">
 <div class="top">
  <div class="logo">tiny<i>probe</i></div><div class="tag">服务器监控中心</div>
  <div class="lights"><span class="light ok" id="statusLight">系统运行中</span><button class="theme-btn nav" id="themeBtn" onclick="toggleTheme()" style="padding:5px 14px;border:1px solid var(--line2);background:var(--card);border-radius:999px">🌙 暗色</button><a class="nav" href="/" style="padding:5px 14px;border:1px solid var(--line2);border-radius:999px;background:var(--card)">返回控制台</a></div>
  <div class="clock"><span id="clock"></span><small id="date">----</small></div>
 </div>
 <div class="board">
  <div class="col">
   <div class="panel" style="flex:0 0 190px"><div class="ph"><h3>在线状态</h3><span class="note" id="onlint">ONLINE / TOTAL</span></div><div class="donut-wrap"><svg class="donut" viewBox="0 0 42 42"><circle cx="21" cy="21" r="15.9" fill="none" stroke="rgba(128,128,128,.15)" stroke-width="4"></circle><circle id="donutArc" cx="21" cy="21" r="15.9" fill="none" stroke="var(--good)" stroke-width="4" stroke-dasharray="0 100" stroke-linecap="round" transform="rotate(-90 21 21)"></circle></svg><div class="legend" id="onlLegend"></div></div></div>
   <div class="panel" style="flex:0 0 200px"><div class="ph"><h3>集群资源</h3><span class="note">CLUSTER LOAD</span></div><div class="bars" id="resBars"></div></div>
   <div class="panel"><div class="ph"><h3>架构分布</h3><span class="note">ARCH</span></div><div class="archbar" id="archBar"></div></div>
  </div>
  <div class="col" style="grid-column:2">
   <div class="kpi-row">
    <div class="kpi"><div class="num" id="kHosts">0</div><div class="lbl">主机总数</div></div>
    <div class="kpi"><div class="num" id="kOnline">0</div><div class="lbl">在线节点</div></div>
    <div class="kpi"><div class="num" id="kCpu">0<span class="unit">%</span></div><div class="lbl">平均 CPU</div></div>
    <div class="kpi"><div class="num" id="kMem">0<span class="unit">%</span></div><div class="lbl">平均内存</div></div>
   </div>
   <div class="charts">
    <div class="panel chart"><div class="ph"><h3>CPU 使用趋势</h3><span class="note">ALL NODES AVG</span></div><svg id="cpuChart" viewBox="0 0 100 40" preserveAspectRatio="none"></svg></div>
    <div class="panel chart"><div class="ph"><h3>内存使用趋势</h3><span class="note">ALL NODES AVG</span></div><svg id="memChart" viewBox="0 0 100 40" preserveAspectRatio="none"></svg></div>
   </div>
  </div>
  <div class="col">
   <div class="panel" style="flex:0 0 230px"><div class="ph"><h3>实时告警</h3><span class="note" id="alertCount">0</span></div><div class="alerts" id="alerts"></div></div>
   <div class="panel"><div class="ph"><h3>CPU 负载 TOP</h3><span class="note">TOP NODES</span></div><div class="rank" id="rank"></div></div>
  </div>
 </div>
</div>
<script>
const H=v=>String(v==null?'':v).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const flagImg=h=>{const g=h.geo||h||{};const c=(g.code||'').toLowerCase();return /^[a-z]{2}$/.test(c)?'<img src="/dl/flags/'+c+'.png" alt="'+H(g.country||c)+'" class="flag">':'🌐';};
const countryLabel=g=>flagImg(g)+' '+H((g&&g.country)||'');
const hostName=h=>H(h.ip||h.name);
const geoFlag=h=>{const base=H(h.ip||h.name);return flagImg(h)+' '+osIcon(h)+' '+base;};
function osIcon(h){const p=String((h&&h.platform)||'').toLowerCase(),d=String((h&&h.distro)||'').toLowerCase();if(p.indexOf('windows')>=0)return '🪟';if(p.indexOf('darwin')>=0||p.indexOf('mac')>=0)return '🍎';if(p.indexOf('linux')>=0){const M={ubuntu:['#E95420','U'],debian:['#A80030','D'],centos:['#262577','C'],rocky:['#10A0E0','R'],almalinux:['#0E7A3C','A'],fedora:['#294172','F'],alpine:['#0D597F','A'],arch:['#1796D6','A'],opensuse:['#73BA25','S'],'opensuse-leap':['#73BA25','S'],sles:['#73BA25','S'],rhel:['#EE0000','R'],redhat:['#EE0000','R'],linuxmint:['#4C8C2B','M'],amzn:['#FF9900','A']},m=M[d];if(m)return '<span class="distro" style="background:'+m[0]+'" title="'+H(d.charAt(0).toUpperCase()+d.slice(1))+'">'+m[1]+'</span>';return '🐧'}return '💻';}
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
    // Optional version segment is ignored: /dl/v2.3.0/probe-linux-amd64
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
