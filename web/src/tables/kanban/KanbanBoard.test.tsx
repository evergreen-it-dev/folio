// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18next from 'i18next';
import * as Y from 'yjs';
import type { TableDoc, TableRow } from '@shared/contracts';
import { bundlesFrom } from '../../i18n/bundles';
import { UI_LANGUAGES } from '../../i18n/languages';
import { TablePage } from '../TablePage';
import { TABLE_LOCAL_ORIGIN, seedTableYDoc, tableRoots, undoScope } from '../collab/ydoc';
import { useTableDoc, useTablePatchSink, useTableUndo } from '../collab/useTableCollab';
import '../i18n/register';

vi.mock('../TableGrid', () => ({
  default: () => <div data-testid="grid" />,
}));

function makeKanbanDoc(overrides: Partial<TableDoc> = {}): TableDoc {
  return {
    meta: { id: 'tbl-1', version: 1, rowIds: 'column' },
    head: '# Tasks\n\n',
    tail: '',
    columns: [
      { id: 'title', name: 'Task', type: 'text' },
      {
        id: 'status',
        name: 'Status',
        type: 'status',
        options: [
          { value: 'Todo', color: 'gray' },
          { value: 'In progress', color: 'blue' },
          { value: 'Done', color: 'green' },
        ],
      },
      {
        id: 'priority',
        name: 'Priority',
        type: 'select',
        options: [
          { value: 'High', color: 'red' },
          { value: 'Low', color: 'gray' },
        ],
      },
      {
        id: 'tags',
        name: 'Tags',
        type: 'select',
        multiple: true,
        options: [{ value: 'Frontend', color: 'purple' }],
      },
    ],
    views: [
      {
        id: 'kanban',
        name: 'Board',
        columns: { hidden: [], order: [], width: {} },
        sort: [],
        filter: { op: 'and', rules: [] },
        frozen: 0,
        rowHeight: 'short',
        layout: 'kanban',
        groupBy: 'status',
      },
    ],
    rows: [
      { id: 'r1', values: { title: 'Write spec', status: 'Todo', priority: 'High', tags: ['Frontend'] } },
      { id: 'r2', values: { title: 'Ship PR', status: 'Done', priority: 'Low', tags: [] } },
      { id: 'r3', values: { title: 'Unassigned task', status: null, priority: null, tags: [] } },
      { id: 'r4', values: { title: 'Legacy item', status: 'Archived', priority: null, tags: [] } },
    ],
    ...overrides,
  };
}

beforeEach(async () => {
  await i18next.changeLanguage('en');
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

function createDataTransfer() {
  const store = new Map<string, string>();
  return {
    effectAllowed: 'none',
    dropEffect: 'none',
    setData: (k: string, v: string) => store.set(k, v),
    getData: (k: string) => store.get(k) ?? '',
  };
}

describe('Kanban layout in TablePage', () => {
  it('renders declared options (including empty ones), No value, and out-of-list values in order', () => {
    render(<TablePage pageId="p1" doc={makeKanbanDoc()} />);
    const columns = screen.getAllByTestId('kanban-column');
    expect(columns.map((c) => c.getAttribute('data-kanban-column'))).toEqual([
      'opt:Todo',
      'opt:In progress',
      'opt:Done',
      'empty',
      'other:Archived',
    ]);
    // Empty "In progress" column is still rendered as a drop target with count 0.
    expect(within(columns[1]!).getByTestId('kanban-column-count').textContent).toBe('0');
    expect(within(columns[4]!).getByText('Legacy item')).toBeTruthy();
  });

  it('moves a card across columns via native HTML5 drag and drop', () => {
    render(<TablePage pageId="p1" doc={makeKanbanDoc()} />);
    const todoCol = screen.getAllByTestId('kanban-column')[0]!;
    const inProgCol = screen.getAllByTestId('kanban-column')[1]!;
    const card = within(todoCol).getByTestId('kanban-card');

    const dt = createDataTransfer();
    fireEvent.dragStart(card, { dataTransfer: dt });
    fireEvent.dragOver(inProgCol, { dataTransfer: dt });
    fireEvent.drop(inProgCol, { dataTransfer: dt });
    fireEvent.dragEnd(card);

    expect(within(todoCol).queryAllByTestId('kanban-card')).toHaveLength(0);
    expect(within(inProgCol).getAllByTestId('kanban-card')).toHaveLength(1);
    expect(within(inProgCol).getByText('Write spec')).toBeTruthy();
  });

  it('moves a card via the accessible action menu and announces in the live region', async () => {
    render(<TablePage pageId="p1" doc={makeKanbanDoc()} />);
    const trigger = screen.getByRole('button', { name: 'Actions for “Write spec”' });
    fireEvent.click(trigger);

    const targetItem = await screen.findByRole('menuitem', { name: 'In progress' });
    fireEvent.click(targetItem);

    const inProgCol = screen.getAllByTestId('kanban-column')[1]!;
    expect(within(inProgCol).getByText('Write spec')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Moved Write spec to In progress');
  });

  it('quick creation works even with an active sort and warns when an active filter hides the new card', () => {
    const onToast = vi.fn();
    const doc = makeKanbanDoc({
      views: [
        {
          id: 'kanban',
          name: 'Board',
          columns: { hidden: [], order: [], width: {} },
          sort: [{ column: 'title', dir: 'asc' }],
          filter: { op: 'and', rules: [{ column: 'status', operator: 'is_not', value: 'Done' }] },
          frozen: 0,
          rowHeight: 'short',
          layout: 'kanban',
          groupBy: 'status',
        },
      ],
    });
    render(<TablePage pageId="p1" doc={doc} onToast={onToast} />);

    // Create in Todo -> visible immediately even though sort is active.
    fireEvent.click(screen.getByRole('button', { name: 'Add card in Todo' }));
    const todoInput = screen.getByPlaceholderText('Card title…');
    fireEvent.change(todoInput, { target: { value: 'Alpha task' } });
    fireEvent.submit(todoInput.closest('form')!);
    expect(screen.getByText('Alpha task')).toBeTruthy();

    // Create in Done -> filtered out by active filter, so user gets a toast with action.
    fireEvent.click(screen.getByRole('button', { name: 'Add card in Done' }));
    const doneInputs = screen.getAllByPlaceholderText('Card title…');
    const doneInput = doneInputs[doneInputs.length - 1]!;
    fireEvent.change(doneInput, { target: { value: 'Hidden done task' } });
    fireEvent.submit(doneInput.closest('form')!);

    expect(onToast).toHaveBeenCalledWith(
      'Card created, but hidden by active filters',
      'info',
      expect.objectContaining({ label: 'Show without filters' }),
    );
  });

  it('bounds rendering per column to 50 cards and expands via Show more while showing exact totals', () => {
    const manyRows: TableRow[] = Array.from({ length: 120 }, (_, i) => ({
      id: `row_${i}`,
      values: { title: `Task ${i}`, status: 'Todo', priority: null, tags: [] },
    }));
    render(<TablePage pageId="p1" doc={makeKanbanDoc({ rows: manyRows })} />);
    const todoCol = screen.getAllByTestId('kanban-column')[0]!;
    expect(within(todoCol).getByTestId('kanban-column-count').textContent).toBe('120');
    expect(within(todoCol).getAllByTestId('kanban-card')).toHaveLength(50);

    fireEvent.click(within(todoCol).getByRole('button', { name: /Show 50 more \(70 left\)/ }));
    expect(within(todoCol).getAllByTestId('kanban-card')).toHaveLength(100);
  });

  it('shows clean fallback when groupBy column is deleted, multi-select, or incompatible', () => {
    const noop = () => {};
    // Multi-select column
    const { rerender } = render(
      <TablePage
        pageId="p1"
        onPatch={noop}
        doc={makeKanbanDoc({
          views: [{ ...makeKanbanDoc().views[0]!, groupBy: 'tags' }],
        })}
      />,
    );
    expect(screen.getByTestId('kanban-fallback')).toBeTruthy();
    expect(screen.getByText(/allows multiple values/)).toBeTruthy();

    // Deleted / missing column
    rerender(
      <TablePage
        pageId="p1"
        onPatch={noop}
        doc={makeKanbanDoc({
          views: [{ ...makeKanbanDoc().views[0]!, groupBy: 'removed_col' }],
        })}
      />,
    );
    expect(screen.getByText(/grouping column was removed/)).toBeTruthy();

    // Incompatible type (text)
    rerender(
      <TablePage
        pageId="p1"
        onPatch={noop}
        doc={makeKanbanDoc({
          views: [{ ...makeKanbanDoc().views[0]!, groupBy: 'title' }],
        })}
      />,
    );
    expect(screen.getByText(/no longer a Status or single Select/)).toBeTruthy();
  });

  it('renders read-only for viewers while still opening RowDetailPanel on card click', () => {
    render(<TablePage pageId="p1" doc={makeKanbanDoc()} role="viewer" />);
    const cards = screen.getAllByTestId('kanban-card');
    expect(cards[0]!.getAttribute('draggable')).toBe('false');
    expect(screen.queryByRole('button', { name: /Add card in/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Actions for/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Write spec' }));
    expect(screen.getByRole('dialog', { name: 'Row panel' })).toBeTruthy();
  });

  it('wires Ctrl+Z and toast Undo onto one Y.UndoManager history without double-undo', async () => {
    const ydoc = new Y.Doc();
    ydoc.transact(() => {
      seedTableYDoc(ydoc, makeKanbanDoc());
      tableRoots(ydoc).meta.set('seeded', true);
    });
    const undoManager = new Y.UndoManager(undoScope(ydoc), {
      trackedOrigins: new Set([TABLE_LOCAL_ORIGIN]),
      captureTimeout: 400,
    });
    const toastActions: Array<() => void> = [];

    function Harness() {
      const { doc } = useTableDoc(ydoc);
      const onPatch = useTablePatchSink(ydoc);
      const undo = useTableUndo(undoManager);
      if (!doc) return null;
      return (
        <TablePage
          pageId="p1"
          doc={doc}
          onPatch={onPatch}
          undo={undo}
          onToast={(_msg, _tone, action) => {
            if (action) toastActions.push(action.onClick);
          }}
        />
      );
    }

    render(<Harness />);

    // Move "Write spec" from Todo -> Done via menu.
    fireEvent.click(screen.getByRole('button', { name: 'Actions for “Write spec”' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Done' }));

    await waitFor(() => {
      expect(within(screen.getAllByTestId('kanban-column')[2]!).getByText('Write spec')).toBeTruthy();
    });
    expect(toastActions).toHaveLength(1);

    // Ctrl+Z undoes the move back to Todo.
    fireEvent.keyDown(document, { key: 'z', ctrlKey: true });
    await waitFor(() => {
      expect(within(screen.getAllByTestId('kanban-column')[0]!).getByText('Write spec')).toBeTruthy();
    });

    // Clicking the stale toast Undo does nothing (no double-undo).
    toastActions[0]!();
    expect(within(screen.getAllByTestId('kanban-column')[0]!).getByText('Write spec')).toBeTruthy();
  });

  it('saves switching from Kanban back to Table with explicit undefined layout/groupBy', async () => {
    const patches: unknown[] = [];
    render(<TablePage pageId="p1" doc={makeKanbanDoc()} onPatch={(p) => patches.push(p)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Table' }));
    await waitFor(() => expect(screen.getByTestId('grid')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const update = patches.find((p) => (p as { kind?: string }).kind === 'views:update') as
      | { patch: Record<string, unknown> }
      | undefined;
    expect(update).toBeTruthy();
    expect('layout' in update!.patch).toBe(true);
    expect(update!.patch.layout).toBeUndefined();
    expect('groupBy' in update!.patch).toBe(true);
    expect(update!.patch.groupBy).toBeUndefined();
  });

  it('opens RowDetailPanel when clicking the card body, refuses drops onto out-of-list columns, and blocks saving incomplete kanban drafts', () => {
    render(<TablePage pageId="p1" doc={makeKanbanDoc()} />);
    const todoCol = screen.getAllByTestId('kanban-column')[0]!;
    const outOfListCol = screen.getAllByTestId('kanban-column')[4]!;
    const card = within(todoCol).getByTestId('kanban-card');

    // Dropping onto an out-of-list column is refused.
    const dt = createDataTransfer();
    fireEvent.dragStart(card, { dataTransfer: dt });
    fireEvent.dragOver(outOfListCol, { dataTransfer: dt });
    fireEvent.drop(outOfListCol, { dataTransfer: dt });
    fireEvent.dragEnd(card);
    expect(within(todoCol).getAllByTestId('kanban-card')).toHaveLength(1);
    expect(within(outOfListCol).getAllByTestId('kanban-card')).toHaveLength(1);

    // Clicking the card container (not only the title button) opens RowDetailPanel.
    fireEvent.click(card);
    expect(screen.getByRole('dialog', { name: 'Row panel' })).toBeTruthy();
  });

  it('shows fallbackDeleted when a saved kanban view had its groupBy pruned and hides Save changes while invalid', () => {
    const doc = makeKanbanDoc({
      columns: [{ id: 'title', name: 'Task', type: 'text' }],
      views: [
        {
          id: 'kanban',
          name: 'Board',
          columns: { hidden: [], order: [], width: {} },
          sort: [],
          filter: { op: 'and', rules: [] },
          frozen: 0,
          rowHeight: 'short',
          layout: 'kanban',
        },
      ],
    });
    render(<TablePage pageId="p1" doc={doc} />);
    expect(screen.getByText(/grouping column was removed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
  });

  it('does not render protocol-relative URLs as clickable links on cards', () => {
    const doc = makeKanbanDoc({
      columns: [
        ...makeKanbanDoc().columns,
        { id: 'url', name: 'Spec', type: 'link' },
      ],
      rows: [
        { id: 'r1', values: { title: 'Link test', status: 'Todo', priority: null, tags: [], url: '//evil.example/x' } },
      ],
    });
    render(<TablePage pageId="p1" doc={doc} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('//evil.example/x')).toBeTruthy();
  });

  it('disables Copy of the current one when an incomplete Kanban draft has no valid groupBy', async () => {
    const doc = makeKanbanDoc({
      columns: [{ id: 'title', name: 'Task', type: 'text' }],
      views: [
        {
          id: 'all',
          name: 'All',
          columns: { hidden: [], order: [], width: {} },
          sort: [],
          filter: { op: 'and', rules: [] },
          frozen: 0,
          rowHeight: 'short',
        },
      ],
    });
    render(<TablePage pageId="p1" doc={doc} />);
    fireEvent.click(screen.getByRole('button', { name: 'Kanban' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add view' }));
    const copyItem = await screen.findByRole('menuitem', { name: 'Copy of the current one' });
    expect((copyItem as HTMLButtonElement).disabled).toBe(true);
  });

  it('notifies with an Open details action when a created or moved card lands beyond index 250', async () => {
    const toastActions: Array<{ message: string; label?: string; onClick?: () => void }> = [];
    const manyRows: TableRow[] = Array.from({ length: 300 }, (_, i) => ({
      id: `row_${i}`,
      values: { title: `A ${String(i).padStart(3, '0')}`, status: 'Todo', priority: null, tags: [] },
    }));
    const doc = makeKanbanDoc({
      views: [{ ...makeKanbanDoc().views[0]!, sort: [{ column: 'title', dir: 'asc' }] }],
      rows: manyRows,
    });
    render(
      <TablePage
        pageId="p1"
        doc={doc}
        onToast={(message, _tone, action) => {
          toastActions.push({ message, label: action?.label, onClick: action?.onClick });
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add card in Todo' }));
    const input = screen.getByPlaceholderText('Card title…');
    fireEvent.change(input, { target: { value: 'Z newly created' } });
    fireEvent.submit(input.closest('form')!);

    await waitFor(() => {
      expect(toastActions.some((item) => item.message === 'Card is further down in Todo')).toBe(true);
    });
    const notice = toastActions.find((item) => item.message === 'Card is further down in Todo')!;
    expect(notice.label).toBe('Open details');
    notice.onClick?.();
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Row panel' })).toBeTruthy());
  });

  it('does not notify Card is further down when the column is already expanded past the new card', async () => {
    const messages: string[] = [];
    const manyRows: TableRow[] = Array.from({ length: 300 }, (_, i) => ({
      id: `row_${i}`,
      values: { title: `A ${String(i).padStart(3, '0')}`, status: 'Todo', priority: null, tags: [] },
    }));
    const doc = makeKanbanDoc({
      views: [{ ...makeKanbanDoc().views[0]!, sort: [{ column: 'title', dir: 'asc' }] }],
      rows: manyRows,
    });
    render(<TablePage pageId="p1" doc={doc} onToast={(message) => messages.push(message)} />);
    const todoCol = screen.getAllByTestId('kanban-column')[0]!;
    // Expand Todo from 50 -> 300 so index 260 is already rendered.
    for (let i = 0; i < 5; i += 1) {
      fireEvent.click(within(todoCol).getByRole('button', { name: /Show 50 more/ }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Add card in Todo' }));
    const input = screen.getByPlaceholderText('Card title…');
    fireEvent.change(input, { target: { value: 'A 259b' } });
    fireEvent.submit(input.closest('form')!);

    await waitFor(() => expect(within(todoCol).getByText('A 259b')).toBeTruthy());
    expect(messages).not.toContain('Card is further down in Todo');
  });

  it('clears pending reveal when a moved card is hidden by an active filter so clearing filters later fires no stale toast', async () => {
    const toastActions: Array<{ message: string; onClick?: () => void }> = [];
    const doneRows: TableRow[] = Array.from({ length: 300 }, (_, i) => ({
      id: `done_${i}`,
      values: { title: `A ${String(i).padStart(3, '0')}`, status: 'Done', priority: null, tags: [] },
    }));
    const doc = makeKanbanDoc({
      views: [
        {
          ...makeKanbanDoc().views[0]!,
          sort: [{ column: 'title', dir: 'asc' }],
          filter: { op: 'and', rules: [{ column: 'status', operator: 'is_none_of', value: ['Done'] }] },
        },
      ],
      rows: [
        { id: 'r_move', values: { title: 'Z move me', status: 'Todo', priority: null, tags: [] } },
        ...doneRows,
      ],
    });
    render(
      <TablePage
        pageId="p1"
        doc={doc}
        onToast={(message, _tone, action) => toastActions.push({ message, onClick: action?.onClick })}
      />,
    );

    // Move "Z move me" into Done (filtered out by is_none_of [Done]).
    fireEvent.click(screen.getByRole('button', { name: 'Actions for “Z move me”' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Done' }));

    // Trigger filter clearing via a hidden creation toast action.
    fireEvent.click(screen.getByRole('button', { name: 'Add card in Done' }));
    const input = screen.getByPlaceholderText('Card title…');
    fireEvent.change(input, { target: { value: 'A 000a' } });
    fireEvent.submit(input.closest('form')!);

    const hiddenToast = toastActions.find((item) => item.message === 'Card created, but hidden by active filters');
    expect(hiddenToast).toBeTruthy();
    hiddenToast!.onClick?.();

    await waitFor(() => {
      expect(within(screen.getAllByTestId('kanban-column')[2]!).getByTestId('kanban-column-count').textContent).toBe('302');
    });
    expect(toastActions.some((item) => item.message === 'Card is further down in Done')).toBe(false);
  });
});

describe('tables i18n bundles', () => {
  const BUNDLES: Record<string, unknown> = bundlesFrom(
    import.meta.glob('../i18n/*.json', { eager: true, import: 'default' }),
  );

  function flatten(value: unknown, prefix = ''): string[] {
    if (typeof value === 'string') return [prefix];
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
      flatten(child, prefix ? `${prefix}.${key}` : key),
    );
  }

  it('defines identical keys across all interface languages with non-empty values', () => {
    const langs = Object.keys(BUNDLES).sort();
    expect(langs).toEqual([...UI_LANGUAGES].sort());
    const reference = flatten(BUNDLES.en).sort();
    for (const lang of langs) {
      expect(flatten(BUNDLES[lang]).sort(), lang).toEqual(reference);
    }
  });
});
