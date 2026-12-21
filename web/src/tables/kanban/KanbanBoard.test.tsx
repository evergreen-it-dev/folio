// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

function todoDoc(extra: TableRow[] = []): TableDoc {
  return makeKanbanDoc({
    rows: [
      { id: 'r1', values: { title: 'Write spec', status: 'Todo', priority: null, tags: [] } },
      { id: 'r5', values: { title: 'Second', status: 'Todo', priority: null, tags: [] } },
      { id: 'r6', values: { title: 'Third', status: 'Todo', priority: null, tags: [] } },
      { id: 'r2', values: { title: 'Ship PR', status: 'Done', priority: null, tags: [] } },
      ...extra,
    ],
  });
}

/** jsdom lays nothing out: give an element the box the hit-test reads. */
function placeAt(el: Element, top: number, height = 40): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ top, bottom: top + height, height, left: 0, right: 280, width: 280, x: 0, y: top, toJSON: () => ({}) } as DOMRect);
}

/** jsdom has no DragEvent, so fireEvent drops `clientY`: set it on the event itself. */
function dragOverAt(el: Element, dataTransfer: ReturnType<typeof createDataTransfer>, clientY: number): void {
  const event = createEvent.dragOver(el, { dataTransfer });
  Object.defineProperty(event, 'clientY', { value: clientY });
  fireEvent(el, event);
}

function cardTitles(column: HTMLElement): string[] {
  return within(column).getAllByTestId('kanban-card').map((c) => within(c).getAllByRole('button')[0]!.textContent ?? '');
}

describe('manual card order in Kanban (spec 005)', () => {
  it('005-AC12: drags within a column with a non-shifting line, steady across gaps and the header; a no-op drop does nothing', () => {
    const patches: unknown[] = [];
    const onToast = vi.fn();
    render(<TablePage pageId="p1" doc={todoDoc()} onPatch={(p) => patches.push(p)} onToast={onToast} />);
    const todo = screen.getAllByTestId('kanban-column')[0]!;
    const list = todo.querySelector('[data-kanban-list]')!;
    expect(list.className).toContain('pt-1.5');
    const [first, second, third] = within(todo).getAllByTestId('kanban-card');
    placeAt(first!, 0);
    placeAt(second!, 48);
    placeAt(third!, 96);

    // No-op: dropping "Write spec" just above "Second" leaves it where it is.
    let dt = createDataTransfer();
    fireEvent.dragStart(first!, { dataTransfer: dt });
    dragOverAt(second!, dt, 50);
    expect(screen.queryByTestId('kanban-drop-indicator')).toBeNull();
    fireEvent.drop(second!, { dataTransfer: dt });
    fireEvent.dragEnd(first!);
    expect(patches).toEqual([]);
    expect(onToast).not.toHaveBeenCalled();

    dt = createDataTransfer();
    fireEvent.dragStart(first!, { dataTransfer: dt });
    dragOverAt(third!, dt, 130);
    const line = within(third!).getByTestId('kanban-drop-indicator');
    expect(line.className).toContain('-bottom-1.5');
    expect(line.className).toContain('pointer-events-none');
    // The gap between cards and the header keep the line where it is.
    dragOverAt(list, dt, 92);
    dragOverAt(todo.querySelector('header')!, dt, -20);
    expect(within(third!).getByTestId('kanban-drop-indicator')).toBeTruthy();
    fireEvent.drop(third!, { dataTransfer: dt });
    fireEvent.dragEnd(first!);

    expect(patches).toEqual([{ kind: 'rows:move', id: 'r1', target: { after: 'r6' } }]);
    expect(onToast).toHaveBeenCalledWith('Moved “Write spec” within Todo', 'info', undefined);
    expect(screen.getByRole('status').textContent).toContain('Moved “Write spec” to position 3 of 3 in Todo');
  });

  it('005-AC12: the card menu moves up, down, to top and bottom, disables what is already true, and keeps focus on the card', async () => {
    render(<TablePage pageId="p1" doc={todoDoc()} />);
    const todo = () => screen.getAllByTestId('kanban-column')[0]!;
    fireEvent.click(screen.getByRole('button', { name: 'Actions for “Write spec”' }));
    expect((await screen.findByRole('menuitem', { name: 'Move up' })).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('menuitem', { name: 'Move to top' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('menuitem', { name: 'Move down' }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to bottom' }));

    expect(cardTitles(todo())).toEqual(['Second', 'Third', 'Write spec']);
    expect(screen.getByRole('status').textContent).toContain('Moved “Write spec” to position 3 of 3 in Todo');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Actions for “Write spec”' })));

    fireEvent.click(screen.getByRole('button', { name: 'Actions for “Write spec”' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    expect(cardTitles(todo())).toEqual(['Second', 'Write spec', 'Third']);
  });

  it('005-AC12: an active sort keeps cross-column moves and turns reorder into a hint', async () => {
    const patches: { kind: string }[] = [];
    const sorted = { ...todoDoc(), views: [{ ...makeKanbanDoc().views[0]!, sort: [{ column: 'title', dir: 'asc' as const }] }] };
    render(<TablePage pageId="p1" doc={sorted} onPatch={(p) => patches.push(p)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for “Write spec”' }));
    expect((await screen.findByRole('menuitem', { name: 'Clear sort to reorder' })).hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('menuitem', { name: 'Move up' })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });

    const [todo, inProgress] = screen.getAllByTestId('kanban-column');
    const cards = within(todo!).getAllByTestId('kanban-card');
    let dt = createDataTransfer();
    fireEvent.dragStart(cards[0]!, { dataTransfer: dt });
    dragOverAt(cards[2]!, dt, 500);
    fireEvent.drop(cards[2]!, { dataTransfer: dt });
    fireEvent.dragEnd(cards[0]!);
    expect(screen.queryByTestId('kanban-drop-indicator')).toBeNull();
    expect(patches).toEqual([]);

    dt = createDataTransfer();
    fireEvent.dragStart(cards[0]!, { dataTransfer: dt });
    fireEvent.dragOver(inProgress!, { dataTransfer: dt });
    fireEvent.drop(inProgress!, { dataTransfer: dt });
    expect(patches.map((p) => p.kind)).toEqual(['rows:update']);
  });

  it('005-AC12: allows reordering inside an out-of-list column', () => {
    const patches: unknown[] = [];
    render(<TablePage pageId="p1" doc={todoDoc([{ id: 'r7', values: { title: 'Old two', status: 'Archived', priority: null, tags: [] } }, { id: 'r8', values: { title: 'Old three', status: 'Archived', priority: null, tags: [] } }])} onPatch={(p) => patches.push(p)} />);
    const archived = screen.getAllByTestId('kanban-column')[4]!;
    const [a, b] = within(archived).getAllByTestId('kanban-card');
    placeAt(a!, 0);
    placeAt(b!, 48);
    const dt = createDataTransfer();
    fireEvent.dragStart(b!, { dataTransfer: dt });
    dragOverAt(a!, dt, 5);
    fireEvent.drop(a!, { dataTransfer: dt });
    expect(patches).toEqual([{ kind: 'rows:move', id: 'r8', target: { before: 'r7' } }]);
  });

  it('005-AC4/AC12: a cross-column drop next to a card is one transaction, and one Undo puts column and place back', async () => {
    const ydoc = new Y.Doc();
    ydoc.transact(() => {
      seedTableYDoc(ydoc, todoDoc([{ id: 'r9', values: { title: 'Done two', status: 'Done', priority: null, tags: [] } }]));
      tableRoots(ydoc).meta.set('seeded', true);
    });
    const undoManager = new Y.UndoManager(undoScope(ydoc), { trackedOrigins: new Set([TABLE_LOCAL_ORIGIN]), captureTimeout: 400 });
    function Harness() {
      const { doc } = useTableDoc(ydoc);
      const onPatch = useTablePatchSink(ydoc);
      const undo = useTableUndo(undoManager);
      return doc ? <TablePage pageId="p1" doc={doc} onPatch={onPatch} undo={undo} /> : null;
    }
    render(<Harness />);
    const [todo, , done] = screen.getAllByTestId('kanban-column');
    const card = within(todo!).getAllByTestId('kanban-card')[1]!; // "Second"
    const [target, after] = within(done!).getAllByTestId('kanban-card'); // "Ship PR", "Done two"
    placeAt(target!, 0);
    placeAt(after!, 48);
    let transactions = 0;
    ydoc.on('afterTransaction', () => transactions++);

    const dt = createDataTransfer();
    fireEvent.dragStart(card, { dataTransfer: dt });
    dragOverAt(target!, dt, 5);
    fireEvent.drop(target!, { dataTransfer: dt });
    fireEvent.dragEnd(card);

    expect(transactions).toBe(1);
    await waitFor(() => expect(cardTitles(screen.getAllByTestId('kanban-column')[2]!)).toEqual(['Second', 'Ship PR', 'Done two']));
    fireEvent.keyDown(document, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(cardTitles(screen.getAllByTestId('kanban-column')[0]!)).toEqual(['Write spec', 'Second', 'Third']));
    expect(cardTitles(screen.getAllByTestId('kanban-column')[2]!)).toEqual(['Ship PR', 'Done two']);
  });

  it('005-AC12: focus follows a card moved past the shown slice of its column', async () => {
    const many: TableRow[] = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, values: { title: `Card ${i}`, status: 'Todo', priority: null, tags: [] } }));
    render(<TablePage pageId="p1" doc={makeKanbanDoc({ rows: many })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for “Card 0”' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to bottom' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Actions for “Card 0”' })));
    expect(screen.getByRole('status').textContent).toContain('position 60 of 60');
  });
});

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
    expect(screen.getByRole('status').textContent).toContain('Moved “Write spec” to In progress (position 1 of 1)');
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

  it('targets the last visible card when dropping below it in a paginated column and treats dragging it below itself as a no-op', () => {
    const patches: unknown[] = [];
    const rows: TableRow[] = Array.from({ length: 60 }, (_, i) => ({
      id: `r${i}`,
      values: { title: `Task ${i}`, status: 'Todo', priority: null, tags: [] },
    }));
    render(<TablePage pageId="p1" doc={makeKanbanDoc({ rows })} onPatch={(p) => patches.push(p)} />);
    const todoCol = screen.getAllByTestId('kanban-column')[0]!;
    const cards = within(todoCol).getAllByTestId('kanban-card');
    expect(cards).toHaveLength(50);
    cards.forEach((card, i) => placeAt(card, i * 50, 40));

    // Drag r0 below the 50th visible card (r49): indicator sits after r49 and drop anchors after r49, not r59.
    const dt1 = createDataTransfer();
    fireEvent.dragStart(cards[0]!, { dataTransfer: dt1 });
    dragOverAt(todoCol, dt1, 50 * 50 + 20);
    const line = cards[49]!.querySelector('[data-testid="kanban-drop-indicator"]');
    expect(line).toBeTruthy();
    expect(line!.className).toContain('-bottom-1.5');
    fireEvent.drop(todoCol, { dataTransfer: dt1 });
    fireEvent.dragEnd(cards[0]!);
    expect(patches).toEqual([{ kind: 'rows:move', id: 'r0', target: { after: 'r49' } }]);

    // Dragging the 50th visible card slightly below its own bottom edge is a no-op (no line, no patch).
    patches.length = 0;
    const dt2 = createDataTransfer();
    const updatedCards = within(todoCol).getAllByTestId('kanban-card');
    updatedCards.forEach((card, i) => placeAt(card, i * 50, 40));
    const lastVisible = updatedCards[49]!;
    fireEvent.dragStart(lastVisible, { dataTransfer: dt2 });
    dragOverAt(todoCol, dt2, 50 * 50 + 20);
    expect(todoCol.querySelector('[data-testid="kanban-drop-indicator"]')).toBeNull();
    fireEvent.drop(todoCol, { dataTransfer: dt2 });
    fireEvent.dragEnd(lastVisible);
    expect(patches).toEqual([]);
  });

  it('stops edge auto-scroll when the pointer leaves the board and resumes on re-entry', () => {
    const frames: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const stepFrame = () => {
      const cb = frames.shift();
      cb?.(16);
    };
    try {
      render(<TablePage pageId="p1" doc={todoDoc()} />);
      const board = screen.getByTestId('kanban-board');
      vi.spyOn(board, 'getBoundingClientRect').mockReturnValue({
        left: 0, right: 300, width: 300, top: 0, bottom: 400, height: 400, x: 0, y: 0, toJSON: () => ({}),
      } as DOMRect);
      const todoCol = screen.getAllByTestId('kanban-column')[0]!;
      const card = within(todoCol).getAllByTestId('kanban-card')[0]!;
      const dt = createDataTransfer();
      fireEvent.dragStart(card, { dataTransfer: dt });

      const overRight = createEvent.dragOver(board, { dataTransfer: dt });
      Object.defineProperty(overRight, 'clientX', { value: 290 });
      Object.defineProperty(overRight, 'clientY', { value: 100 });
      fireEvent(board, overRight);
      stepFrame();
      const afterEdge = board.scrollLeft;
      expect(afterEdge).toBeGreaterThan(0);

      // Moving the pointer over document.body stops scrolling.
      const overBody = createEvent.dragOver(document.body, { dataTransfer: dt });
      Object.defineProperty(overBody, 'clientX', { value: 290 });
      Object.defineProperty(overBody, 'clientY', { value: 100 });
      fireEvent(document.body, overBody);
      stepFrame();
      expect(board.scrollLeft).toBe(afterEdge);

      // Re-entering the board near the edge resumes scrolling.
      const reEnter = createEvent.dragOver(board, { dataTransfer: dt });
      Object.defineProperty(reEnter, 'clientX', { value: 290 });
      Object.defineProperty(reEnter, 'clientY', { value: 100 });
      fireEvent(board, reEnter);
      stepFrame();
      const afterReEnter = board.scrollLeft;
      expect(afterReEnter).toBeGreaterThan(afterEdge);

      // Leaving the window via dragleave on the board (relatedTarget: null) stops scrolling too.
      const leave = createEvent.dragLeave(board, { dataTransfer: dt });
      Object.defineProperty(leave, 'relatedTarget', { value: null });
      fireEvent(board, leave);
      stepFrame();
      expect(board.scrollLeft).toBe(afterReEnter);

      fireEvent.dragEnd(card);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it('falls back focus to the neighboring card when Move to bottom pushes a card past the auto-reveal cap in an out-of-list column', async () => {
    const rows: TableRow[] = Array.from({ length: 260 }, (_, i) => ({
      id: `arch_${i}`,
      values: { title: `Legacy ${i}`, status: 'Archived', priority: null, tags: [] },
    }));
    render(<TablePage pageId="p1" doc={makeKanbanDoc({ rows })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Actions for “Legacy 0”' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to bottom' }));

    const neighborBtn = screen.getByRole('button', { name: 'Actions for “Legacy 1”' });
    await waitFor(() => {
      expect(document.activeElement).toBe(neighborBtn);
    });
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
