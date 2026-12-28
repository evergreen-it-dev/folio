/**
 * Print, PDF and DOCX versions are parsed and built in a thread of their own. What a text costs there cannot be told
 * before: a few hundred kilobytes can take a gigabyte, or minutes. In the thread that ends the export, which is
 * answered with 413, and not the server, and nobody waits for it but those who export.
 */
import type { MessagePort } from 'node:worker_threads';
import { Worker } from 'node:worker_threads';
import { getHeapStatistics } from 'node:v8';
import { HttpError } from '../errors.js';
import type { LoadedImage, LoadImage } from './docxDocument.js';

export type ExportJob = { kind: 'print'; markdown: string } | { kind: 'docx'; markdown: string; title: string };
export type ExportMessage =
  | { type: 'image'; url: string; maxBytes: number; port: MessagePort }
  | { type: 'done'; result: string | Uint8Array }
  | { type: 'failed'; message: string };

/** Of the thread's own work: reading and drawing the pictures of a DOCX does not count. */
const TIME_LIMIT_MS = { short: 30_000, long: 120_000 };
/** With the pictures: nothing that they wait for may hold up the exports behind this one for good. */
const TOTAL_LIMIT_MS = 300_000;
/** Half of what the server itself may take, so that both fit where Node sized its memory by the machine. */
const MEMORY_MB = Math.round(Math.min(1024, Math.max(256, getHeapStatistics().heap_size_limit / 2 ** 21)));
/** A thread that nobody needs goes away with its memory. */
const IDLE_MS = 60_000;
/** Longer texts wait for each other only, so that an ordinary page does not wait for one of them. */
const LONG_TEXT = 50_000;
const MAX_WAITING = 20;

const tooLarge = () => new HttpError(413, 'the text is too large to export in one document; export smaller parts of it, or Markdown');

class Lane {
  private worker: Worker | undefined;
  private idle: NodeJS.Timeout | undefined;
  private last: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  constructor(private readonly timeLimitMs: number) {}

  async run(job: ExportJob, loadImage: LoadImage | undefined): Promise<string | Uint8Array> {
    if (this.waiting >= MAX_WAITING) {
      const busy = new HttpError(503, 'too many exports are being made; try again in a minute');
      busy.retryAfter = 60;
      throw busy;
    }
    this.waiting += 1;
    const turn = this.last.then(() => this.export(job, loadImage));
    this.last = turn.catch(() => undefined);
    try {
      return await turn;
    } finally {
      this.waiting -= 1;
    }
  }

  private start(): Worker {
    const worker = new Worker(new URL('./exportWorker.ts', import.meta.url), { execArgv: ['--import', 'tsx'], resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB } });
    worker.on('error', () => undefined); // without a listener an error between two jobs would end the server
    worker.on('exit', () => {
      if (this.worker === worker) this.worker = undefined;
    });
    return worker;
  }

  private async export(job: ExportJob, loadImage: LoadImage | undefined): Promise<string | Uint8Array> {
    clearTimeout(this.idle);
    const worker = (this.worker ??= this.start());
    worker.ref();
    let healthy = false;
    let timer: NodeJS.Timeout | undefined;
    let total: NodeJS.Timeout | undefined;
    let settle = (): void => undefined;
    try {
      const result = await new Promise<string | Uint8Array>((resolve, reject) => {
        let left = this.timeLimitMs;
        let since = 0;
        let settled = false;
        const watch = (): void => {
          since = performance.now();
          timer = setTimeout(() => reject(tooLarge()), Math.max(0, left));
        };
        const onMessage = (message: ExportMessage): void => {
          if (message.type === 'image') {
            const { port } = message;
            left -= performance.now() - since;
            clearTimeout(timer);
            const answer = (image: LoadedImage | null): void => {
              if (settled) return;
              watch();
              port.postMessage(image);
            };
            (loadImage ? loadImage(message.url, message.maxBytes) : Promise.resolve(null)).then(answer, () => answer(null));
            return;
          }
          healthy = true;
          if (message.type === 'done') resolve(message.result);
          else reject(new Error(`the export failed: ${message.message}`));
        };
        const onError = (err: Error & { code?: string }): void => reject(err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? tooLarge() : err);
        const onExit = (): void => reject(tooLarge());
        worker.on('message', onMessage).on('error', onError).on('exit', onExit);
        settle = () => {
          settled = true;
          worker.off('message', onMessage).off('error', onError).off('exit', onExit);
        };
        watch();
        total = setTimeout(() => reject(tooLarge()), TOTAL_LIMIT_MS);
        worker.postMessage(job);
      });
      return result;
    } finally {
      clearTimeout(timer);
      clearTimeout(total);
      settle();
      if (healthy) {
        worker.unref();
        this.idle = setTimeout(() => this.stop(worker), IDLE_MS).unref();
      } else await this.stop(worker);
    }
  }

  private async stop(worker: Worker): Promise<void> {
    if (this.worker === worker) this.worker = undefined;
    await worker.terminate();
  }
}

const lanes = { short: new Lane(TIME_LIMIT_MS.short), long: new Lane(TIME_LIMIT_MS.long) };

/** The HTML body of a print document, or the bytes of a DOCX. `loadImage` reads the pictures of a DOCX. */
export function runExport(job: ExportJob, loadImage?: LoadImage): Promise<string | Uint8Array> {
  return (job.markdown.length > LONG_TEXT ? lanes.long : lanes.short).run(job, loadImage);
}
