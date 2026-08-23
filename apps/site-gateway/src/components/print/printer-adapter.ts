/**
 * Printer connection adapters.
 *
 * This round implements real delivery only for `network` printers: raw ESC/POS bytes written to
 * a TCP socket on port 9100, the near-universal "raw print" standard supported by essentially
 * every network thermal printer (Epson TM-series, Star, and the vast majority of generic
 * ESC/POS-compatible units).
 *
 * `usb` is a documented future extension point: real USB support requires either a native driver
 * binding (e.g. node-usb / libusb) or an OS print-spooler integration, which is out of scope here.
 * The queue worker recognizes `connection_type = 'usb'` and fails those jobs with a clear,
 * non-crashing error rather than pretending to support them.
 */

import net from 'node:net';

export interface PrinterSendResult {
  success: boolean;
  error?: string;
}

export interface TcpTarget {
  host: string;
  port: number;
}

/** Parse a `host:port` connection target string, defaulting to the raw-print standard port 9100. */
export function parseTcpTarget(connectionTarget: string): TcpTarget {
  const trimmed = (connectionTarget ?? '').trim();
  if (!trimmed) {
    throw new Error('Empty printer connection target');
  }
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon === -1) {
    return { host: trimmed, port: 9100 };
  }
  const host = trimmed.slice(0, lastColon);
  const portStr = trimmed.slice(lastColon + 1);
  const port = Number.parseInt(portStr, 10);
  if (!host || Number.isNaN(port) || port <= 0) {
    throw new Error(`Invalid printer connection target: ${connectionTarget}`);
  }
  return { host, port };
}

/** A sender is anything that can deliver bytes to a printer. Real impl + test doubles both fit this. */
export type PrinterSender = (
  connectionTarget: string,
  payload: Buffer
) => Promise<PrinterSendResult>;

export interface TcpPrinterAdapterOptions {
  timeoutMs?: number;
}

/**
 * Sends a raw ESC/POS byte stream to a network printer over TCP (port 9100 by default).
 * Never throws — connection failures, timeouts, and write errors are all surfaced as a
 * `{ success: false, error }` result so callers (the print queue worker) can mark the job
 * `failed_retryable` without crashing the gateway process.
 */
export class TcpPrinterAdapter {
  private readonly timeoutMs: number;

  constructor(options: TcpPrinterAdapterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  send: PrinterSender = (connectionTarget, payload) => {
    let target: TcpTarget;
    try {
      target = parseTcpTarget(connectionTarget);
    } catch (error) {
      return Promise.resolve({
        success: false,
        error: error instanceof Error ? error.message : 'Invalid connection target',
      });
    }

    return new Promise((resolve) => {
      const socket = new net.Socket();
      let settled = false;

      const finish = (result: PrinterSendResult) => {
        if (settled) return;
        settled = true;
        socket.removeAllListeners();
        socket.destroy();
        resolve(result);
      };

      socket.setTimeout(this.timeoutMs);
      socket.once('timeout', () => finish({ success: false, error: 'PRINTER_CONNECTION_TIMEOUT' }));
      socket.once('error', (err) => finish({ success: false, error: err.message }));

      socket.connect(target.port, target.host, () => {
        socket.write(payload, (err) => {
          if (err) {
            finish({ success: false, error: err.message });
            return;
          }
          finish({ success: true });
        });
      });
    });
  };
}
