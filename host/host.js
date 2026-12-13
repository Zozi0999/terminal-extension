const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

let pty;
let ptyProcess = null;
let usePty = false;
let shuttingDown = false;

const logFile = path.join(__dirname, 'host_debug.log');
const MAX_LOG_BYTES = 2 * 1024 * 1024;

// Cegah log tumbuh tanpa batas (pernah mencapai puluhan ribu baris akibat bug EPIPE lama)
try {
  const stat = fs.statSync(logFile);
  if (stat.size > MAX_LOG_BYTES) fs.writeFileSync(logFile, '');
} catch (e) {}

function log(msg) {
  try {
    fs.appendFileSync(logFile, `${new Date().toISOString()} - ${msg}\n`);
  } catch (e) {}
}

// Native Messaging Host TIDAK mengirim sinyal disconnect eksplisit: saat tab/Chrome
// menutup channel, stdin cukup berhenti mengalirkan data ('end'/'close'). Tanpa
// menangani ini, ptyProcess (shell) terus berjalan selamanya sebagai proses zombie
// dan setiap write ke stdout yang sudah putus memicu EPIPE tanpa henti.
function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`Mematikan host (${reason}).`);
  try {
    if (ptyProcess) ptyProcess.kill();
  } catch (e) {}
  process.exit(0);
}

process.stdin.on('end', () => shutdown('stdin end'));
process.stdin.on('close', () => shutdown('stdin close'));
process.stdin.on('error', () => shutdown('stdin error'));

log("Memulai Native Host...");

// Mencoba menggunakan node-pty
try {
  pty = require('node-pty');
  usePty = true;
  log("node-pty berhasil dimuat.");
} catch (e) {
  usePty = false;
  log("node-pty tidak ditemukan atau gagal dimuat. Menggunakan standard child_process.");
}

// App Execution Alias (reparse point IO_REPARSE_TAG_APPEXECLINK) membuat fs.existsSync()
// SELALU bernilai false: fs.statSync() yang dipakainya di dalam melempar EACCES (bukan
// ENOENT) untuk reparse point ini, dan existsSync menelan semua error sebagai "tidak ada".
// Ini menyebabkan pwsh.exe (yang diinstal via MS Store) selalu dianggap "tidak ditemukan"
// padahal aliasnya valid dan BISA di-spawn langsung oleh node-pty. lstatSync tidak mengikuti
// reparse point sehingga tidak kena masalah ini - dipakai di sini sebagai pengecekan yang benar.
function pathExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    return false;
  }
}

// Menemukan path absolut NYATA untuk pwsh.exe
function resolveShellPath(shellName) {
  if (shellName === 'pwsh.exe') {
    const { execSync } = require('child_process');
    const userProfile = process.env.USERPROFILE || 'C:\\Users\\user';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    // Cek lokasi instalasi Program Files terlebih dahulu (bukan alias Store)
    const priorityPaths = [
      path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
      path.join(programFiles, 'PowerShell', '7.6.3', 'pwsh.exe'),
      path.join(programFilesX86, 'PowerShell', '7', 'pwsh.exe'),
    ];

    for (const p of priorityPaths) {
      if (pathExists(p)) {
        log(`[resolveShellPath] Ditemukan di Program Files: ${p}`);
        return p;
      }
    }

    // Alias eksekusi (App Execution Alias) milik user untuk paket Store - BISA di-spawn
    // langsung oleh node-pty, dan path-nya stabil terlepas dari versi paket yang terpasang,
    // tidak seperti folder Program Files\WindowsApps yang namanya berisi nomor versi
    // (mis. Microsoft.PowerShell_7.6.3.0_x64__8wekyb3d8bbwe). Dicek dengan pathExists(),
    // BUKAN fs.existsSync(), karena alasan di komentar pathExists() di atas.
    const storeAliasPaths = [
      path.join(userProfile, 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'pwsh.exe'),
    ];

    for (const p of storeAliasPaths) {
      if (pathExists(p)) {
        log(`[resolveShellPath] Menggunakan Store alias: ${p}`);
        return p;
      }
    }

    // Terakhir, coba 'where pwsh' untuk menemukan path dari PATH sistem
    try {
      const whereResult = execSync('where pwsh', { timeout: 3000 }).toString().trim();
      const lines = whereResult.split(/\r?\n/).filter(l => l.trim());
      // Filter: jangan pakai path Program Files\WindowsApps (folder paket MSIX yang
      // dilindungi ACL, beda dari App Execution Alias di AppData\Local yang dicek di atas)
      const realPath = lines.find(l => !l.includes('WindowsApps'));
      if (realPath) {
        log(`[resolveShellPath] Ditemukan via 'where pwsh' (non-alias): ${realPath}`);
        return realPath;
      }
    } catch (e) {
      log(`[resolveShellPath] 'where pwsh' gagal: ${e.message}`);
    }

    log(`[resolveShellPath] pwsh.exe tidak ditemukan di lokasi manapun. Fallback ke 'pwsh.exe'`);
    return 'pwsh.exe';
  }
  return shellName;
}

// WSL selalu tersedia di System32 saat fitur WSL aktif; tidak perlu resolusi App
// Execution Alias seperti pwsh karena wsl.exe adalah binary sistem biasa.
function resolveWslPath() {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const p = path.join(systemRoot, 'System32', 'wsl.exe');
  return pathExists(p) ? p : 'wsl.exe';
}


// Fungsi untuk meluncurkan shell yang dipilih oleh pengguna
function startShell(shellName, cols, rows) {
  let resolvedShell;
  let shellArgs = [];

  if (shellName === 'ubuntu-wsl') {
    resolvedShell = resolveWslPath();
    shellArgs = ['-d', 'Ubuntu'];
  } else {
    resolvedShell = resolveShellPath(shellName);
  }

  log(`Menjalankan shell: ${resolvedShell} ${shellArgs.join(' ')} (cols: ${cols}, rows: ${rows})`);

  if (usePty) {
    try {
      // Catatan: alias eksekusi App Execution Alias (mis. AppData\Local\Microsoft\WindowsApps\pwsh.exe)
      // bisa di-spawn langsung oleh node-pty/CreateProcess, sama seperti saat shell manapun
      // menjalankan "pwsh" lewat PATH. Membungkusnya dengan cmd.exe /c "..." pernah menyebabkan
      // bug quoting ganda (argumen ikut di-quote ulang oleh node-pty) yang berujung "File not found".
      ptyProcess = pty.spawn(resolvedShell, shellArgs, {
        name: 'xterm-color',
        cols: cols || 80,
        rows: rows || 24,
        cwd: process.env.USERPROFILE || process.env.HOME || 'C:\\',
        env: process.env
      });

      ptyProcess.onData((data) => {
        sendMessage({ type: 'output', data: data });
      });

      ptyProcess.on('exit', () => {
        log("Proses shell berakhir.");
        process.exit(0);
      });
    } catch (err) {
      log(`Gagal memulai PTY shell ${resolvedShell}: ${err.message}`);
      sendMessage({
        type: 'output',
        data: `\r\n❌ Gagal memuat shell PTY "${shellName}". Pastikan program terinstal dan berada dalam PATH Windows Anda.\r\n`
      });
      process.exit(1);
    }
  } else {
    // Fallback: child_process.spawn
    try {
      let args = shellArgs.slice();
      if (resolvedShell.toLowerCase().includes('powershell') || resolvedShell.toLowerCase().includes('pwsh.exe')) {
        args = ['-NoLogo', '-NoExit'];
      }

      ptyProcess = spawn(resolvedShell, args, {
        cwd: process.env.USERPROFILE || process.env.HOME || 'C:\\',
        env: process.env
      });

      ptyProcess.stdout.on('data', (data) => {
        sendMessage({ type: 'output', data: data.toString() });
      });

      ptyProcess.stderr.on('data', (data) => {
        sendMessage({ type: 'output', data: data.toString() });
      });

      ptyProcess.on('exit', () => {
        log("Proses shell berakhir.");
        process.exit(0);
      });

      ptyProcess.on('error', (err) => {
        log(`Gagal spawn process: ${err.message}`);
        sendMessage({
          type: 'output',
          data: `\r\n❌ Gagal memuat shell: "${shellName}" (${err.message}). Pastikan program terinstal.\r\n`
        });
        process.exit(1);
      });
    } catch (err) {
      log(`Exception pada child_process.spawn: ${err.message}`);
      sendMessage({
        type: 'output',
        data: `\r\n❌ Error saat memuat shell: ${err.message}\r\n`
      });
      process.exit(1);
    }
  }
}

// Parsing Native Messaging protocol (4-byte length prefix + JSON string)
let inputBuffer = Buffer.alloc(0);

process.stdin.on('data', (data) => {
  inputBuffer = Buffer.concat([inputBuffer, data]);
  while (inputBuffer.length >= 4) {
    const length = inputBuffer.readUInt32LE(0);
    if (inputBuffer.length >= 4 + length) {
      const jsonStr = inputBuffer.slice(4, 4 + length).toString('utf-8');
      inputBuffer = inputBuffer.slice(4 + length);
      try {
        const message = JSON.parse(jsonStr);
        handleMessage(message);
      } catch (err) {
        log(`Gagal memparsing JSON: ${err.message}`);
      }
    } else {
      break;
    }
  }
});

const TUNNEL_PORT = parseInt(process.env.TERM_TUNNEL_PORT || '4050', 10) || 4050;
const EXPECTED_TUNNEL_SERVER_VERSION = '2026-12-01-zoz-v2';
const TUNNEL_STATE_FILE = process.env.TERM_TUNNEL_STATE_FILE
  || (TUNNEL_PORT === 4050 ? path.join(__dirname, 'tunnel-state.json') : path.join(__dirname, `tunnel-state-${TUNNEL_PORT}.json`));

function readPersistedTunnelFallback() {
  let pin = '------';
  try {
    if (fs.existsSync(TUNNEL_STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(TUNNEL_STATE_FILE, 'utf8'));
      if (raw && typeof raw.pin === 'string' && /^\d{6}$/.test(raw.pin)) {
        pin = raw.pin;
      }
    }
  } catch (_) {}
  return {
    active: false,
    tunnelUrl: '',
    wssUrl: '',
    pairingUrl: '',
    pin,
    qrDataUrl: '',
    sessions: []
  };
}

function queryTunnelApi(endpoint, method = 'GET', timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: TUNNEL_PORT,
      path: endpoint,
      method,
      timeout: timeoutMs
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch (_) {}
        const status = res.statusCode || 500;
        resolve({ ok: status >= 200 && status < 300, status, data });
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

async function stopStaleTunnelServer(statusData = {}) {
  let shutdownAccepted = false;
  try {
    const res = await queryTunnelApi('/api/tunnel/shutdown', 'POST', 1000);
    shutdownAccepted = Boolean(res && res.ok);
  } catch (_) {}

  if (!shutdownAccepted) {
    let targetPid = Number(statusData && statusData.serverPid);
    if (!Number.isInteger(targetPid) || targetPid <= 0) {
      try {
        if (fs.existsSync(TUNNEL_STATE_FILE)) {
          const raw = JSON.parse(fs.readFileSync(TUNNEL_STATE_FILE, 'utf8'));
          if (raw && Number.isInteger(Number(raw.serverPid))) {
            targetPid = Number(raw.serverPid);
          }
        }
      } catch (_) {}
    }
    if (Number.isInteger(targetPid) && targetPid > 0 && targetPid !== process.pid) {
      log(`Menghentikan tunnel-server usang PID ${targetPid} agar diperbarui ke versi ${EXPECTED_TUNNEL_SERVER_VERSION}...`);
      try {
        if (process.platform === 'win32') {
          execSync(`taskkill /F /PID ${targetPid}`, { stdio: 'ignore', timeout: 3000 });
        } else {
          process.kill(targetPid, 'SIGTERM');
        }
      } catch (_) {}
    }
  }

  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    try {
      await queryTunnelApi('/api/tunnel/status', 'GET', 250);
      await new Promise(r => setTimeout(r, 100));
    } catch (_) {
      return;
    }
  }
}

async function ensureTunnelServerRunning() {
  try {
    const check = await queryTunnelApi('/api/tunnel/status', 'GET', 600);
    if (check.ok) {
      if (check.data && check.data.serverVersion === EXPECTED_TUNNEL_SERVER_VERSION) {
        return true;
      }
      await stopStaleTunnelServer(check.data);
    }
  } catch (_) {}

  const serverScript = path.join(__dirname, 'tunnel-server.js');
  const child = spawn(process.execPath, [serverScript], {
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, TERM_TUNNEL_PORT: String(TUNNEL_PORT) }
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const check = await queryTunnelApi('/api/tunnel/status', 'GET', 400);
      if (check.ok && check.data && check.data.serverVersion === EXPECTED_TUNNEL_SERVER_VERSION) return true;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Gagal memulai tunnel-server lokal pada port ' + TUNNEL_PORT);
}

async function handleTunnelCommand(message) {
  const reqId = message.reqId || '';
  try {
    if (message.type === 'tunnel-status') {
      try {
        const res = await queryTunnelApi('/api/tunnel/status', 'GET', 500);
        if (res.ok) {
          if (res.data && res.data.serverVersion !== EXPECTED_TUNNEL_SERVER_VERSION) {
            await ensureTunnelServerRunning();
            const upgraded = await queryTunnelApi('/api/tunnel/status', 'GET', 1000);
            if (upgraded.ok) {
              sendMessage({ type: 'tunnel-response', reqId, ok: true, data: upgraded.data });
              return;
            }
          }
          sendMessage({ type: 'tunnel-response', reqId, ok: true, data: res.data });
          return;
        }
      } catch (_) {}
      sendMessage({ type: 'tunnel-response', reqId, ok: true, data: readPersistedTunnelFallback() });
      return;
    }

    if (message.type === 'tunnel-stop') {
      try {
        await ensureTunnelServerRunning();
        const res = await queryTunnelApi('/api/tunnel/stop', 'POST', 4000);
        sendMessage({ type: 'tunnel-response', reqId, ok: res.ok, data: res.data, error: res.data?.error });
      } catch (_) {
        sendMessage({ type: 'tunnel-response', reqId, ok: true, data: readPersistedTunnelFallback() });
      }
      return;
    }

    await ensureTunnelServerRunning();
    if (message.type === 'tunnel-start') {
      const res = await queryTunnelApi('/api/tunnel/start', 'POST', 35000);
      sendMessage({ type: 'tunnel-response', reqId, ok: res.ok, data: res.data, error: res.data?.error });
    } else if (message.type === 'tunnel-regen-pin') {
      const res = await queryTunnelApi('/api/tunnel/regenerate-pin', 'POST', 4000);
      sendMessage({ type: 'tunnel-response', reqId, ok: res.ok, data: res.data, error: res.data?.error });
    } else {
      sendMessage({ type: 'tunnel-response', reqId, ok: false, error: 'Unknown tunnel command' });
    }
  } catch (err) {
    log(`Tunnel command error (${message.type}): ${err.message}`);
    sendMessage({ type: 'tunnel-response', reqId, ok: false, error: err.message });
  }
}

function handleMessage(message) {
  if (message.type && message.type.startsWith('tunnel-')) {
    handleTunnelCommand(message);
    return;
  }
  if (message.type === 'init') {
    const shellName = message.data.shell || 'powershell.exe';
    const cols = message.data.cols || 80;
    const rows = message.data.rows || 24;
    startShell(shellName, cols, rows);
  } else if (message.type === 'input') {
    if (ptyProcess) {
      if (usePty) {
        ptyProcess.write(message.data);
      } else {
        ptyProcess.stdin.write(message.data);
      }
    }
  } else if (message.type === 'resize') {
    if (usePty && ptyProcess) {
      try {
        ptyProcess.resize(message.data.cols, message.data.rows);
      } catch (err) {
        log(`Gagal resize PTY: ${err.message}`);
      }
    }
  } else if (message.type === 'open-explorer') {
    // explorer.exe adalah GUI app, bukan shell - spawn langsung (bukan lewat node-pty)
    // dan detached+unref supaya tidak ikut ditunggu/dimatikan bareng host ini.
    try {
      const targetPath = process.env.USERPROFILE || process.env.HOME || 'C:\\';
      const child = spawn('explorer.exe', [targetPath], { detached: true, stdio: 'ignore' });
      child.unref();
      log(`Membuka File Explorer di: ${targetPath}`);
    } catch (err) {
      log(`Gagal membuka File Explorer: ${err.message}`);
    }
  }
}

function sendMessage(msg) {
  if (shuttingDown) return;
  try {
    const jsonStr = JSON.stringify(msg);
    const jsonBuffer = Buffer.from(jsonStr, 'utf-8');
    const lengthBuffer = Buffer.alloc(4);
    lengthBuffer.writeUInt32LE(jsonBuffer.length, 0);

    process.stdout.write(Buffer.concat([lengthBuffer, jsonBuffer]));
  } catch (err) {
    if (err.code === 'EPIPE') {
      // Chrome sudah menutup channel (mis. tab ditutup) - host tidak lagi berguna.
      shutdown('EPIPE saat write');
    } else {
      log(`Gagal mengirim pesan ke Chrome: ${err.message}`);
    }
  }
}

process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') shutdown('EPIPE pada stdout');
});

process.on('uncaughtException', (err) => {
  log(`Kesalahan Tidak Terduga: ${err.message}`);
  if (err.code === 'EPIPE') shutdown('EPIPE tak tertangani');
});
