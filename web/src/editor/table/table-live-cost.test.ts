/**
 * What writing a cell on every keystroke costs in Yjs, with the column padding
 * kept up on each keystroke and with it left for the moment the cell closes
 * (editor cleanup, stage 4, step 10).
 *
 * The serializer aligns every column to its widest cell, so a character typed
 * into the widest cell of a column adds a space to every other row of the table.
 * Both ways are replayed against a Y.Text: 30 characters typed into the widest
 * cell of a 20 x 6 table, counting the changes made, the updates Yjs emits and
 * their bytes. The numbers are logged; the assertions pin the decision (padding
 * once, on exit) and that both ways end on the same text.
 */
import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { lineChanges, unpaddedLineChanges, type LineChange } from './model/line-changes';
import { parseGfmTable, serializeGfmTable, setCell } from './model/gfm-table';

const ROWS = 20;
const COLS = 6;

function makeTable(): string {
  const header = Array.from({ length: COLS }, (_, c) => `h${c}`);
  const body = Array.from({ length: ROWS }, (_, r) => Array.from({ length: COLS }, (_, c) => `r${r}c${c}`));
  const lines = [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...body.map((row) => `| ${row.join(' | ')} |`)];
  return serializeGfmTable(parseGfmTable(lines.join('\n'))!);
}

interface Run {
  changes: number;
  updates: number;
  bytes: number;
  stateBytes: number;
  text: string;
}

function replay(write: (written: string, next: string) => LineChange[], exitPad: boolean): Run {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('content');
  ytext.insert(0, makeTable());
  let updates = 0;
  let bytes = 0;
  let changes = 0;
  ydoc.on('update', (u: Uint8Array) => {
    updates++;
    bytes += u.length;
  });
  const apply = (list: LineChange[]) => {
    changes += list.length;
    ydoc.transact(() => {
      for (const c of [...list].sort((x, y) => y.from - x.from)) {
        if (c.to > c.from) ytext.delete(c.from, c.to - c.from);
        if (c.insert) ytext.insert(c.from, c.insert);
      }
    });
  };
  // The widest cell: row 10, column 2 (long text, so every keystroke widens the column).
  const typed = 'x'.repeat(30);
  let value = 'r10c2-wide-cell';
  let table = parseGfmTable(ytext.toString())!;
  table = setCell(table, 10, 2, value);
  apply(lineChanges(ytext.toString(), serializeGfmTable(table)));
  updates = 0;
  bytes = 0;
  changes = 0;
  for (const ch of typed) {
    value += ch;
    const written = ytext.toString();
    const next = serializeGfmTable(setCell(parseGfmTable(written)!, 10, 2, value));
    apply(write(written, next));
  }
  if (exitPad) {
    const written = ytext.toString();
    apply(lineChanges(written, serializeGfmTable(parseGfmTable(written)!)));
  }
  return { changes, updates, bytes, stateBytes: Y.encodeStateAsUpdate(ydoc).length, text: ytext.toString() };
}

describe('writing a cell on every keystroke: Yjs cost of the column padding', () => {
  const padded = replay(lineChanges, false);
  const unpadded = replay(unpaddedLineChanges, true);

  it('reports the numbers and ends on the same text either way', () => {
    // eslint-disable-next-line no-console
    console.log(
      `30 keystrokes into the widest cell of a ${ROWS}x${COLS} table\n` +
        `  padding on every keystroke: ${padded.changes} changes, ${padded.updates} updates, ${padded.bytes} bytes sent, state ${padded.stateBytes} bytes\n` +
        `  padding once on exit:       ${unpadded.changes} changes, ${unpadded.updates} updates, ${unpadded.bytes} bytes sent, state ${unpadded.stateBytes} bytes`,
    );
    expect(unpadded.text).toBe(padded.text);
  });

  it('padding on every keystroke rewrites every row each time; padding on exit costs a small fraction', () => {
    expect(padded.changes).toBeGreaterThanOrEqual(30 * (ROWS + 1));
    expect(unpadded.changes).toBeLessThan(padded.changes / 5);
    expect(unpadded.bytes).toBeLessThan(padded.bytes / 3);
    expect(unpadded.stateBytes).toBeLessThan(padded.stateBytes);
  });

  it('while the cell is open the unpadded writes touch the typed cell only', () => {
    const run = replay(unpaddedLineChanges, false);
    expect(run.changes).toBe(30);
    expect(parseGfmTable(run.text)!.rows[10][2]).toBe('r10c2-wide-cell' + 'x'.repeat(30));
  });
});
