/** Worker thread of runExport (exportThread.ts): one job at a time; pictures are asked for by message. */
import { once } from 'node:events';
import { MessageChannel, parentPort } from 'node:worker_threads';
import { buildDocx, type LoadedImage, type LoadImage } from './docxDocument.js';
import { printBody } from './printHtml.js';
import type { ExportJob, ExportMessage } from './exportThread.js';

const send = (message: ExportMessage): void => parentPort!.postMessage(message, message.type === 'image' ? [message.port] : []);

const loadImage: LoadImage = async (url, maxBytes) => {
  const { port1, port2 } = new MessageChannel();
  const answer = once(port1, 'message');
  send({ type: 'image', url, maxBytes, port: port2 });
  const [image] = (await answer) as [LoadedImage | null];
  port1.close();
  return image;
};

parentPort!.on('message', async (job: ExportJob) => {
  try {
    send({ type: 'done', result: job.kind === 'print' ? await printBody(job.markdown) : await buildDocx(job.markdown, job.title, loadImage) });
  } catch (err) {
    send({ type: 'failed', message: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  }
});
