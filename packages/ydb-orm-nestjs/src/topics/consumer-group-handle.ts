import type { YdbConsumerHandle } from '@ycforge/ydb-orm';
import type {
  YdbConsumerManagedState,
  YdbManagedConsumerStats,
} from './topics-consumer-manager.js';

/**
 * Aggregate handle of one logical consumer that may read N topics (#303).
 *
 * Structurally it is still a `YdbConsumerHandle`, so existing single-topic code
 * (`map.get(key)?.stop()`, `await handle.done`) keeps working: `stop`, `stats`
 * and `done` describe the whole logical consumer. The per-topic read loops are
 * exposed through `handles` (topic path → core handle).
 */
export interface YdbConsumerGroupHandle extends YdbConsumerHandle {
  /**
   * Resolves when the initial start of every topic handle has settled; it does
   * not reject (a start failure is reported through the restart policy).
   */
  readonly started: Promise<void>;
  /**
   * Pending while the consumer is `restarting`; resolves on `stopped` and
   * rejects with the first failure once the circuit breaker opens (`failed`).
   */
  readonly done: Promise<void>;
  /** Topic path → handle of that topic's read loop (running topics only). */
  readonly handles: ReadonlyMap<string, YdbConsumerHandle>;
  readonly topicPaths: readonly string[];
  /** Aggregate snapshot; the same shape as `manager.stats()[].stats`. */
  readonly stats: Readonly<YdbManagedConsumerStats>;
  /** Aggregate state (severity: failed > restarting > … > idle). */
  readonly state: YdbConsumerManagedState;
  stop(options?: {
    mode?: 'drain' | 'abort';
    timeoutMs?: number;
  }): Promise<void>;
}

/** Manager callbacks behind a group handle (one record). */
export interface ConsumerGroupHandleSource {
  handles(): ReadonlyMap<string, YdbConsumerHandle>;
  stats(): Readonly<YdbManagedConsumerStats>;
  state(): YdbConsumerManagedState;
  stop(options?: {
    mode?: 'drain' | 'abort';
    timeoutMs?: number;
  }): Promise<void>;
}

export class ConsumerGroupHandle implements YdbConsumerGroupHandle {
  readonly started: Promise<void>;
  readonly done: Promise<void>;
  private resolveStarted!: () => void;
  private resolveDone!: () => void;
  private rejectDone!: (error: unknown) => void;
  private startedSettled = false;
  private doneSettled = false;

  constructor(
    private readonly source: ConsumerGroupHandleSource,
    readonly topicPaths: readonly string[],
  ) {
    this.started = new Promise<void>((resolve) => {
      this.resolveStarted = resolve;
    });
    this.done = new Promise<void>((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    // A consumer that is never awaited must not raise an unhandled rejection.
    void this.done.catch(() => undefined);
  }

  get handles(): ReadonlyMap<string, YdbConsumerHandle> {
    return this.source.handles();
  }

  get stats(): Readonly<YdbManagedConsumerStats> {
    return this.source.stats();
  }

  get state(): YdbConsumerManagedState {
    return this.source.state();
  }

  stop(options?: {
    mode?: 'drain' | 'abort';
    timeoutMs?: number;
  }): Promise<void> {
    return this.source.stop(options);
  }

  /** Manager seam: the initial start attempt has settled. */
  markStarted(): void {
    if (this.startedSettled) return;
    this.startedSettled = true;
    this.resolveStarted();
  }

  /** Manager seam: the logical consumer reached a terminal state. */
  settle(error?: unknown): void {
    if (this.doneSettled) return;
    this.doneSettled = true;
    if (error === undefined) this.resolveDone();
    else this.rejectDone(error);
  }
}
