const fs = require('fs');
const path = require('path');
const readline = require('readline');

/**
 * Resolves the latest available tracker executable (prefers tracker_v3.exe).
 */
function resolveTrackerExe(rootDir) {
  const candidates = ['tracker_v3.exe', 'tracker_v2.exe', 'tracker.exe'];
  for (const name of candidates) {
    const full = path.join(rootDir, 'bin', name);
    if (fs.existsSync(full)) return full;
  }
  return path.join(rootDir, 'bin', 'tracker_v3.exe');
}

/**
 * Streams a CSV log file line-by-line into a JSON array stream without
 * buffering the entire dataset in memory.
 */
async function openCsvSnapshot(csvPath) {
  const file = await fs.promises.open(csvPath, 'r');
  try {
    let end = (await file.stat()).size;
    const tail = Buffer.alloc(8192);
    while (end > 0) {
      const start = Math.max(0, end - tail.length);
      const { bytesRead } = await file.read(tail, 0, end - start, start);
      const newline = tail.subarray(0, bytesRead).lastIndexOf(10);
      if (newline !== -1) return file.createReadStream({ start: 0, end: start + newline });
      end = start;
    }
    throw new Error('The log does not contain a complete CSV line yet.');
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function copyCsvSnapshot(source, destination) {
  const { pipeline } = require('stream/promises');
  const input = await openCsvSnapshot(source);
  await pipeline(input, fs.createWriteStream(destination, { flags: 'wx' }));
}

async function streamCsvToJson(csvPath, createOutput) {
  const { pipeline } = require('stream/promises');
  let headers;
  const snapshot = await openCsvSnapshot(csvPath);
  return pipeline(snapshot, async function* (input) {
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    yield '[\n';
    let first = true;
    for await (const rawLine of lines) {
      const line = rawLine.replace(/^\uFEFF/, '').trim();
      if (!line) continue;
      if (!headers) {
        headers = line.split(',').map((h) => h.trim());
        continue;
      }
      const values = line.split(',');
      if (values.length !== headers.length) throw new Error('Incomplete CSV record');
      const row = Object.fromEntries(headers.map((header, i) => {
        const value = values[i].trim();
        const numeric = Number(value);
        return [header, value && Number.isFinite(numeric) ? numeric : value];
      }));
      yield (first ? '  ' : ',\n  ') + JSON.stringify(row);
      first = false;
    }
    yield '\n]\n';
  }, createOutput());
}

const { isMainThread, parentPort, workerData } = require('worker_threads');
if (!isMainThread && workerData?.kinematicsExport) {
  streamCsvToJson(workerData.source, () => fs.createWriteStream(workerData.destination, { flags: 'wx' }))
    .then(() => parentPort.postMessage({ success: true }))
    .catch((err) => parentPort.postMessage({ error: err.message }));
}

function exportJson(source, destination) {
  const { Worker } = require('worker_threads');
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { kinematicsExport: true, source, destination } });
    let result;
    worker.once('message', (message) => { result = message; });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code === 0 && result?.success) resolve();
      else reject(new Error(result?.error || 'Export worker exited unexpectedly'));
    });
  });
}

module.exports = { resolveTrackerExe, copyCsvSnapshot, streamCsvToJson, exportJson };
