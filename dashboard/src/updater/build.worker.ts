// Copyright © 2026 Roger B. Leuthner. All rights reserved.  This software is provided for informational and educational purposes. Use of this software does not imply endorsement by the author of any particular use or application. The author assumes no responsibility or liability for any damages or consequences arising from its use.

// Runs the database build off the UI thread.

import { buildDatabase } from './dnsdb.ts';

const post = (message: unknown, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(message, transfer);

self.onmessage = (event: MessageEvent<string>) => {
  try {
    const result = buildDatabase(event.data, status => post({ status }));
    post({ result }, [result.data.buffer]);
  } catch (error) {
    post({ error: error instanceof Error ? error.message : String(error) });
  }
};
