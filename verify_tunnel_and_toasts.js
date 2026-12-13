'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const EXT_DIR = __dirname;
const TEST_PORT = 14050;

function verifyPairingTemplateInTunnelServer() {
  const src = fs.readFileSync(path.join(EXT_DIR, 'host', 'tunnel-server.js'), 'utf8');
  assert(src.includes('remote_host=${encodeURIComponent(wssUrl)}'), 'pairingUrl must include remote_host param for ZOZ Router Mobile QR scanner');
  assert(src.includes('/api/terminal/ws'), 'tunnel-server.js must handle /api/terminal/ws');
  console.log('[OK] pairingUrl template & ZOZ route presence check passed.');
}

function verifyToastFixInTerminalJs() {
  const src = fs.readFileSync(path.join(EXT_DIR, 'terminal.js'), 'utf8');
  assert(src.includes('toastContainer.children.length >= 3'), 'showToast must cap active toasts at <= 3');
  assert(src.includes('dataset.toastKey === replaceKey'), 'showToast must support replaceKey deduplication');

  const scanStart = src.indexOf('function scanAutoRespond(');
  const scanEnd = src.indexOf('const AUTO_MODE_TITLE', scanStart);
  assert(scanStart !== -1 && scanEnd !== -1, 'Could not locate scanAutoRespond');
  const scanBody = src.slice(scanStart, scanEnd);

  const timeoutIdx = scanBody.indexOf('setTimeout(() => {');
  assert(timeoutIdx !== -1, 'Missing setTimeout in scanAutoRespond');
  const autoSendBlock = scanBody.slice(timeoutIdx);
  assert(!autoSendBlock.includes('showToast('), 'scanAutoRespond auto-send timer must NOT call showToast repeatedly');

  const setModeStart = src.indexOf('function setAutoMode(', scanEnd);
  const setModeEnd = src.indexOf('autoBtnEl.addEventListener', setModeStart);
  const setModeBody = src.slice(setModeStart, setModeEnd);
  assert(setModeBody.includes('showToast(') && setModeBody.includes('replaceKey'), 'setAutoMode must emit single activation toast with replaceKey');
  console.log('[OK] Toast spam check passed (no per-trigger toast, replaceKey single activation, max 3 cap).');
}

function connectRawWs(port, wsPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: wsPath,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers
      }
    });
    req.on('upgrade', (res, socket, head) => {
      resolve({ res, socket, head });
    });
    req.on('response', (res) => {
      reject(new Error(`Unexpected HTTP status ${res.statusCode}`));
    });
    req.on('error', reject);
    req.end();
  });
}

function writeClientWsFrame(socket, text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = 0x80 | len;
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
  socket.write(Buffer.concat([header, mask, masked]));
}

function decodeWsFrames(buf) {
  const msgs = [];
  let rx = buf;
  while (rx.length >= 2) {
    const b0 = rx[0];
    const b1 = rx[1];
    const opcode = b0 & 0x0f;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (rx.length < 4) break;
      len = rx.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (rx.length < 10) break;
      len = Number(rx.readBigUInt64BE(2));
      offset = 10;
    }
    if (rx.length < offset + len) break;
    const payload = rx.subarray(offset, offset + len);
    rx = rx.subarray(offset + len);
    if (opcode === 0x1) msgs.push(payload.toString('utf8'));
  }
  return { msgs, rest: rx };
}

async function testTunnelServer() {
  const srvProc = spawn(process.execPath, [path.join(EXT_DIR, 'host', 'tunnel-server.js')], {
    env: { ...process.env, TERM_TUNNEL_PORT: String(TEST_PORT) },
    stdio: 'ignore',
    windowsHide: true
  });

  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${TEST_PORT}/api/tunnel/status`);
        if (r.ok) { ready = true; break; }
      } catch (_) {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert(ready, 'tunnel-server.js failed to start on test port ' + TEST_PORT);

    for (const p of ['/', '/xterm.js', '/xterm.css', '/addon-fit.js']) {
      const r = await fetch(`http://127.0.0.1:${TEST_PORT}${p}`);
      assert.strictEqual(r.status, 200, `${p} must return 200`);
    }

    const stRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/tunnel/status`);
    const stData = await stRes.json();
    assert(/^\d{6}$/.test(stData.pin), `Expected 6-digit PIN, got ${stData.pin}`);
    assert.strictEqual(stData.serverVersion, '2026-12-01-zoz-v2', 'Expected serverVersion 2026-12-01-zoz-v2');

    const regRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/tunnel/regenerate-pin`, { method: 'POST' });
    const regData = await regRes.json();
    assert(/^\d{6}$/.test(regData.pin), 'Regenerated PIN must be 6 digits');

    const unauthRemote = await fetch(`http://127.0.0.1:${TEST_PORT}/api/sessions`, {
      headers: { 'x-forwarded-for': '8.8.8.8' }
    });
    assert.strictEqual(unauthRemote.status, 401, 'Remote request without PIN must be rejected with 401');

    const authRemote = await fetch(`http://127.0.0.1:${TEST_PORT}/api/sessions`, {
      headers: { 'x-forwarded-for': '8.8.8.8', 'x-terminal-pin': regData.pin }
    });
    assert.strictEqual(authRemote.status, 200, 'Remote request with valid PIN must succeed');

    const { socket, head } = await connectRawWs(TEST_PORT, `/ws?session=verify_test&shell=cmd.exe&pin=${regData.pin}`, {
      'x-forwarded-for': '8.8.8.8'
    });

    let wsBuf = Buffer.from(head || Buffer.alloc(0));
    let combinedOut = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('PTY WS output timeout; got: ' + combinedOut)), 8000);
      socket.on('data', (chunk) => {
        wsBuf = Buffer.concat([wsBuf, chunk]);
        const dec = decodeWsFrames(wsBuf);
        wsBuf = dec.rest;
        for (const m of dec.msgs) {
          try {
            const parsed = JSON.parse(m);
            if (parsed.type === 'output') {
              combinedOut += parsed.data;
              if (combinedOut.includes('TUNNEL_PTY_OK') && !combinedOut.trim().endsWith('echo TUNNEL_PTY_OK')) {
                clearTimeout(timer);
                resolve();
              }
            }
          } catch (_) {}
        }
      });
      setTimeout(() => {
        writeClientWsFrame(socket, JSON.stringify({ type: 'input', data: 'echo TUNNEL_PTY_OK\r\n' }));
      }, 600);
    });
    socket.destroy();

    await fetch(`http://127.0.0.1:${TEST_PORT}/api/sessions/kill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'verify_test' })
    });
    console.log('[OK] tunnel-server legacy /ws, PIN auth, and RFC 6455 PTY passed.');

    // --- ZOZ Router Mobile Compatibility Tests ---
    const originHeader = 'https://z21.zozdocs.com';
    const remoteHeaders = {
      'cf-connecting-ip': '1.2.3.4',
      Origin: originHeader
    };

    // 1. CORS Preflight OPTIONS /api/ping
    const optRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ping`, {
      method: 'OPTIONS',
      headers: {
        Origin: originHeader,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'x-terminal-pin,content-type'
      }
    });
    assert.strictEqual(optRes.status, 204, 'OPTIONS /api/ping must return 204');
    assert.strictEqual(optRes.headers.get('access-control-allow-origin'), originHeader, 'CORS Allow-Origin must mirror Origin');
    assert.strictEqual(optRes.headers.get('access-control-allow-credentials'), 'true', 'CORS Allow-Credentials must be true');
    assert((optRes.headers.get('access-control-allow-headers') || '').toLowerCase().includes('x-terminal-pin'), 'CORS Allow-Headers must allow x-terminal-pin');

    // 2. Remote GET /api/ping without PIN
    const pingNoPinRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ping`, { headers: remoteHeaders });
    assert.strictEqual(pingNoPinRes.status, 200);
    const pingNoPin = await pingNoPinRes.json();
    assert.strictEqual(pingNoPin.isRemote, true);
    assert.strictEqual(pingNoPin.authenticated, false);
    assert.strictEqual(pingNoPin.cwd, undefined);

    // 3. Remote GET /api/ping with x-terminal-pin
    const pingPinRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ping`, {
      headers: { ...remoteHeaders, 'x-terminal-pin': regData.pin }
    });
    assert.strictEqual(pingPinRes.status, 200);
    const pingPin = await pingPinRes.json();
    assert.strictEqual(pingPin.isRemote, true);
    assert.strictEqual(pingPin.authenticated, true);
    assert(typeof pingPin.cwd === 'string' && pingPin.cwd.length > 0, 'Authenticated /api/ping must include cwd');
    const setCookieHdr = pingPinRes.headers.get('set-cookie') || '';
    assert(setCookieHdr.includes('zoz_remote_pin='), 'Authenticated remote /api/ping must set zoz_remote_pin cookie');

    // 4. Remote GET /api/terminal/tunnel-info with & without PIN
    const infoNoPin = await (await fetch(`http://127.0.0.1:${TEST_PORT}/api/terminal/tunnel-info`, { headers: remoteHeaders })).json();
    assert.strictEqual(infoNoPin.requiresPin, true);
    assert.strictEqual(infoNoPin.authenticated, false);
    const infoPin = await (await fetch(`http://127.0.0.1:${TEST_PORT}/api/terminal/tunnel-info`, {
      headers: { ...remoteHeaders, 'x-terminal-pin': regData.pin }
    })).json();
    assert.strictEqual(infoPin.requiresPin, false);
    assert.strictEqual(infoPin.authenticated, true);

    // 5. Remote GET /api/terminal/sessions auth & schema
    const zozSessUnauth = await fetch(`http://127.0.0.1:${TEST_PORT}/api/terminal/sessions`, { headers: remoteHeaders });
    assert.strictEqual(zozSessUnauth.status, 401);

    // 6. Remote WebSocket /api/terminal/ws (JSON input + raw input + connected + data frames)
    const { socket: zozSock, head: zozHead } = await connectRawWs(
      TEST_PORT,
      `/api/terminal/ws?session=zoz_mob_test&shell=cmd&cols=80&rows=24&pin=${encodeURIComponent(regData.pin)}`,
      remoteHeaders
    );
    let zozRx = Buffer.from(zozHead || Buffer.alloc(0));
    let zozOut = '';
    let gotZozConnected = false;
    await new Promise((resolve, reject) => {
      let sentJson = false;
      let sentRaw = false;
      const timer = setTimeout(() => reject(new Error(`ZOZ WS timeout; connected=${gotZozConnected}, out=${zozOut}`)), 10000);
      zozSock.on('data', (chunk) => {
        zozRx = Buffer.concat([zozRx, chunk]);
        const dec = decodeWsFrames(zozRx);
        zozRx = dec.rest;
        for (const m of dec.msgs) {
          try {
            const parsed = JSON.parse(m);
            if (parsed.type === 'connected') {
              assert.strictEqual(parsed.session, 'zoz_mob_test');
              assert.strictEqual(parsed.shell, 'cmd.exe');
              assert(typeof parsed.cwd === 'string' && parsed.cwd.length > 0);
              gotZozConnected = true;
            } else if (parsed.type === 'data') {
              zozOut += parsed.data;
              if (gotZozConnected && zozOut.includes('ZOZ_MOBILE_WS_OK') && !sentRaw) {
                sentRaw = true;
                writeClientWsFrame(zozSock, 'echo ZOZ_RAW_OK\r\n');
              }
              if (zozOut.includes('ZOZ_MOBILE_WS_OK') && zozOut.includes('ZOZ_RAW_OK') && !zozOut.trim().endsWith('echo ZOZ_RAW_OK')) {
                clearTimeout(timer);
                resolve();
              }
            }
          } catch (_) {}
        }
      });
      setTimeout(() => {
        if (!sentJson) {
          sentJson = true;
          writeClientWsFrame(zozSock, JSON.stringify({ type: 'input', data: 'echo ZOZ_MOBILE_WS_OK\r\n' }));
        }
      }, 600);
    });
    assert(gotZozConnected, 'ZOZ WS must emit connected frame');

    // Verify /api/terminal/sessions schema while zoz_mob_test is active
    const zozSessRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/terminal/sessions`, {
      headers: { ...remoteHeaders, 'x-terminal-pin': regData.pin }
    });
    assert.strictEqual(zozSessRes.status, 200);
    const zozSessJson = await zozSessRes.json();
    const mobSess = (zozSessJson.sessions || []).find(s => s.id === 'zoz_mob_test');
    assert(mobSess, 'Active zoz_mob_test session must appear in /api/terminal/sessions');
    for (const field of ['id', 'shell', 'cwd', 'cols', 'rows', 'clientsCount', 'autoEnter', 'bufferLength']) {
      assert(Object.prototype.hasOwnProperty.call(mobSess, field), `Session must contain ${field}`);
    }

    // 7. Remote REST /api/terminal/input, resize, auto-enter, kill
    for (const [ep, payload] of [
      ['/api/terminal/input', { session: 'zoz_mob_test', data: 'echo REST_IN_OK\r\n' }],
      ['/api/terminal/resize', { session: 'zoz_mob_test', cols: 90, rows: 30 }],
      ['/api/terminal/auto-enter', { session: 'zoz_mob_test', enabled: true }],
      ['/api/terminal/kill', { session: 'zoz_mob_test' }]
    ]) {
      const r = await fetch(`http://127.0.0.1:${TEST_PORT}${ep}`, {
        method: 'POST',
        headers: { ...remoteHeaders, 'Content-Type': 'application/json', 'x-terminal-pin': regData.pin },
        body: JSON.stringify(payload)
      });
      assert.strictEqual(r.status, 200, `${ep} must return 200`);
      const j = await r.json();
      assert.strictEqual(j.success, true, `${ep} must return success: true`);
    }
    zozSock.destroy();

    // 8. Remote GET /api/terminal/stream (SSE fallback)
    const sseAc = new AbortController();
    const sseRes = await fetch(
      `http://127.0.0.1:${TEST_PORT}/api/terminal/stream?session=zoz_sse_test&shell=cmd&pin=${encodeURIComponent(regData.pin)}`,
      { headers: remoteHeaders, signal: sseAc.signal }
    );
    assert.strictEqual(sseRes.status, 200);
    assert((sseRes.headers.get('content-type') || '').includes('text/event-stream'));
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseText = '';
    while (!sseText.includes('"type":"connected"')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    assert(sseText.includes('"type":"connected"'), 'SSE stream must emit connected event');
    sseAc.abort();
    await fetch(`http://127.0.0.1:${TEST_PORT}/api/terminal/kill`, {
      method: 'POST',
      headers: { ...remoteHeaders, 'Content-Type': 'application/json', 'x-terminal-pin': regData.pin },
      body: JSON.stringify({ session: 'zoz_sse_test' })
    });
    console.log('[OK] ZOZ Router Mobile CORS, /api/ping, /api/terminal/*, SSE & /api/terminal/ws passed.');
  } finally {
    try { srvProc.kill('SIGTERM'); } catch (_) {}
    try { fs.rmSync(path.join(EXT_DIR, 'host', `tunnel-state-${TEST_PORT}.json`), { force: true }); } catch (_) {}
  }
}

async function testNativeHostFraming() {
  const hostProc = spawn(process.execPath, [path.join(EXT_DIR, 'host', 'host.js')], {
    env: { ...process.env, TERM_TUNNEL_PORT: String(TEST_PORT + 1) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  try {
    const reqMsg = JSON.stringify({ type: 'tunnel-status', reqId: 'verify_nm_1' });
    const reqBuf = Buffer.from(reqMsg, 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(reqBuf.length, 0);

    let outBuf = Buffer.alloc(0);
    const resp = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Native host response timeout')), 5000);
      hostProc.stdout.on('data', (chunk) => {
        outBuf = Buffer.concat([outBuf, chunk]);
        if (outBuf.length >= 4) {
          const msgLen = outBuf.readUInt32LE(0);
          if (outBuf.length >= 4 + msgLen) {
            clearTimeout(timer);
            const jsonStr = outBuf.subarray(4, 4 + msgLen).toString('utf8');
            resolve(JSON.parse(jsonStr));
          }
        }
      });
      hostProc.stdin.write(Buffer.concat([lenBuf, reqBuf]));
    });

    assert.strictEqual(resp.type, 'tunnel-response');
    assert.strictEqual(resp.reqId, 'verify_nm_1');
    assert.strictEqual(resp.ok, true);
    assert(resp.data && typeof resp.data.active === 'boolean');
    console.log('[OK] Native Messaging framing (host.js tunnel-status) passed.');
  } finally {
    try { hostProc.kill(); } catch (_) {}
    try { fs.rmSync(path.join(EXT_DIR, 'host', `tunnel-state-${TEST_PORT + 1}.json`), { force: true }); } catch (_) {}
  }
}

(async () => {
  verifyToastFixInTerminalJs();
  verifyPairingTemplateInTunnelServer();
  await testTunnelServer();
  await testNativeHostFraming();
  console.log('ALL_EXTENSION_TUNNEL_AND_TOAST_TESTS_PASSED');
})();
