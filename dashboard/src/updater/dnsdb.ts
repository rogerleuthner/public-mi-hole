// Copyright © 2026 Roger B. Leuthner. All rights reserved.  This software is provided for informational and educational purposes. Use of this software does not imply endorsement by the author of any particular use or application. The author assumes no responsibility or liability for any damages or consequences arising from its use.

// Port of main/dns_database/dns_build.py (DNSD v4). For the same list of
// domains the output is byte-for-byte identical, including state numbering,
// so any change to the Python builder or dnsd.py must be mirrored here.

import { parseLine } from './parse.ts';

const VERSION = 4;
const HEADER_SIZE = 26;
const LABEL_INDEX_SIZE = 8;
const STATE_SIZE = 9;
const EDGE_SIZE = 8;

export interface BuildResult {
  data: Uint8Array<ArrayBuffer>;
  names: number;
  labels: number;
  states: number;
  edges: number;
  rejected: number;
  rejectedSamples: string[];
  sample: string; // one blocked domain, used to test the upload on-device
}

interface Node {
  children: Map<number, Node> | null;
  terminal: boolean;
  canonical: Node | null;
  id: number;
}

const newNode = (): Node => ({
  children: null, terminal: false, canonical: null, id: -1
});

function fnv1a(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

export function buildDatabase(
  text: string,
  progress: (message: string) => void = () => {}
): BuildResult {
  const root = newNode();
  const labels: string[] = []; // all lower-case ASCII after parseLine
  const labelIds = new Map<string, number>();
  let names = 0;
  let rejected = 0;
  let sample = '';
  const rejectedSamples: string[] = [];

  progress('Parsing domains');

  for (let start = 0; start < text.length;) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end);
    start = end + 1;

    const parsed = parseLine(line);
    if (parsed.kind === 'ignored') continue;
    if (parsed.kind === 'rejected') {
      rejected++;
      if (rejectedSamples.length < 5) {
        rejectedSamples.push(line.trim().slice(0, 80));
      }
      continue;
    }

    const parts = parsed.domain.split('.');
    let node = root;

    for (let i = parts.length - 1; i >= 0; i--) {
      let id = labelIds.get(parts[i]);
      if (id === undefined) {
        id = labels.length;
        labelIds.set(parts[i], id);
        labels.push(parts[i]);
      }
      node.children ??= new Map();
      let child = node.children.get(id);
      if (!child) {
        child = newNode();
        node.children.set(id, child);
      }
      node = child;
    }

    if (!node.terminal) {
      node.terminal = true;
      names++;
      sample ||= parsed.domain;
    }
  }

  if (names === 0) {
    throw new Error('No usable domains found. Is this a blocklist?');
  }

  // Minimize trie -> DAFSA (same post-order traversal as the Python).
  progress('Minimizing graph');

  const registry = new Map<string, Node>();
  const stack: Node[] = [root];
  const done: boolean[] = [false];

  while (stack.length) {
    const node = stack.pop()!;

    if (!done.pop()) {
      stack.push(node);
      done.push(true);
      node.children?.forEach(child => {
        stack.push(child);
        done.push(false);
      });
      continue;
    }

    let signature = node.terminal ? '1' : '0';

    if (node.children) {
      const pairs: [number, number][] = [];
      node.children.forEach((child, label) => {
        pairs.push([label, child.canonical!.id]);
      });
      pairs.sort((a, b) => a[0] - b[0]);
      for (const [label, target] of pairs) signature += `,${label}:${target}`;
    }

    let canonical = registry.get(signature);
    if (!canonical) {
      node.id = registry.size;
      registry.set(signature, node);
      canonical = node;
    }
    node.canonical = canonical;
  }

  // Final label IDs are assigned by (FNV-1a, label).
  progress('Indexing labels');

  const records = labels.map((label, oldId) => ({
    hash: fnv1a(label), label, oldId
  }));
  records.sort((a, b) =>
    a.hash - b.hash || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0)
  );

  const oldToNew = new Uint32Array(labels.length);
  let labelBytes = 0;
  records.forEach((record, newId) => {
    oldToNew[record.oldId] = newId;
    labelBytes += 1 + record.label.length;
  });

  // Number canonical states breadth-first.
  progress('Writing database');

  const stateIds = new Map<Node, number>();
  const queue: Node[] = [root.canonical!];
  stateIds.set(queue[0], 0);
  let edgeCount = 0;

  for (let i = 0; i < queue.length; i++) {
    queue[i].children?.forEach(raw => {
      edgeCount++;
      const child = raw.canonical!;
      if (!stateIds.has(child)) {
        stateIds.set(child, queue.length);
        queue.push(child);
      }
    });
  }

  const labelIndexAt = HEADER_SIZE;
  const labelDataAt = labelIndexAt + records.length * LABEL_INDEX_SIZE;
  const statesAt = labelDataAt + labelBytes;
  const edgesAt = statesAt + queue.length * STATE_SIZE;

  const data = new Uint8Array(edgesAt + edgeCount * EDGE_SIZE);
  const view = new DataView(data.buffer);

  data.set([0x44, 0x4e, 0x53, 0x44, VERSION, 0]); // "DNSD", version, flags
  [records.length, queue.length, edgeCount, names, labelBytes]
    .forEach((value, i) => view.setUint32(6 + i * 4, value, true));

  let offset = 0;
  records.forEach((record, i) => {
    const at = labelIndexAt + i * LABEL_INDEX_SIZE;
    view.setUint32(at, record.hash, true);
    view.setUint32(at + 4, offset, true);

    let p = labelDataAt + offset;
    data[p++] = record.label.length;
    for (let c = 0; c < record.label.length; c++) {
      data[p++] = record.label.charCodeAt(c);
    }
    offset += 1 + record.label.length;
  });

  let edge = 0;
  queue.forEach((node, i) => {
    const transitions: [number, number][] = [];
    node.children?.forEach((child, label) => {
      transitions.push([oldToNew[label], stateIds.get(child.canonical!)!]);
    });
    transitions.sort((a, b) => a[0] - b[0]);

    const at = statesAt + i * STATE_SIZE;
    view.setUint32(at, edge, true);
    view.setUint32(at + 4, transitions.length, true);
    data[at + 8] = node.terminal ? 1 : 0;

    for (const [label, target] of transitions) {
      const e = edgesAt + edge++ * EDGE_SIZE;
      view.setUint32(e, target, true);
      view.setUint32(e + 4, label, true);
    }
  });

  return {
    data,
    names,
    labels: records.length,
    states: queue.length,
    edges: edgeCount,
    rejected,
    rejectedSamples,
    sample
  };
}
