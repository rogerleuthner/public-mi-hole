// Copyright © 2026 Roger B. Leuthner. All rights reserved.  This software is provided for informational and educational purposes. Use of this software does not imply endorsement by the author of any particular use or application. The author assumes no responsibility or liability for any damages or consequences arising from its use.

// Turns common blocklist syntaxes into one bare domain per line. This replaces
// the manual editing step previously needed before running dns_build.py.

export type LineResult =
  | { kind: 'domain'; domain: string }
  | { kind: 'ignored' }   // blank, comment, header
  | { kind: 'rejected' }; // looked like a rule, but is not a blockable name

const HOSTS_SINKS = new Set(['0.0.0.0', '127.0.0.1', '::', '::1']);

const LOCAL_NAMES = new Set([
  'localhost', 'localhost.localdomain', 'local', 'broadcasthost',
  'ip6-localhost', 'ip6-loopback', '0.0.0.0'
]);

const IGNORED: LineResult = { kind: 'ignored' };
const REJECTED: LineResult = { kind: 'rejected' };

export function parseLine(raw: string): LineResult {
  let s = raw.trim();

  if (!s || s[0] === '#' || s[0] === '!' || s[0] === '[' || s[0] === ';') {
    return IGNORED;
  }

  const comment = s.search(/\s#/);
  if (comment >= 0) s = s.slice(0, comment).trim();

  if (s.startsWith('||')) {
    // Adblock: only plain "||domain^". Rules with options or paths are
    // narrower than a DNS block, so they are not widened into one.
    if (!s.endsWith('^')) return REJECTED;
    s = s.slice(2, -1);
  } else if (/^(local|address|server)=\//.test(s)) {
    // dnsmasq: local=/domain/  address=/domain/0.0.0.0
    const parts = s.split('/');
    const target = parts[2] ?? '';
    if (parts.length !== 3 || !['', '#', '0.0.0.0', '::'].includes(target)) {
      return REJECTED;
    }
    s = parts[1];
  } else {
    const fields = s.split(/\s+/);
    if (fields.length === 2 && HOSTS_SINKS.has(fields[0])) {
      s = fields[1];
    } else if (fields.length !== 1) {
      return REJECTED;
    }
  }

  if (s.startsWith('*.')) s = s.slice(2);
  if (s.endsWith('.')) s = s.slice(0, -1);
  s = s.toLowerCase();

  if (LOCAL_NAMES.has(s)) return IGNORED;

  // Non-ASCII names: let the URL parser punycode them.
  if (/[^\x00-\x7f]/.test(s)) {
    if (/[/\\?#@:%*|^]/.test(s)) return REJECTED;
    try {
      s = new URL(`http://${s}`).hostname;
    } catch {
      return REJECTED;
    }
  }

  // A single label (e.g. a stray "com") would block an entire TLD.
  if (!s.includes('.') || s.length > 253) return REJECTED;
  if (!/^[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})+$/.test(s)) return REJECTED;
  if (/^\d+(\.\d+){3}$/.test(s)) return REJECTED;

  return { kind: 'domain', domain: s };
}
