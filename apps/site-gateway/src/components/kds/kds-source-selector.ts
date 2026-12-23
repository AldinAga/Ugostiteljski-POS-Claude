/**
 * Chooses where a kitchen board comes from, with hysteresis so a shaky connection does not make
 * the screen jump between the cloud's board and the gateway's own.
 *
 * The signal is the outcome of the gateway's own board requests to the cloud (and, in local mode,
 * of a probe at most every `probeIntervalMs`): kds-web polls the board every few seconds, so it is
 * the freshest reachability signal there is, and it needs no new worker.
 *
 * Defaults are conservative: the gateway starts on the cloud and only serves its own board after
 * `failuresToLocal` failures in a row; it goes back after `successesToCloud` good answers in a row.
 * Unknown state is the cloud.
 */

export type KdsSource = 'cloud' | 'local';

export interface KdsSourceSelectorOptions {
  failuresToLocal?: number;
  successesToCloud?: number;
  probeIntervalMs?: number;
  now?: () => number;
}

export class KdsSourceSelector {
  private state: KdsSource = 'cloud';
  private failures = 0;
  private successes = 0;
  private lastProbeAt = Number.NEGATIVE_INFINITY;
  private readonly failuresToLocal: number;
  private readonly successesToCloud: number;
  private readonly probeIntervalMs: number;
  private readonly now: () => number;

  constructor(options: KdsSourceSelectorOptions = {}) {
    this.failuresToLocal = options.failuresToLocal ?? 2;
    this.successesToCloud = options.successesToCloud ?? 3;
    this.probeIntervalMs = options.probeIntervalMs ?? 10_000;
    this.now = options.now ?? (() => Date.now());
  }

  source(): KdsSource {
    return this.state;
  }

  /** Feed one cloud outcome. A single failure never flips the source, a single success never does. */
  report(ok: boolean): void {
    if (ok) {
      this.failures = 0;
      this.successes += 1;
      if (this.state === 'local' && this.successes >= this.successesToCloud) this.state = 'cloud';
    } else {
      this.successes = 0;
      this.failures += 1;
      if (this.failures >= this.failuresToLocal) this.state = 'local';
    }
  }

  /** In local mode: true at most once per interval, so the screen is never held up by a dead cloud. */
  shouldProbe(): boolean {
    const t = this.now();
    if (t - this.lastProbeAt < this.probeIntervalMs) return false;
    this.lastProbeAt = t;
    return true;
  }
}
