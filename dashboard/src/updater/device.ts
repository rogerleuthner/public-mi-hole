// Copyright © 2026 Roger B. Leuthner. All rights reserved.  This software is provided for informational and educational purposes. Use of this software does not imply endorsement by the author of any particular use or application. The author assumes no responsibility or liability for any damages or consequences arising from its use.

// Mi-Hole specific steps layered on the generic REPL.

import { Repl } from './serial.ts';

export interface DeviceInfo {
  path: string;       // database path, absolute
  free: number;       // bytes free on the filesystem
  current: number;    // size of the installed database, 0 if absent
  names: number | null;
  version: string;
}

const q = (value: string) => JSON.stringify(value);

/**
 * Report the database and filesystem state. Also deletes a partial upload
 * left by an earlier failure, so it is not counted as used space.
 */
export async function probe(repl: Repl): Promise<DeviceInfo> {
  return repl.query<DeviceInfo>(`
import os, sys, json, struct
try:
    from config import DATABASE as p
except Exception:
    p = 'dns_database/dns.db'
if not p.startswith('/'):
    p = '/' + p
try:
    os.remove(p + '.new')
except OSError:
    pass
size, names = 0, None
try:
    size = os.stat(p)[6]
    with open(p, 'rb') as f:
        h = f.read(26)
    if h[:4] == b'DNSD':
        names = struct.unpack_from('<I', h, 18)[0]
except OSError:
    pass
s = os.statvfs('/')
print(json.dumps({'path': p, 'free': s[0] * s[3], 'current': size,
    'names': names, 'version': '.'.join(str(x) for x in sys.implementation.version[:3])}))
`);
}

// Spare room required beyond the file itself (LittleFS metadata).
const MARGIN = 64 * 1024;

export type Strategy = 'swap' | 'replace' | 'too-big';

/** swap: old copy stays until the new one is verified. replace: delete first. */
export function chooseStrategy(info: DeviceInfo, size: number): Strategy {
  if (info.free >= size + MARGIN) return 'swap';
  if (info.free + info.current >= size + MARGIN) return 'replace';
  return 'too-big';
}

export interface UploadOptions {
  data: Uint8Array<ArrayBuffer>;
  names: number;
  sample: string;
  chunkSize: number;
  allowDelete: boolean;
  signal: AbortSignal;
  status: (message: string) => void;
  progress: (sent: number) => void;
}

export async function install(repl: Repl, options: UploadOptions) {
  const { data, status } = options;
  const info = await probe(repl); // clears leftovers, fresh free space
  const path = info.path;
  const temp = `${path}.new`;
  const dir = path.slice(0, path.lastIndexOf('/'));

  await repl.exec(`
import os
try:
    os.mkdir(${q(dir || '/')})
except OSError:
    pass
`);
  const strategy = chooseStrategy(info, data.length);

  if (strategy === 'too-big') {
    throw new Error('The database does not fit on the device. Use a smaller list.');
  }
  if (strategy === 'replace') {
    if (!options.allowDelete) {
      throw new Error(
        'Not enough room to keep the old database during upload. ' +
        'Tick "delete the old database first" to continue.'
      );
    }
    status('Deleting old database');
    await repl.exec(`import os\nos.remove(${q(path)})\n`, 30000);
  }

  status('Uploading');
  await repl.writeFile(temp, data, options.chunkSize, options.progress, options.signal);

  status('Verifying SHA-256 on the device');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  const expected = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');

  const actual = await repl.query<string>(`
import hashlib, binascii, json
h = hashlib.sha256()
b = bytearray(4096)
m = memoryview(b)
with open(${q(temp)}, 'rb') as f:
    while True:
        n = f.readinto(b)
        if not n:
            break
        h.update(m[:n])
print(json.dumps(binascii.hexlify(h.digest()).decode()))
`, 120000);

  if (actual !== expected) {
    await repl.exec(`import os\nos.remove(${q(temp)})\n`);
    throw new Error('Checksum mismatch: upload discarded. Please retry.');
  }

  // LittleFS rename replaces an existing file atomically.
  status('Installing');
  await repl.exec(`
import os
try:
    os.rename(${q(temp)}, ${q(path)})
except OSError:
    os.remove(${q(path)})
    os.rename(${q(temp)}, ${q(path)})
`, 30000);

  status('Testing a lookup with dnsd.py');
  const check = await repl.query<[number, boolean]>(`
import json
from dns_database.dnsd import DNSDatabase
d = DNSDatabase(${q(path)}, cache_size=16)
print(json.dumps([len(d), d.contains_or_parent(${q(options.sample)})]))
d.close()
`, 30000);

  if (check[0] !== options.names || !check[1]) {
    throw new Error('Installed, but the on-device lookup test failed.');
  }
}
