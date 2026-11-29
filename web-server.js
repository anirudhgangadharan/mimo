const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { resolveTrackerExe, streamCsvToJson } = require('./src/exportHelper');

const PORT = 3838;
const logsDir = path.join(__dirname, 'logs');
if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}

let isPaused = false;
let currentMode = '1MS_SMART';
let lastTelemetry = null;
const sseClients = [];

// Spawn latest tracker executable
const trackerExe = resolveTrackerExe(__dirname);
const trackerProcess = spawn(trackerExe, [logsDir, currentMode], {
  stdio: ['pipe', 'pipe', 'inherit']
});

let lineBuffer = '';
trackerProcess.stdout.on('data', (data) => {
  lineBuffer += data.toString();
  const lines = lineBuffer.split('\n');
  lineBuffer = lines.pop();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      lastTelemetry = parsed;
      const sseMsg = `data: ${JSON.stringify(parsed)}\n\n`;
      for (const res of sseClients) {
        res.write(sseMsg);
      }
    } catch (e) {}
  }
});

const mimeTypes = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.csv': 'text/csv'
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    res.write('\n');
    sseClients.push(res);
    req.on('close', () => {
      const idx = sseClients.indexOf(res);
      if (idx !== -1) sseClients.splice(idx, 1);
    });
    return;
  }

  if (url.pathname === '/api/toggle-pause' && req.method === 'POST') {
    if (isPaused) {
      trackerProcess.stdin.write('RESUME\n');
      isPaused = false;
    } else {
      trackerProcess.stdin.write('PAUSE\n');
      isPaused = true;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ isPaused }));
    return;
  }

  if (url.pathname === '/api/mode' && req.method === 'POST') {
    const mode = url.searchParams.get('mode') || '1MS_SMART';
    currentMode = mode;
    trackerProcess.stdin.write(`MODE ${mode}\n`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, mode: currentMode }));
    return;
  }

  if (url.pathname === '/api/logs') {
    try {
      const files = fs.readdirSync(logsDir)
        .filter((f) => f.endsWith('.csv'))
        .map((name) => {
          const stat = fs.statSync(path.join(logsDir, name));
          return { name, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() };
        })
        .sort((a, b) => b.name.localeCompare(a.name));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ logsDir, files }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ logsDir, files: [], error: e.message }));
    }
    return;
  }

  if (url.pathname === '/api/download-today') {
    const today = new Date().toISOString().slice(0, 10);
    const logFile = path.join(logsDir, `kinematics_${today}.csv`);
    if (fs.existsSync(logFile)) {
      const format = url.searchParams.get('format') || 'csv';
      if (format === 'json') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Disposition': `attachment; filename="kinematics_${today}.json"`
        });
        streamCsvToJson(logFile, () => res)
          .then(() => res.end())
          .catch((error) => res.destroy(error));
      } else {
        res.writeHead(200, {
          'Content-Type': 'text/csv',
          'Content-Disposition': `attachment; filename="kinematics_${today}.csv"`
        });
        fs.createReadStream(logFile).pipe(res);
      }
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('No log file created yet for today.');
    }
    return;
  }

  // Static files in renderer/
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  const targetFile = path.join(__dirname, 'renderer', filePath);

  if (fs.existsSync(targetFile) && fs.statSync(targetFile).isFile()) {
    const ext = path.extname(targetFile);
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
    fs.createReadStream(targetFile).pipe(res);
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Kinematics Studio running at http://localhost:${PORT}`);
});

process.on('SIGINT', () => {
  trackerProcess.stdin.write('STOP\n');
  setTimeout(() => process.exit(0), 500);
});
