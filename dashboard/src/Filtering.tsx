// Copyright © 2026 Roger B. Leuthner. All rights reserved.  This software is provided for informational and educational purposes. Use of this software does not imply endorsement by the author of any particular use or application. The author assumes no responsibility or liability for any damages or consequences arising from its use.

import { useCallback, useEffect, useState } from 'react';

import { getActivity, getClients, getFilter, saveFilter } from './api';
import type {
  ActivityItem,
  DeviceSettings,
  FilterMode,
  FilterSettings,
  RankedItem
} from './types';

const MODE_NAMES: Record<FilterMode, string> = {
  blocklist: 'Blocklist',
  allowlist: 'Allowlist only'
};

const MODE_HELP: Record<FilterMode, string> = {
  blocklist: 'Block names in the database. Everything else resolves.',
  allowlist: 'Resolve only names on your list. Block everything else.'
};

const DOMAIN = /^(?=.{1,253}$)[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})+$/;
const IPV4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.|$)){4}(?<!\.)$/;

const cleanName = (value: string) =>
  value.trim().toLowerCase().replace(/\.$/, '');

const covers = (allow: string[], name: string) =>
  allow.some(entry => name === entry || name.endsWith(`.${entry}`));

export default function Filtering({ active }: { active: boolean }) {
  const [draft, setDraft] = useState<FilterSettings | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState('');
  const [message, setMessage] = useState({ text: '', bad: false });
  const [clients, setClients] = useState<RankedItem[]>([]);
  const [blocked, setBlocked] = useState<ActivityItem[]>([]);
  const [newName, setNewName] = useState('');
  const [newIp, setNewIp] = useState('');

  const fail = (err: unknown) => setMessage({
    text: err instanceof Error ? err.message : 'Unable to contact DNS server',
    bad: true
  });

  const load = useCallback(async () => {
    try {
      setDraft(await getFilter());
      setDirty(false);
      setMessage({ text: '', bad: false });
    } catch (err) {
      fail(err);
    }
  }, []);

  // Reload on return, unless that would discard unsaved edits.
  useEffect(() => {
    if (active && !dirty) void load();
    // Only a change of visibility should trigger this.
  }, [active, load]);

  useEffect(() => {
    if (!active) return;

    const refresh = async () => {
      try {
        const [ranked, activity] = await Promise.all([
          getClients(50),
          getActivity(100)
        ]);
        setClients(ranked.items);

        const seen = new Set<string>();
        setBlocked(activity.items.filter(item => {
          const key = `${item.client} ${item.domain}`;
          if (item.action !== 'blocked' || seen.has(key)) return false;
          seen.add(key);
          return true;
        }).slice(0, 15));
      } catch {
        // Loading and saving report connection errors.
      }
    };

    void refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => window.clearInterval(timer);
  }, [active]);

  function change(next: Partial<FilterSettings>) {
    setDraft(current => current && { ...current, ...next });
    setDirty(true);
    setMessage({ text: '', bad: false });
  }

  function setDevice(ip: string, next: DeviceSettings) {
    const devices = { ...draft!.devices, [ip]: next };
    // An entry with neither a name nor an override carries no information.
    if (!next.name && !next.mode) delete devices[ip];
    change({ devices });
  }

  function allowName(value: string) {
    const name = cleanName(value);

    if (!DOMAIN.test(name)) {
      setMessage({ text: 'Enter a full domain name, such as example.com.', bad: true });
      return;
    }
    if (!draft!.allow.includes(name)) change({ allow: [...draft!.allow, name] });
    setNewName('');
  }

  function addDevice() {
    const ip = newIp.trim();

    if (!IPV4.test(ip)) {
      setMessage({ text: 'Enter a valid IPv4 address.', bad: true });
      return;
    }
    if (!draft!.devices[ip]) {
      change({ devices: { ...draft!.devices, [ip]: {} } });
    }
    setNewIp('');
  }

  async function save() {
    setBusy(true);
    try {
      setDraft(await saveFilter(draft!, token));
      setDirty(false);
      setMessage({ text: 'Saved', bad: false });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  const addresses = Array.from(new Set([
    ...Object.keys(draft?.devices ?? {}),
    ...clients.map(client => client.name)
  ])).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const queries = new Map(clients.map(client => [client.name, client.count]));
  const nameOf = (ip: string) => draft?.devices[ip]?.name || ip;

  return (
    <div className="app filtering">
      <header className="topbar">
        <div>
          <div className="brand">
            <span className="brand-mark">◈</span>
            <span>Mi-Hole · Filtering</span>
          </div>
          <div className="subtitle">Modes, devices and allowed names</div>
        </div>

        <div className="header-actions">
          <a className="button" href="#/">← Back to dashboard</a>
          <input
            type="password"
            aria-label="Admin token"
            placeholder="Admin token"
            value={token}
            onChange={e => setToken(e.target.value)}
          />
          <button className="button" disabled={!dirty || busy} onClick={load}>
            Discard
          </button>
          <button
            className="button primary"
            disabled={!dirty || busy || !token || !draft?.writable}
            onClick={save}
          >
            Save changes
          </button>
        </div>
      </header>

      {message.bad && <div className="error-banner" role="alert">{message.text}</div>}

      {!draft ? (
        <main className="dashboard">
          <button className="button" onClick={load}>Load settings</button>
        </main>
      ) : (
        <main className="dashboard">
          <div role="status" className="save-state">
            {!draft.writable
              ? 'Read-only: set ADMIN_TOKEN in config.py to enable saving.'
              : dirty ? 'Unsaved changes' : message.text}
          </div>

          <section className="panel">
            <div className="panel-header"><h2>Default mode</h2></div>
            <div className="body mode-choices">
              {(Object.keys(MODE_NAMES) as FilterMode[]).map(mode => (
                <button
                  key={mode}
                  className="button mode-choice"
                  aria-pressed={draft.mode === mode}
                  onClick={() => change({ mode })}
                >
                  <strong>{draft.mode === mode ? '●' : '○'} {MODE_NAMES[mode]}</strong>
                  <span>{MODE_HELP[mode]}</span>
                </button>
              ))}
              {draft.mode === 'allowlist' && (
                <p className="warn">
                  Every device without an override will reach only the names on
                  your list. Expect some sites and apps to break.
                </p>
              )}
            </div>
          </section>

          <div className="two-column">
            <section className="panel">
              <div className="panel-header"><h2>Devices</h2></div>
              <div className="body">
                <p className="muted">
                  Reserve an address in your router before overriding it.
                </p>
                {addresses.map(ip => {
                  const device = draft.devices[ip] ?? {};
                  return (
                    <div className="list-row" key={ip}>
                      <div className="grow">
                        <input
                          aria-label={`Name for ${ip}`}
                          placeholder="Add a name"
                          maxLength={32}
                          value={device.name ?? ''}
                          onChange={e => setDevice(ip, { ...device, name: e.target.value })}
                        />
                        <small className="mono muted">
                          {ip} · {queries.get(ip) ?? 0} queries
                        </small>
                      </div>
                      <select
                        aria-label={`Mode for ${ip}`}
                        value={device.mode ?? ''}
                        onChange={e => setDevice(ip, {
                          ...device,
                          mode: (e.target.value || undefined) as FilterMode | undefined
                        })}
                      >
                        <option value="">Use default</option>
                        <option value="blocklist">{MODE_NAMES.blocklist}</option>
                        <option value="allowlist">{MODE_NAMES.allowlist}</option>
                      </select>
                    </div>
                  );
                })}
                <form className="list-row" onSubmit={e => { e.preventDefault(); addDevice(); }}>
                  <input
                    className="grow"
                    aria-label="IP address to add"
                    placeholder="Add an IP address"
                    value={newIp}
                    onChange={e => setNewIp(e.target.value)}
                  />
                  <button className="button">Add device</button>
                </form>
              </div>
            </section>

            <section className="panel">
              <div className="panel-header"><h2>Allowed names</h2></div>
              <div className="body">
                <p className="muted">Shared by all devices. Includes subdomains.</p>
                <form className="list-row" onSubmit={e => { e.preventDefault(); allowName(newName); }}>
                  <input
                    className="grow"
                    aria-label="Domain to allow"
                    placeholder="example.com"
                    value={newName}
                    onChange={e => setNewName(e.target.value)}
                  />
                  <button className="button">Add</button>
                </form>
                {draft.allow.map(name => (
                  <div className="list-row" key={name}>
                    <span className="grow mono">{name}</span>
                    <button
                      className="button"
                      aria-label={`Remove ${name}`}
                      onClick={() => change({ allow: draft.allow.filter(n => n !== name) })}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            </section>
          </div>

          <section className="panel activity-panel">
            <div className="panel-header"><h2>Recently blocked</h2></div>
            <div className="body">
              {blocked.length === 0 && <p className="muted">Nothing blocked yet.</p>}
              {blocked.map(item => (
                <div className="list-row" key={item.id}>
                  <span className="grow mono">{item.domain}</span>
                  <span className="muted">{nameOf(item.client)}</span>
                  <span className="muted">{item.match}</span>
                  <button
                    className="button"
                    disabled={covers(draft.allow, item.domain)}
                    onClick={() => allowName(item.domain)}
                  >
                    {covers(draft.allow, item.domain) ? 'Added' : 'Allow'}
                  </button>
                </div>
              ))}
            </div>
          </section>
        </main>
      )}
    </div>
  );
}
