import { vi } from "vitest";

import type { TextureLimits } from "../layout";
import type { TimeSeriesFloodSeries } from "../series";

/** A worker started by the mocked `loadInWorker`, which a test settles. */
export type FakeWorker = {
  url: string | URL;
  limits: TextureLimits;
  /** Terminated: aborted, or settled once. */
  stopped: boolean;
  progress: (fraction: number) => void;
  done: (series: TimeSeriesFloodSeries) => void;
  fail: (error: Error) => void;
};

/**
 * A `loadInWorker` whose workers the test settles, terminated as the real
 * one's are: on abort, and after their first result.
 */
export const createFakeLoader = () => {
  const workers: FakeWorker[] = [];
  const loadInWorker = vi.fn(
    (
      url: string | URL,
      options: {
        limits: TextureLimits;
        signal?: AbortSignal;
        onProgress?: (fraction: number) => void;
      },
    ) =>
      new Promise<TimeSeriesFloodSeries>((resolve, reject) => {
        options.signal?.throwIfAborted();
        const worker: FakeWorker = {
          url,
          limits: options.limits,
          stopped: false,
          progress: (fraction) => {
            if (!worker.stopped) options.onProgress?.(fraction);
          },
          done: (series) => {
            if (worker.stopped) return;
            worker.stopped = true;
            resolve(series);
          },
          fail: (error) => {
            if (worker.stopped) return;
            worker.stopped = true;
            reject(error);
          },
        };
        options.signal?.addEventListener("abort", () => {
          if (worker.stopped) return;
          worker.stopped = true;
          reject(options.signal?.reason);
        });
        workers.push(worker);
      }),
  );
  return { loadInWorker, workers };
};
