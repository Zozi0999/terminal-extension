'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');

let pty = null;
let usePty = false;
try {
  pty = require('node-pty');
  usePty = true;
} catch (_) {
  usePty = false;
}

const PORT = parseInt(process.env.TERM_TUNNEL_PORT || '4050', 10) || 4050;
const SERVER_VERSION = '2026-12-01-zoz-v2';
const HOST_DIR = __dirname;
const EXT_DIR = path.resolve(__dirname, '..');
const STATE_FILE = process.env.TERM_TUNNEL_STATE_FILE
  || (PORT === 4050 ? path.join(HOST_DIR, 'tunnel-state.json') : path.join(HOST_DIR, `tunnel-state-${PORT}.json`));
const TUNNEL_LOG_FILE = path.join(HOST_DIR, 'cloudflared-tunnel.log');
const TUNNEL_STDERR_FILE = path.join(HOST_DIR, 'cloudflared-stderr.log');
const REMOTE_HTML_FILE = path.join(HOST_DIR, 'remote.html');
const MAX_SCROLLBACK_CHARS = 120 * 1024;
const MAX_SESSIONS = 16;

function generatePin() {
  return String(crypto.randomInt(100000, 1000000));
}

function loadState() {
  const fallback = {
    active: false,
    url: '',
    pin: generatePin(),
    cloudflaredPid: null,
    serverPid: process.pid,
    port: PORT,
    startedAt: null
  };
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      return {
        ...fallback,
        ...raw,
        pin: (raw && typeof raw.pin === 'string' && /^\d{6}$/.test(raw.pin)) ? raw.pin : fallback.pin,
        serverPid: process.pid,
        port: PORT
      };
    }
  } catch (_) {}
  return fallback;
}

const state = loadState();
function saveState() {
  state.serverPid = process.pid;
  state.port = PORT;
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (_) {}
}
saveState();

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function pathExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (_) {
    return false;
  }
}

function resolveValidCwd(rawCwd) {
  let clean = String(rawCwd || '').trim();
  while ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
    clean = clean.slice(1, -1).trim();
  }
  if (clean) {
    try {
      const resolved = path.resolve(clean);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        return resolved;
      }
    } catch (_) {}
  }
  return process.env.USERPROFILE || process.env.HOME || 'C:\\';
}

function normalizeShellName(rawShell) {
  const s = String(rawShell || '').trim().toLowerCase();
  if (!s || s === 'powershell' || s === 'powershell.exe') return 'powershell.exe';
  if (s === 'pwsh' || s === 'pwsh.exe' || s === 'powershell7') return 'pwsh.exe';
  if (s === 'cmd' || s === 'cmd.exe') return 'cmd.exe';
  if (s === 'wsl' || s === 'ubuntu' || s === 'ubuntu-wsl' || s === 'bash') return 'ubuntu-wsl';
  return 'powershell.exe';
}

function cleanSessionId(sessionId) {
  return String(sessionId || 'remote_main').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'remote_main';
}

function resolveShellPath(shellName) {
  const normalized = normalizeShellName(shellName);
  if (normalized === 'pwsh.exe') {
    const userProfile = process.env.USERPROFILE || 'C:\\Users\\user';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const candidates = [
      path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
      path.join(programFiles, 'PowerShell', '7.6.3', 'pwsh.exe'),
      path.join(programFilesX86, 'PowerShell', '7', 'pwsh.exe'),
      path.join(userProfile, 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'pwsh.exe')
    ];
    for (const p of candidates) {
      if (pathExists(p)) return p;
    }
    try {
      const out = execSync('where pwsh', { timeout: 3000 }).toString().trim().split(/\r?\n/).find(l => l && !l.includes('WindowsApps'));
      if (out) return out.trim();
    } catch (_) {}
    return 'pwsh.exe';
  }
  return normalized;
}

function resolveWslPath() {
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const p = path.join(sysRoot, 'System32', 'wsl.exe');
  return pathExists(p) ? p : 'wsl.exe';
}

function getCloudflaredBin() {
  const localExt = path.join(HOST_DIR, 'bin', 'cloudflared.exe');
  if (fs.existsSync(localExt)) return localExt;
  const zozBin = 'C:\\Users\\user\\zoz-router\\bin\\cloudflared.exe';
  if (fs.existsSync(zozBin)) return zozBin;
  return 'cloudflared';
}

function extractTunnelUrlFromLog() {
  for (const logPath of [TUNNEL_LOG_FILE, TUNNEL_STDERR_FILE]) {
    try {
      if (!fs.existsSync(logPath)) continue;
      const txt = fs.readFileSync(logPath, 'utf8');
      const matches = txt.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/g);
      if (matches && matches.length > 0) return matches[matches.length - 1];
    } catch (_) {}
  }
  return '';
}

function hasRegisteredConnection() {
  for (const logPath of [TUNNEL_LOG_FILE, TUNNEL_STDERR_FILE]) {
    try {
      if (!fs.existsSync(logPath)) continue;
      const txt = fs.readFileSync(logPath, 'utf8');
      if (txt.includes('Registered tunnel connection')) return true;
    } catch (_) {}
  }
  return false;
}

const qrCache = new Map();
async function generateQrDataUrl(text) {
  if (!text) return '';
  if (qrCache.has(text)) return qrCache.get(text);
  try {
    const QRCode = require('qrcode');
    const dataUrl = await QRCode.toDataURL(text, { width: 280, margin: 2 });
    qrCache.set(text, dataUrl);
    return dataUrl;
  } catch (_) {}
  try {
    const qrApi = `https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=${encodeURIComponent(text)}`;
    const res = await fetch(qrApi, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 100) {
        const dataUrl = `data:image/png;base64,${buf.toString('base64')}`;
        qrCache.set(text, dataUrl);
        return dataUrl;
      }
    }
  } catch (_) {}
  return '';
}

let tunnelStartPromise = null;
async function startTunnel() {
  if (tunnelStartPromise) return tunnelStartPromise;

  const existingUrl = state.url || extractTunnelUrlFromLog();
  if (state.cloudflaredPid && isPidAlive(state.cloudflaredPid) && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(existingUrl)) {
    state.active = true;
    state.url = existingUrl;
    saveState();
    return getStatusPayload();
  }

  tunnelStartPromise = (async () => {
    stopCloudflaredProcessOnly();
    try { fs.writeFileSync(TUNNEL_LOG_FILE, '', 'utf8'); } catch (_) {}
    try { fs.writeFileSync(TUNNEL_STDERR_FILE, '', 'utf8'); } catch (_) {}

    const bin = getCloudflaredBin();
    const args = ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate', '--logfile', TUNNEL_LOG_FILE];
    const errFd = fs.openSync(TUNNEL_STDERR_FILE, 'w');
    let child;
    try {
      child = spawn(bin, args, {
        windowsHide: true,
        detached: true,
        stdio: ['ignore', errFd, errFd]
      });
    } finally {
      try { fs.closeSync(errFd); } catch (_) {}
    }

    let childExited = false;
    let exitCode = null;
    child.on('exit', (code) => {
      childExited = true;
      exitCode = code;
    });
    child.unref();

    state.cloudflaredPid = child.pid;
    state.active = false;
    state.url = '';
    saveState();

    const startTs = Date.now();
    const deadline = startTs + 30000;
    let foundUrl = '';
    while (Date.now() < deadline) {
      foundUrl = extractTunnelUrlFromLog();
      if (foundUrl) break;
      if (childExited || (!isPidAlive(child.pid) && Date.now() > startTs + 1500)) break;
      await new Promise(r => setTimeout(r, 400));
    }

    if (!foundUrl) {
      let stderrTail = '';
      try {
        if (fs.existsSync(TUNNEL_STDERR_FILE)) {
          stderrTail = fs.readFileSync(TUNNEL_STDERR_FILE, 'utf8').trim().slice(-300);
        }
      } catch (_) {}
      stopCloudflaredProcessOnly();
      const suffix = stderrTail ? ` (${stderrTail.replace(/\s+/g, ' ')})` : (exitCode !== null ? ` (exit code ${exitCode})` : '');
      throw new Error(`Waktu tunggu pembuatan Cloudflare Tunnel habis.${suffix}`);
    }

    const regDeadline = Date.now() + 4000;
    while (Date.now() < regDeadline && !hasRegisteredConnection()) {
      if (childExited) break;
      await new Promise(r => setTimeout(r, 250));
    }

    state.url = foundUrl;
    state.active = true;
    state.startedAt = new Date().toISOString();
    saveState();
    return getStatusPayload();
  })();

  try {
    return await tunnelStartPromise;
  } finally {
    tunnelStartPromise = null;
  }
}

function stopCloudflaredProcessOnly() {
  const pid = Number(state.cloudflaredPid);
  if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /F /PID ${pid} /T`, { stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch (_) {}
  }
  state.active = false;
  state.url = '';
  state.cloudflaredPid = null;
  state.startedAt = null;
  saveState();
}

function stopTunnel() {
  stopCloudflaredProcessOnly();
  return getStatusPayload();
}

// Persistent PTY sessions
const sessions = new Map();

function broadcastToSession(session, extPayloadObj, zozPayloadObj, excludeSocket = null) {
  const extBuf = extPayloadObj ? Buffer.from(JSON.stringify(extPayloadObj), 'utf8') : null;
  const zozStr = zozPayloadObj ? JSON.stringify(zozPayloadObj) : '';
  const zozBuf = zozStr ? Buffer.from(zozStr, 'utf8') : null;

  for (const sock of Array.from(session.clients)) {
    if (sock === excludeSocket) continue;
    if (sock.destroyed || !sock.writable) {
      session.clients.delete(sock);
      continue;
    }
    const buf = sock._protoMode === 'zoz' ? zozBuf : extBuf;
    if (buf) sendWsFrame(sock, 0x1, buf);
  }

  if (zozStr && session.sseClients) {
    const sseChunk = `data: ${zozStr}\n\n`;
    for (const sseRes of Array.from(session.sseClients)) {
      if (sseRes.writableEnded || sseRes.destroyed) {
        session.sseClients.delete(sseRes);
        continue;
      }
      try {
        sseRes.write(sseChunk);
      } catch (_) {
        session.sseClients.delete(sseRes);
      }
    }
  }
}

function writeToSessionProc(session, data) {
  if (!session || !session.proc || typeof data !== 'string' || !data.length) return false;
  session.lastActivity = Date.now();
  session.lastInputAt = session.lastActivity;
  try {
    if (session.usePty) {
      session.proc.write(data);
    } else if (session.proc.stdin && session.proc.stdin.writable) {
      session.proc.stdin.write(data);
    } else {
      return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

function resizeSessionPty(session, cols, rows, excludeSocket = null) {
  const nc = Math.max(20, Math.min(300, parseInt(cols, 10) || 80));
  const nr = Math.max(8, Math.min(200, parseInt(rows, 10) || 24));
  session.cols = nc;
  session.rows = nr;
  if (session.usePty && session.proc && typeof session.proc.resize === 'function') {
    try { session.proc.resize(nc, nr); } catch (_) {}
  }
  broadcastToSession(session, null, { type: 'pty-resize', cols: nc, rows: nr }, excludeSocket);
  return { cols: nc, rows: nr };
}

function killSessionById(sessionId) {
  const cleanId = cleanSessionId(sessionId);
  const session = sessions.get(cleanId);
  if (!session) return false;
  try { session.proc?.kill?.(); } catch (_) {}
  for (const sock of Array.from(session.clients)) {
    try { sendWsClose(sock, 1000, 'Session killed'); } catch (_) {}
  }
  session.clients.clear();
  for (const sseRes of Array.from(session.sseClients || [])) {
    try { if (!sseRes.writableEnded) sseRes.end(); } catch (_) {}
  }
  session.sseClients?.clear?.();
  sessions.delete(cleanId);
  return true;
}

function getOrCreateSession(sessionId, shellName = 'powershell.exe', cols = 80, rows = 24, reqCwd = '') {
  const cleanId = cleanSessionId(sessionId);
  const normalizedShell = normalizeShellName(shellName);
  if (sessions.has(cleanId)) {
    const s = sessions.get(cleanId);
    s.lastActivity = Date.now();
    return s;
  }
  if (sessions.size >= MAX_SESSIONS) {
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [k, v] of sessions.entries()) {
      const activeCount = v.clients.size + (v.sseClients ? v.sseClients.size : 0);
      if (activeCount === 0 && v.lastActivity < oldestTs) {
        oldestTs = v.lastActivity;
        oldestKey = k;
      }
    }
    if (oldestKey) {
      killSessionById(oldestKey);
    }
  }

  let resolvedShell;
  let shellArgs = [];
  if (normalizedShell === 'ubuntu-wsl') {
    resolvedShell = resolveWslPath();
    shellArgs = ['-d', 'Ubuntu'];
  } else {
    resolvedShell = resolveShellPath(normalizedShell);
  }

  const cwd = resolveValidCwd(reqCwd);
  const session = {
    id: cleanId,
    shell: normalizedShell,
    cwd,
    cols: Math.max(20, Math.min(300, Number(cols) || 80)),
    rows: Math.max(8, Math.min(200, Number(rows) || 24)),
    proc: null,
    usePty,
    scrollback: '',
    clients: new Set(),
    sseClients: new Set(),
    autoEnter: false,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    lastInputAt: Date.now()
  };

  const broadcastOutput = (chunk) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    session.scrollback = (session.scrollback + str).slice(-MAX_SCROLLBACK_CHARS);
    session.lastActivity = Date.now();
    broadcastToSession(session, { type: 'output', data: str }, { type: 'data', data: str });
  };

  const handleProcExit = () => {
    broadcastToSession(
      session,
      { type: 'output', data: '\r\n[Sesi terminal berakhir]\r\n' },
      { type: 'data', data: '\r\n[Sesi terminal berakhir]\r\n' }
    );
    for (const sock of Array.from(session.clients)) {
      try { sendWsClose(sock, 1000, 'Session exited'); } catch (_) {}
    }
    session.clients.clear();
    for (const sseRes of Array.from(session.sseClients)) {
      try { if (!sseRes.writableEnded) sseRes.end(); } catch (_) {}
    }
    session.sseClients.clear();
    sessions.delete(cleanId);
  };

  if (usePty && pty) {
    const proc = pty.spawn(resolvedShell, shellArgs, {
      name: 'xterm-256color',
      cols: session.cols,
      rows: session.rows,
      cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor'
      }
    });
    proc.onData(broadcastOutput);
    proc.on('exit', handleProcExit);
    session.proc = proc;
  } else {
    const args = (resolvedShell.toLowerCase().includes('powershell') || resolvedShell.toLowerCase().includes('pwsh'))
      ? ['-NoLogo', '-NoExit']
      : shellArgs;
    const proc = spawn(resolvedShell, args, {
      cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor'
      }
    });
    proc.stdout.on('data', broadcastOutput);
    proc.stderr.on('data', broadcastOutput);
    proc.on('exit', handleProcExit);
    session.proc = proc;
  }

  sessions.set(cleanId, session);
  return session;
}

function sendWsFrame(socket, opcode, payloadBuf) {
  if (!socket || socket.destroyed || !socket.writable) return;
  const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  try {
    socket.write(Buffer.concat([header, data]));
  } catch (_) {}
}

function sendWsClose(socket, code = 1000, reason = '') {
  if (!socket || socket.destroyed) return;
  const reasonBuf = Buffer.from(String(reason || ''), 'utf8');
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  sendWsFrame(socket, 0x8, payload);
  try { socket.end(); } catch (_) {}
}

function isLocalRequest(req) {
  const hdrs = req.headers || {};
  if (hdrs['cf-connecting-ip'] || hdrs['cf-ray'] || hdrs['x-forwarded-for'] || hdrs['x-forwarded-host'] || hdrs['forwarded']) {
    return false;
  }
  const addr = String(req.socket?.remoteAddress || '').toLowerCase();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function parseCookies(cookieHeader) {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function safeEqualPin(candidate, expected) {
  const a = Buffer.from(String(candidate || '').trim(), 'utf8');
  const b = Buffer.from(String(expected || '').trim(), 'utf8');
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function buildCorsHeaders(req) {
  const origin = req && req.headers ? req.headers.origin : '';
  const reqHeaders = req && req.headers ? req.headers['access-control-request-headers'] : '';
  const headers = {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': reqHeaders || 'Content-Type, Authorization, x-terminal-pin, X-Terminal-Pin, x-session-id, X-Session-ID, x-user-id, X-User-ID, x-user-token, X-User-Token',
    'Access-Control-Max-Age': '86400'
  };
  if (origin) {
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Vary'] = 'Origin';
  }
  if (String(req?.headers?.['access-control-request-private-network'] || '').toLowerCase() === 'true') {
    headers['Access-Control-Allow-Private-Network'] = 'true';
  }
  return headers;
}

function buildPinSetCookie(req, pin) {
  const xfProto = String(req?.headers?.['x-forwarded-proto'] || '').toLowerCase();
  const cfVisitor = String(req?.headers?.['cf-visitor'] || '').toLowerCase();
  const isHttps = xfProto === 'https' || cfVisitor.includes('https');
  const encoded = encodeURIComponent(pin);
  if (isHttps) {
    return `zoz_remote_pin=${encoded}; Path=/; HttpOnly; SameSite=None; Secure`;
  }
  return `zoz_remote_pin=${encoded}; Path=/; HttpOnly; SameSite=Lax`;
}

function isAuthorized(req, reqUrl, body = null) {
  if (isLocalRequest(req)) return true;
  const queryPin = reqUrl.searchParams.get('pin') || '';
  const headerPin = req.headers['x-terminal-pin'] || '';
  const bodyPin = (body && typeof body.pin === 'string') ? body.pin : '';
  const cookies = parseCookies(req.headers.cookie);
  const cookiePin = cookies.ext_term_pin || '';
  const zozCookiePin = cookies.zoz_remote_pin || '';
  return safeEqualPin(queryPin, state.pin) ||
    safeEqualPin(headerPin, state.pin) ||
    safeEqualPin(bodyPin, state.pin) ||
    safeEqualPin(cookiePin, state.pin) ||
    safeEqualPin(zozCookiePin, state.pin);
}

function runShellExecCommand(command, shellType, cwd) {
  return new Promise((resolve) => {
    const normalized = normalizeShellName(shellType);
    let exe = resolveShellPath(normalized);
    let args;
    if (normalized === 'cmd.exe') {
      args = ['/d', '/c', command];
    } else if (normalized === 'ubuntu-wsl') {
      exe = resolveWslPath();
      args = ['-d', 'Ubuntu', 'bash', '-c', command];
    } else {
      args = ['-NoProfile', '-NonInteractive', '-Command', command];
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(exe, args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, TERM: 'xterm-256color' }
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch (_) {}
      resolve({ success: false, output: stdout + stderr + '\n[Timeout 15s]', stdout, stderr, cwd, exitCode: 124 });
    }, 15000);

    child.stdout?.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ success: false, output: err.message, stdout, stderr: err.message, cwd, exitCode: 1 });
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const exitCode = Number.isInteger(code) ? code : 0;
      resolve({ success: exitCode === 0, output: stdout + stderr, stdout, stderr, cwd, exitCode });
    });
  });
}

async function getStatusPayload() {
  const pidAlive = isPidAlive(state.cloudflaredPid);
  const urlNow = state.url || (pidAlive ? extractTunnelUrlFromLog() : '');
  const active = Boolean(pidAlive && urlNow);
  if (!pidAlive && state.active) {
    state.active = false;
    state.cloudflaredPid = null;
    state.url = '';
    saveState();
  } else if (active && urlNow !== state.url) {
    state.url = urlNow;
    state.active = true;
    saveState();
  }
  const tunnelUrl = active ? urlNow : '';
  const wssUrl = tunnelUrl ? tunnelUrl.replace(/^http/i, 'ws') : '';
  const pairingUrl = tunnelUrl
    ? `${tunnelUrl}/?pin=${encodeURIComponent(state.pin)}&remote_host=${encodeURIComponent(wssUrl)}`
    : '';
  const qrDataUrl = pairingUrl ? await generateQrDataUrl(pairingUrl) : '';
  return {
    active,
    tunnelUrl,
    wssUrl,
    pairingUrl,
    pin: state.pin,
    qrDataUrl,
    startedAt: state.startedAt,
    port: PORT,
    serverPid: process.pid,
    serverVersion: SERVER_VERSION,
    sessions: Array.from(sessions.values()).map(s => ({ id: s.id, shell: s.shell, cwd: s.cwd, cols: s.cols, rows: s.rows, clients: s.clients.size + s.sseClients.size }))
  };
}

function sendJson(res, status, obj, extraHeaders = {}, req = null) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...(req ? buildCorsHeaders(req) : {}),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 65536) req.destroy();
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (_) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function serveStaticFile(res, filePath, contentType, req = null) {
  try {
    const data = fs.readFileSync(filePath);
    res.writeHead(200, {
      ...(req ? buildCorsHeaders(req) : {}),
      'Content-Type': contentType,
      'Cache-Control': 'no-store'
    });
    res.end(data);
  } catch (err) {
    res.writeHead(404, {
      ...(req ? buildCorsHeaders(req) : {}),
      'Content-Type': 'text/plain; charset=utf-8'
    });
    res.end('Not Found');
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const pathname = reqUrl.pathname;
  const method = (req.method || 'GET').toUpperCase();
  const replyJson = (status, obj, extraHeaders = {}) => sendJson(res, status, obj, extraHeaders, req);

  if (method === 'OPTIONS') {
    res.writeHead(204, buildCorsHeaders(req));
    res.end();
    return;
  }

  if (method === 'GET' && (pathname === '/' || pathname === '/remote.html')) {
    return serveStaticFile(res, REMOTE_HTML_FILE, 'text/html; charset=utf-8', req);
  }
  if (method === 'GET' && pathname === '/xterm.js') {
    return serveStaticFile(res, path.join(EXT_DIR, 'xterm.js'), 'application/javascript; charset=utf-8', req);
  }
  if (method === 'GET' && pathname === '/xterm.css') {
    return serveStaticFile(res, path.join(EXT_DIR, 'xterm.css'), 'text/css; charset=utf-8', req);
  }
  if (method === 'GET' && pathname === '/addon-fit.js') {
    return serveStaticFile(res, path.join(EXT_DIR, 'addon-fit.js'), 'application/javascript; charset=utf-8', req);
  }

  if (method === 'GET' && (pathname === '/api/ping' || pathname === '/api/health')) {
    const isRemote = !isLocalRequest(req);
    const authed = isAuthorized(req, reqUrl);
    const exposePaths = !isRemote || authed;
    const userHome = process.env.USERPROFILE || process.env.HOME || 'C:\\';
    const extraHeaders = (isRemote && authed) ? { 'Set-Cookie': buildPinSetCookie(req, state.pin) } : {};
    return replyJson(200, {
      ok: true,
      status: 'healthy',
      time: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      cwd: exposePaths ? userHome : undefined,
      userHome: exposePaths ? userHome : undefined,
      workspaceRoot: exposePaths ? userHome : undefined,
      mode: 'extension-tunnel',
      uptime: process.uptime(),
      isRemote,
      tunnelActive: Boolean(state.active && isPidAlive(state.cloudflaredPid)),
      authenticated: authed
    }, extraHeaders);
  }

  if (method === 'GET' && pathname === '/api/terminal/tunnel-info') {
    const isLocal = isLocalRequest(req);
    const authed = isAuthorized(req, reqUrl);
    const status = await getStatusPayload();
    const extraHeaders = (!isLocal && authed) ? { 'Set-Cookie': buildPinSetCookie(req, state.pin) } : {};
    return replyJson(200, {
      active: status.active,
      tunnelUrl: status.tunnelUrl,
      wssUrl: status.wssUrl,
      pairingUrl: isLocal ? status.pairingUrl : '',
      pin: isLocal ? status.pin : undefined,
      requiresPin: !isLocal && !authed,
      authenticated: isLocal || authed,
      startedAt: status.startedAt
    }, extraHeaders);
  }

  if (method === 'GET' && pathname === '/api/terminal/sessions') {
    if (!isAuthorized(req, reqUrl)) return replyJson(401, { error: 'PIN diperlukan' });
    return replyJson(200, {
      sessions: Array.from(sessions.values()).map(s => ({
        id: s.id,
        shell: s.shell,
        cwd: s.cwd,
        cols: s.cols,
        rows: s.rows,
        clientsCount: s.clients.size + s.sseClients.size,
        createdAt: s.createdAt,
        lastActivity: s.lastActivity,
        lastInputAt: s.lastInputAt,
        bufferLength: s.scrollback.length,
        autoEnter: Boolean(s.autoEnter)
      }))
    });
  }

  if (method === 'GET' && pathname === '/api/terminal/stream') {
    if (!isAuthorized(req, reqUrl)) return replyJson(401, { error: 'PIN diperlukan' });
    const sessionId = reqUrl.searchParams.get('session') || 'remote_main';
    const shellName = reqUrl.searchParams.get('shell') || 'powershell.exe';
    const cols = parseInt(reqUrl.searchParams.get('cols') || '80', 10) || 80;
    const rows = parseInt(reqUrl.searchParams.get('rows') || '24', 10) || 24;
    const reqCwd = reqUrl.searchParams.get('cwd') || '';
    const session = getOrCreateSession(sessionId, shellName, cols, rows, reqCwd);

    res.writeHead(200, {
      ...buildCorsHeaders(req),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    session.sseClients.add(res);
    try {
      res.write(`data: ${JSON.stringify({
        type: 'connected',
        session: session.id,
        shell: session.shell,
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        autoEnter: Boolean(session.autoEnter)
      })}\n\n`);
      if (session.scrollback) {
        res.write(`data: ${JSON.stringify({ type: 'init', data: session.scrollback.slice(-65536), cleaned: true })}\n\n`);
      }
    } catch (_) {}

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try { res.write(': ping\n\n'); } catch (_) {}
    }, 20000);

    const cleanupSse = () => {
      clearInterval(heartbeat);
      session.sseClients.delete(res);
    };
    req.on('close', cleanupSse);
    res.on('close', cleanupSse);
    res.on('error', cleanupSse);
    return;
  }

  if (method === 'POST' && pathname === '/api/terminal/input') {
    const body = await readJsonBody(req);
    if (!isAuthorized(req, reqUrl, body)) return replyJson(401, { error: 'PIN diperlukan' });
    const cleanId = cleanSessionId(body.session);
    const rawData = typeof body.data === 'string' ? body.data : '';
    const session = sessions.get(cleanId);
    if (!session || !session.proc) {
      return replyJson(200, { success: false, reason: 'Session not found' });
    }
    const ok = writeToSessionProc(session, rawData);
    return replyJson(200, ok ? { success: true } : { success: false, reason: 'PTY write failed' });
  }

  if (method === 'POST' && pathname === '/api/terminal/resize') {
    const body = await readJsonBody(req);
    if (!isAuthorized(req, reqUrl, body)) return replyJson(401, { error: 'PIN diperlukan' });
    const cleanId = cleanSessionId(body.session);
    const session = sessions.get(cleanId);
    const cols = Math.max(20, Math.min(300, parseInt(body.cols, 10) || 80));
    const rows = Math.max(8, Math.min(200, parseInt(body.rows, 10) || 24));
    if (session) {
      const dims = resizeSessionPty(session, cols, rows);
      return replyJson(200, { success: true, cols: dims.cols, rows: dims.rows });
    }
    return replyJson(200, { success: true, cols, rows, warning: 'No active PTY to resize' });
  }

  if (method === 'POST' && pathname === '/api/terminal/auto-enter') {
    const body = await readJsonBody(req);
    if (!isAuthorized(req, reqUrl, body)) return replyJson(401, { error: 'PIN diperlukan' });
    const cleanId = cleanSessionId(body.session);
    const enabled = Boolean(body.enabled);
    const session = sessions.get(cleanId);
    if (session) session.autoEnter = enabled;
    return replyJson(200, { success: true, session: cleanId, enabled });
  }

  if (method === 'POST' && pathname === '/api/terminal/kill') {
    const body = await readJsonBody(req);
    if (!isAuthorized(req, reqUrl, body)) return replyJson(401, { error: 'PIN diperlukan' });
    killSessionById(body.session || body.id);
    return replyJson(200, { success: true });
  }

  if (method === 'POST' && (pathname === '/api/terminal/exec' || pathname === '/api/terminal/run')) {
    const body = await readJsonBody(req);
    if (!isAuthorized(req, reqUrl, body)) return replyJson(401, { error: 'PIN diperlukan' });
    const cmd = String(body.command || body.cmd || '').trim();
    const cwd = resolveValidCwd(body.cwd);
    if (!cmd) {
      return replyJson(200, { success: true, output: '', stdout: '', stderr: '', cwd, exitCode: 0 });
    }
    const result = await runShellExecCommand(cmd, body.shell || 'powershell', cwd);
    return replyJson(200, result);
  }

  if (method === 'POST' && pathname === '/api/auth/verify') {
    const body = await readJsonBody(req);
    const ok = isLocalRequest(req) || safeEqualPin(body.pin, state.pin);
    if (!ok) return replyJson(401, { ok: false, error: 'PIN salah' });
    return replyJson(200, { ok: true }, {
      'Set-Cookie': `ext_term_pin=${encodeURIComponent(state.pin)}; Path=/; HttpOnly; SameSite=Lax`
    });
  }

  if (method === 'GET' && pathname === '/api/sessions') {
    if (!isAuthorized(req, reqUrl)) return replyJson(401, { error: 'PIN diperlukan' });
    return replyJson(200, {
      sessions: Array.from(sessions.values()).map(s => ({ id: s.id, shell: s.shell, cols: s.cols, rows: s.rows, clients: s.clients.size + s.sseClients.size }))
    });
  }

  if (method === 'POST' && pathname === '/api/sessions/kill') {
    const body = await readJsonBody(req);
    if (!isAuthorized(req, reqUrl, body)) return replyJson(401, { error: 'PIN diperlukan' });
    killSessionById(body.id || body.session);
    return replyJson(200, { ok: true });
  }

  if (method === 'GET' && pathname === '/api/tunnel/status') {
    if (!isLocalRequest(req)) {
      const authed = isAuthorized(req, reqUrl);
      return replyJson(200, { active: Boolean(state.active && isPidAlive(state.cloudflaredPid)), authenticated: authed });
    }
    return replyJson(200, await getStatusPayload());
  }

  if (method === 'POST' && pathname === '/api/tunnel/start') {
    if (!isLocalRequest(req)) return replyJson(403, { error: 'Local host only' });
    try {
      return replyJson(200, await startTunnel());
    } catch (err) {
      return replyJson(500, { error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/tunnel/stop') {
    if (!isLocalRequest(req)) return replyJson(403, { error: 'Local host only' });
    return replyJson(200, await stopTunnel());
  }

  if (method === 'POST' && pathname === '/api/tunnel/regenerate-pin') {
    if (!isLocalRequest(req)) return replyJson(403, { error: 'Local host only' });
    state.pin = generatePin();
    qrCache.clear();
    saveState();
    return replyJson(200, await getStatusPayload());
  }

  if (method === 'POST' && pathname === '/api/tunnel/shutdown') {
    if (!isLocalRequest(req)) return replyJson(403, { error: 'Local host only' });
    replyJson(200, { ok: true, shuttingDown: true });
    setTimeout(() => {
      try { server.close(() => process.exit(0)); } catch (_) {}
      setTimeout(() => process.exit(0), 150).unref();
    }, 30);
    return;
  }

  return replyJson(404, { error: 'Not found' });
});

server.on('upgrade', (req, socket, head) => {
  let reqUrl;
  try {
    reqUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  } catch (_) {
    socket.destroy();
    return;
  }

  let protoMode = null;
  if (reqUrl.pathname === '/ws') {
    protoMode = 'ext';
  } else if (reqUrl.pathname === '/api/terminal/ws' || reqUrl.pathname === '/ws/terminal') {
    protoMode = 'zoz';
  } else {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const wsKey = req.headers['sec-websocket-key'];
  if (!wsKey) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  if (!isAuthorized(req, reqUrl)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(String(wsKey).trim() + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  try {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      ''
    ].join('\r\n'));
  } catch (_) {
    socket.destroy();
    return;
  }

  socket._protoMode = protoMode;

  const sessionId = reqUrl.searchParams.get('session') || 'remote_main';
  const shellName = reqUrl.searchParams.get('shell') || 'powershell.exe';
  const cols = parseInt(reqUrl.searchParams.get('cols') || '80', 10) || 80;
  const rows = parseInt(reqUrl.searchParams.get('rows') || '24', 10) || 24;
  const reqCwd = reqUrl.searchParams.get('cwd') || '';

  const session = getOrCreateSession(sessionId, shellName, cols, rows, reqCwd);
  session.clients.add(socket);

  sendWsFrame(socket, 0x1, Buffer.from(JSON.stringify({
    type: 'connected',
    session: session.id,
    shell: session.shell,
    cwd: session.cwd,
    cols: session.cols,
    rows: session.rows,
    autoEnter: Boolean(session.autoEnter)
  }), 'utf8'));

  if (session.scrollback) {
    const replayPayload = protoMode === 'zoz'
      ? { type: 'init', data: session.scrollback.slice(-65536), cleaned: true }
      : { type: 'output', data: session.scrollback };
    sendWsFrame(socket, 0x1, Buffer.from(JSON.stringify(replayPayload), 'utf8'));
  }

  let rxBuf = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks = [];

  const handleMessagePayload = (text) => {
    if (typeof text !== 'string' || !text.length) return;
    if (text.startsWith('{') && text.endsWith('}')) {
      try {
        const msg = JSON.parse(text);
        if (msg.type === 'input' && typeof msg.data === 'string') {
          writeToSessionProc(session, msg.data);
          return;
        }
        if (msg.type === 'resize') {
          resizeSessionPty(session, msg.cols, msg.rows, socket);
          return;
        }
        if (msg.type === 'auto-enter') {
          session.autoEnter = Boolean(msg.enabled);
          return;
        }
        if (msg && typeof msg === 'object' && typeof msg.type === 'string') {
          return;
        }
      } catch (_) {}
    }
    if (protoMode === 'zoz') {
      writeToSessionProc(session, text);
    }
  };

  const processWsChunk = (chunk) => {
    rxBuf = Buffer.concat([rxBuf, chunk]);
    while (rxBuf.length >= 2) {
      const b0 = rxBuf[0];
      const b1 = rxBuf[1];
      const fin = Boolean(b0 & 0x80);
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (rxBuf.length < 4) break;
        payloadLen = rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (rxBuf.length < 10) break;
        const bigLen = rxBuf.readBigUInt64BE(2);
        if (bigLen > 1048576n) {
          sendWsClose(socket, 1009, 'Frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (rxBuf.length < offset + maskLen + payloadLen) break;

      const maskKey = masked ? rxBuf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const rawPayload = Buffer.from(rxBuf.subarray(offset, offset + payloadLen));
      rxBuf = rxBuf.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < rawPayload.length; i++) {
          rawPayload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        sendWsClose(socket, 1000, 'Bye');
        return;
      }
      if (opcode === 0x9) {
        sendWsFrame(socket, 0xA, rawPayload);
        continue;
      }
      if (opcode === 0xA) continue;

      if (opcode !== 0x0) {
        fragOpcode = opcode;
        fragChunks = [rawPayload];
      } else {
        fragChunks.push(rawPayload);
      }

      if (fin) {
        const fullBuf = Buffer.concat(fragChunks);
        fragChunks = [];
        if (fragOpcode === 0x1 || fragOpcode === 0x2) {
          handleMessagePayload(fullBuf.toString('utf8'));
        }
      }
    }
  };

  socket.on('data', processWsChunk);
  if (head && Buffer.isBuffer(head) && head.length > 0) {
    processWsChunk(head);
  }

  const wsHeartbeat = setInterval(() => {
    if (socket.writable && !socket.destroyed) {
      try { socket.write(Buffer.from([0x89, 0x00])); } catch (_) {}
    }
  }, 20000);

  const cleanup = () => {
    clearInterval(wsHeartbeat);
    session.clients.delete(socket);
  };
  socket.on('close', cleanup);
  socket.on('end', cleanup);
  socket.on('error', cleanup);
});

server.listen(PORT, '127.0.0.1', () => {
  saveState();
});

process.on('SIGTERM', () => {
  stopCloudflaredProcessOnly();
  process.exit(0);
});
