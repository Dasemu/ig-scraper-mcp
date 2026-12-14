export class QueueFullError extends Error {}

/**
 * Runs async jobs one at a time. The queue is bounded (beyond `maxQueued` a job is refused) and
 * each job has a timeout, so a stuck browser cannot make requests pile up without limit.
 */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  constructor(
    private readonly maxQueued: number,
    private readonly timeoutMs: number,
    // Called when a job times out. It must make the stuck job settle (e.g. close the browser):
    // the next job only starts once the previous one has really finished, never alongside it.
    private readonly onTimeout: () => Promise<void> = async () => undefined,
  ) {}

  get size(): number {
    return this.pending;
  }

  push<T>(label: string, job: () => Promise<T>, timeoutMs = this.timeoutMs): Promise<T> {
    if (this.pending >= this.maxQueued) {
      return Promise.reject(new QueueFullError(`too many queued operations (${this.pending}), try again later`));
    }
    this.pending += 1;

    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    return (async () => {
      await previous;
      const jobPromise = Promise.resolve().then(job);
      let timer: NodeJS.Timeout | undefined;
      void jobPromise
        .catch(() => undefined)
        .finally(() => {
          clearTimeout(timer);
          this.pending -= 1;
          release();
        });
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs} ms`));
          void this.onTimeout().catch(() => undefined);
        }, timeoutMs);
      });
      return Promise.race([jobPromise, timeout]);
    })();
  }
}
