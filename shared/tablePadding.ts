import type { Root } from 'mdast';
import { visit } from 'unist-util-visit';

/**
 * Empty cells one document may get for table rows that are shorter than their table. A few kilobytes (a wide header over
 * many rows of one cell) ask for millions, and each costs an object in memory. Past this, rows keep the cells they have.
 */
export const MAX_PADDED_CELLS = 20_000;

export interface PaddingBudget {
  left: number;
}

/** Takes `align` off the tables that no longer fit the budget: remark-rehype and the DOCX export fill rows up only with it. */
export function remarkTablePadding(shared?: PaddingBudget) {
  return (tree: Root): void => {
    const budget = shared ?? { left: MAX_PADDED_CELLS };
    visit(tree, 'table', (table) => {
      let columns = table.align?.length ?? 0;
      let cells = 0;
      for (const row of table.children) {
        // A line right under a table is a row of it, and remarkOfm may have put a formula there, which has no cells.
        const count = row.children?.length ?? 0;
        columns = Math.max(columns, count);
        cells += count;
      }
      const missing = columns * table.children.length - cells;
      if (missing > budget.left) table.align = null;
      else budget.left -= missing;
    });
  };
}
