// Copyright © 2026 Roger B. Leuthner. All rights reserved.  This software is provided for informational and educational purposes. Use of this software does not imply endorsement by the author of any particular use or application. The author assumes no responsibility or liability for any damages or consequences arising from its use.

// A minimal "mpremote" over the Web Serial API: interrupt the running program,
// enter the MicroPython raw REPL, execute code, and stream a file to flash.

export interface SerialPortLike {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open(options: { baudRate: number; bufferSize?: number }): Promise<void>;
  close(): Promise<void>;
  setSignals?(signals: {
    dataTerminalReady?: boolean;
    requestToSend?: boolean;
  }): Promise<void>;
}

interface SerialLike {
  requestPort(): Promise<SerialPortLike>;
}

export function webSerial(): SerialLike | null {
  return (navigator as unknown as { serial?: SerialLike }).serial ?? null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const RAW_BANNER = 'raw REPL; CTRL-B to exit\r\n';

export class Repl {
  private port: SerialPortLike;
  private reader!: ReadableStreamDefaultReader<Uint8Array>;
  private writer!: WritableStreamDefaultWriter<Uint8Array>;
  private buffer = ''; // protocol traffic from the device is ASCII/UTF-8 text
  private wake: (() => void) | null = null;
  private lost = false;

  private constructor(port: SerialPortLike) {
    this.port = port;
  }

  static async open(port: SerialPortLike, baudRate: number): Promise<Repl> {
    await port.open({ baudRate, bufferSize: 16384 });
    const repl = new Repl(port);
    // Same line state pyserial/mpremote uses; avoids holding an ESP in reset.
    await port.setSignals?.({ dataTerminalReady: true, requestToSend: true });
    repl.reader = port.readable!.getReader();
    repl.writer = port.writable!.getWriter();
    void repl.pump();
    return repl;
  }

  private async pump() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        // A chatty running program must not grow the buffer without bound.
        if (this.buffer.length > 65536) this.buffer = this.buffer.slice(-8192);
        this.wake?.();
      }
    } catch {
      // Unplugged or reset; reported by the next read.
    }
    this.lost = true;
    this.wake?.();
  }

  async close() {
    try { await this.reader.cancel(); } catch { /* already gone */ }
    try { this.reader.releaseLock(); } catch { /* already gone */ }
    try { this.writer.releaseLock(); } catch { /* already gone */ }
    try { await this.port.close(); } catch { /* already gone */ }
  }

  private write(text: string) {
    return this.writer.write(encoder.encode(text));
  }

  /** Consume input through `marker` and return what preceded it. */
  private async readUntil(marker: string, timeoutMs = 5000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const at = this.buffer.indexOf(marker);
      if (at >= 0) {
        const before = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + marker.length);
        return before;
      }
      const left = deadline - Date.now();
      if (this.lost) throw new Error('Serial connection lost');
      if (left <= 0) {
        const tail = this.buffer.slice(-200).trim();
        throw new Error(
          `Timed out waiting for the device${tail ? `. Last output: ${tail}` : ''}`
        );
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, left);
        this.wake = () => { clearTimeout(timer); resolve(); };
      });
      this.wake = null;
    }
  }

  /** Stop main.py and leave the board in a freshly soft-reset raw REPL. */
  async enterRaw() {
    let failure: unknown;

    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await this.write('\r\x03');
        await sleep(100);
        await this.write('\x03');
        await sleep(300);
        this.buffer = '';
        await this.write('\r\x01');
        await this.readUntil(`${RAW_BANNER}>`, 3000);

        // Soft reset frees the heap and sockets; main.py does not run in raw mode.
        await this.write('\x04');
        await this.readUntil('soft reboot', 5000);
        await this.readUntil(RAW_BANNER, 10000);
        return;
      } catch (error) {
        failure = error;
        if (this.lost) break;
        await sleep(1000);
      }
    }

    throw failure;
  }

  private async start(code: string) {
    await this.readUntil('>');
    // Paced like mpremote's non-paste fallback so UART bridges keep up.
    for (let i = 0; i < code.length; i += 256) {
      await this.write(code.slice(i, i + 256));
      await sleep(10);
    }
    await this.write('\x04');
    await this.readUntil('OK');
  }

  private async finish(timeoutMs: number): Promise<string> {
    const out = await this.readUntil('\x04', timeoutMs);
    const err = await this.readUntil('\x04', timeoutMs);
    if (err) {
      const lines = err.trim().split('\n');
      throw new Error(`Device error: ${lines[lines.length - 1]}`);
    }
    return out;
  }

  async exec(code: string, timeoutMs = 10000): Promise<string> {
    await this.start(code);
    return this.finish(timeoutMs);
  }

  /** Run code that prints one JSON value. */
  async query<T>(code: string, timeoutMs = 10000): Promise<T> {
    const lines = (await this.exec(code, timeoutMs)).trim().split('\n');
    return JSON.parse(lines[lines.length - 1]) as T;
  }

  /**
   * Stream `data` into `path`. The device requests each chunk with "+", so
   * neither side can overrun the other. Base64 keeps control bytes (notably
   * Ctrl-C) off the wire, so a stalled transfer can still be interrupted.
   */
  async writeFile(
    path: string,
    data: Uint8Array,
    chunkSize: number,
    progress: (sent: number) => void,
    signal: AbortSignal
  ) {
    await this.start(
      [
        'import sys, binascii',
        `f = open(${JSON.stringify(path)}, 'wb')`,
        `left = ${data.length}`,
        'try:',
        '    while left:',
        `        n = min(left, ${chunkSize})`,
        "        sys.stdout.write('+')",
        '        b = sys.stdin.buffer.read((n + 2) // 3 * 4)',
        '        f.write(binascii.a2b_base64(b))',
        '        left -= n',
        'finally:',
        '    f.close()',
        ''
      ].join('\n')
    );

    try {
      for (let at = 0; at < data.length; at += chunkSize) {
        signal.throwIfAborted();
        // A "\x04" before "+" means the device script failed (e.g. disk full).
        await this.expectRequest();
        const chunk = data.subarray(at, at + chunkSize);
        await this.write(btoa(String.fromCharCode(...chunk)));
        progress(at + chunk.length);
      }
      await this.finish(30000);
    } catch (error) {
      await this.write('\x03').catch(() => {});
      throw error;
    }
  }

  private async expectRequest() {
    const deadline = Date.now() + 20000;
    for (;;) {
      if (this.buffer.startsWith('+')) {
        this.buffer = this.buffer.slice(1);
        return;
      }
      if (this.buffer.startsWith('\x04')) {
        await this.finish(5000); // throws with the device traceback
        throw new Error('Device ended the transfer early');
      }
      if (this.lost) throw new Error('Serial connection lost');
      if (Date.now() > deadline) {
        throw new Error('Transfer stalled. Try a smaller chunk size.');
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 250);
        this.wake = () => { clearTimeout(timer); resolve(); };
      });
      this.wake = null;
    }
  }

  /** Hard reset so boot.py and main.py run normally. The port may drop. */
  async reset() {
    await this.start('import machine\nmachine.reset()\n');
  }
}
