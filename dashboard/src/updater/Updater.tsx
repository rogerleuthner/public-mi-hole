// Copyright © 2026 Roger B. Leuthner. All rights reserved.  This software is provided for informational and educational purposes. Use of this software does not imply endorsement by the author of any particular use or application. The author assumes no responsibility or liability for any damages or consequences arising from its use.

import { useEffect, useRef, useState } from 'react';

import { chooseStrategy, install, probe, type DeviceInfo } from './device';
import type { BuildResult } from './dnsdb';
import { Repl, webSerial, type SerialPortLike } from './serial';

// The list the repository's dns.db is built from (README.md, "Domain Name
// Database": HaGeZi Multi ULTIMATE), in HaGeZi's plain-domains format.
const CDN = 'https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard';
const DEFAULT_URL = `${CDN}/ultimate-onlydomains.txt`;

const PRESETS = [
  ['Ultimate (project default)', DEFAULT_URL],
  ['Ultimate mini', `${CDN}/ultimate.mini-onlydomains.txt`]
];

const URL_KEY = 'mihole-updater-urls';

function savedUrls(): string {
  try {
    return localStorage.getItem(URL_KEY) || DEFAULT_URL;
  } catch {
    return DEFAULT_URL;
  }
}

const formatNumber = (value: number) => new Intl.NumberFormat().format(value);

const formatSize = (value: number) =>
  value < 1048576
    ? `${(value / 1024).toFixed(1)} KB`
    : `${(value / 1048576).toFixed(2)} MB`;

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

async function download(urls: string[], status: (text: string) => void) {
  const parts: string[] = [];
  for (const [i, url] of urls.entries()) {
    status(`Downloading list ${i + 1} of ${urls.length}`);
    let response: Response;
    try {
      response = await fetch(url, { cache: 'no-cache' });
    } catch {
      throw new Error(
        `Could not fetch ${url}. The host may not allow cross-origin ` +
        'requests (CORS); download the file yourself and use "Local files".'
      );
    }
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    parts.push(await response.text());
  }
  return parts.join('\n');
}

function buildInWorker(text: string, status: (text: string) => void) {
  return new Promise<BuildResult>((resolve, reject) => {
    const worker = new Worker(
      new URL('./build.worker.ts', import.meta.url),
      { type: 'module' }
    );
    const done = () => worker.terminate();
    worker.onmessage = ({ data }) => {
      if (data.status) status(data.status);
      if (data.result) { done(); resolve(data.result); }
      if (data.error) { done(); reject(new Error(data.error)); }
    };
    worker.onerror = event => {
      done();
      reject(new Error(event.message || 'Build failed (out of memory?)'));
    };
    worker.postMessage(text);
  });
}

function Cell({ label, value }: { label: string; value: string }) {
  return <div><span>{label}</span><strong>{value}</strong></div>;
}

export default function Updater() {
  const [urls, setUrls] = useState(savedUrls);
  const [files, setFiles] = useState<File[]>([]);
  const [database, setDatabase] = useState<BuildResult | null>(null);
  const [info, setInfo] = useState<DeviceInfo | null>(null);
  const [chunk, setChunk] = useState(3072);
  const [allowDelete, setAllowDelete] = useState(false);
  const [status, setStatus] = useState('Idle');
  const [sent, setSent] = useState(0);
  const [rate, setRate] = useState(0);
  const [busy, setBusy] = useState<'build' | 'device' | null>(null);
  const [error, setError] = useState('');
  const port = useRef<SerialPortLike | null>(null);
  const abort = useRef<AbortController | null>(null);

  const serial = webSerial();

  useEffect(() => {
    try { localStorage.setItem(URL_KEY, urls); } catch { /* optional */ }
  }, [urls]);

  // Closing the tab mid-upload would leave the board stopped.
  useEffect(() => {
    if (busy !== 'device') return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  async function run(kind: 'build' | 'device', task: () => Promise<void>) {
    setBusy(kind);
    setError('');
    try {
      await task();
    } catch (failure) {
      setError(message(failure));
      setStatus('Failed');
    } finally {
      setBusy(null);
    }
  }

  const build = () => run('build', async () => {
    setDatabase(null);
    setSent(0);
    let text: string;
    if (files.length) {
      text = (await Promise.all(files.map(file => file.text()))).join('\n');
    } else {
      const list = urls.split('\n').map(u => u.trim()).filter(Boolean);
      if (!list.length) throw new Error('Enter at least one URL.');
      text = await download(list, setStatus);
    }
    setDatabase(await buildInWorker(text, setStatus));
    setStatus('Database ready');
  });

  /** Open the port, stop Mi-Hole, run `task`, then always reboot the board. */
  async function withDevice(task: (repl: Repl) => Promise<void>) {
    port.current ??= await serial!.requestPort();
    setStatus('Connecting');
    let repl: Repl;
    try {
      repl = await Repl.open(port.current, 115200);
    } catch (failure) {
      port.current = null;
      throw new Error(
        `Could not open the port (close mpremote or any serial monitor): ${message(failure)}`
      );
    }
    try {
      setStatus('Stopping Mi-Hole');
      await repl.enterRaw();
      await task(repl);
    } finally {
      // After a failure, get back to a clean prompt before resetting.
      try {
        await repl.reset();
      } catch {
        try { await repl.enterRaw(); await repl.reset(); } catch { /* unplugged */ }
      }
      await repl.close();
    }
  }

  const check = () => run('device', async () => {
    port.current = null; // let the user (re)pick the port
    await withDevice(async repl => setInfo(await probe(repl)));
    setStatus('Device checked and rebooted');
  });

  const upload = () => run('device', async () => {
    const db = database!;
    abort.current = new AbortController();
    setSent(0);
    let started = 0;
    await withDevice(async repl => {
      await install(repl, {
        data: db.data,
        names: db.names,
        sample: db.sample,
        chunkSize: chunk,
        allowDelete,
        signal: abort.current!.signal,
        status: setStatus,
        progress: bytes => {
          started ||= performance.now();
          setSent(bytes);
          setRate(bytes / Math.max(0.001, (performance.now() - started) / 1000));
        }
      });
      setInfo(await probe(repl));
    });
    setStatus('Installed, verified and rebooted');
  });

  function save() {
    const url = URL.createObjectURL(new Blob([database!.data]));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'dns.db';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const strategy = database && info ? chooseStrategy(info, database.data.length) : null;
  const percent = database ? (100 * sent) / database.data.length : 0;
  const remaining = database && rate ? (database.data.length - sent) / rate : 0;

  return (
    <div className="app updater">
      <header className="topbar">
        <div>
          <div className="brand"><span className="brand-mark">◉</span> Mi-Hole Updater</div>
          <div className="subtitle">Fetch, build and install the DNS block database</div>
        </div>
        <div className="header-actions">
          <span role="status">{status}</span>
          <a className="button" href="#/">← Back to dashboard</a>
        </div>
      </header>

      {!serial && (
        <div className="error-banner">
          This browser has no Web Serial support. Use desktop Chrome or Edge on
          http://localhost or HTTPS. You can still build and save dns.db here.
        </div>
      )}
      {error && <div className="error-banner" role="alert">{error}</div>}

      <main className="dashboard">
        <section className="panel">
          <div className="panel-header">
            <h2>1. Blocklist source</h2>
            <div className="row">
              {PRESETS.map(([name, url]) => (
                <button key={url} className="button" disabled={!!busy}
                  onClick={() => { setUrls(url); setFiles([]); }}>
                  {name}
                </button>
              ))}
            </div>
          </div>
          <div className="body">
            <label>
              List URLs, one per line (merged)
              <textarea rows={3} value={urls} spellCheck={false} disabled={!!busy}
                onChange={e => setUrls(e.target.value)} />
            </label>
            <label>
              Local files (used instead of the URLs when selected)
              <input type="file" multiple disabled={!!busy}
                onChange={e => setFiles(Array.from(e.target.files ?? []))} />
            </label>
            <div className="row">
              <button className="button primary" disabled={!!busy} onClick={build}>
                Fetch and build
              </button>
              <button className="button" disabled={!database} onClick={save}>
                Save dns.db
              </button>
            </div>
          </div>
          {database && (
            <>
              <div className="config-grid">
                <Cell label="Domains" value={formatNumber(database.names)} />
                <Cell label="Database size" value={formatSize(database.data.length)} />
                <Cell label="Labels / states" value={`${formatNumber(database.labels)} / ${formatNumber(database.states)}`} />
                <Cell label="Rejected lines" value={formatNumber(database.rejected)} />
              </div>
              {database.rejected > 0 && (
                <div className="body muted mono">
                  Rejected examples: {database.rejectedSamples.join('  |  ')}
                </div>
              )}
            </>
          )}
        </section>

        <section className="panel activity-panel">
          <div className="panel-header">
            <h2>2. Device (USB)</h2>
            <button className="button" disabled={!serial || !!busy} onClick={check}>
              Select port and check
            </button>
          </div>
          {info ? (
            <div className="config-grid">
              <Cell label="Database path" value={info.path} />
              <Cell label="Installed" value={info.names === null ? 'none' : `${formatNumber(info.names)} domains, ${formatSize(info.current)}`} />
              <Cell label="Free flash" value={formatSize(info.free)} />
              <Cell label="MicroPython" value={info.version} />
            </div>
          ) : (
            <div className="empty-state">
              Checking briefly stops DNS service, then reboots the board.
            </div>
          )}
          <div className="body row">
            <label>
              Chunk size
              <select value={chunk} disabled={!!busy} onChange={e => setChunk(Number(e.target.value))}>
                <option value={3072}>3072 (fast)</option>
                <option value={768}>768</option>
                <option value={192}>192 (safest)</option>
              </select>
            </label>
          </div>
        </section>

        <section className="panel activity-panel">
          <div className="panel-header"><h2>3. Install</h2></div>
          <div className="body">
            {strategy === 'swap' && <p>There is room for both copies. The old database stays until the new one is verified.</p>}
            {strategy === 'too-big' && <p className="warn">The new database does not fit on this device. Choose a smaller list.</p>}
            {strategy === 'replace' && (
              <label className="row warn">
                <input type="checkbox" checked={allowDelete} disabled={!!busy}
                  onChange={e => setAllowDelete(e.target.checked)} />
                Not enough room for two copies: delete the old database first.
                If the upload fails, DNS stays down until a retry succeeds.
              </label>
            )}
            {!strategy && <p className="muted">Build a database and check the device first.</p>}
            <p className="muted">
              DNS is offline during the upload. If this computer uses the Mi-Hole
              for DNS, build the database before you start.
            </p>
            <div className="row">
              <button className="button primary" onClick={upload}
                disabled={!!busy || !serial || !strategy || strategy === 'too-big' || (strategy === 'replace' && !allowDelete)}>
                Upload to device
              </button>
              {busy === 'device' && (
                <button className="button" onClick={() => abort.current?.abort(new Error('Upload cancelled'))}>
                  Cancel upload
                </button>
              )}
            </div>
            {status.startsWith('Installed') && !busy && (
              <p>
                Done. The board is rebooting; <a href="#/">return to the dashboard</a>.
              </p>
            )}
            {sent > 0 && database && (
              <>
                <progress max={100} value={percent} />
                <div className="muted">
                  {percent.toFixed(1)}% · {formatSize(sent)} of {formatSize(database.data.length)} · {formatSize(rate)}/s
                  {busy && remaining > 0 && ` · about ${Math.ceil(remaining / 60)} min left`}
                </div>
              </>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
