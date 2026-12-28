/** Worker thread of startPageConverter (confluenceImport.ts): one message per page in, its Markdown out. */
import { parentPort, workerData } from 'node:worker_threads';
import { buildTurndownService, convertImportedPage, type ConversionLinks, type PageToConvert } from './confluenceImport.js';

const td = buildTurndownService();
parentPort!.on('message', (page: PageToConvert) => {
  parentPort!.postMessage(convertImportedPage(td, page, workerData as ConversionLinks));
});
