import { describe, expect, it } from 'vitest';
import type { TableColumn, TableRow } from '../contracts.js';
import {
  defaultKanbanGroupColumn,
  groupRowsForKanban,
  isKanbanGroupableColumn,
  pickKanbanTitleColumn,
} from './kanban.js';

const STATUS_COL: TableColumn = {
  id: 'status',
  name: 'Status',
  type: 'status',
  options: [
    { value: 'Todo', color: 'gray' },
    { value: 'In progress', color: 'blue' },
    { value: 'Done', color: 'green' },
  ],
};

const SELECT_SINGLE: TableColumn = {
  id: 'priority',
  name: 'Priority',
  type: 'select',
  options: [
    { value: 'High', color: 'red' },
    { value: 'Low', color: 'gray' },
  ],
};

const SELECT_MULTI: TableColumn = {
  id: 'tags',
  name: 'Tags',
  type: 'select',
  multiple: true,
  options: [{ value: 'Backend', color: 'purple' }],
};

describe('isKanbanGroupableColumn / defaultKanbanGroupColumn', () => {
  it('accepts status and single select, rejects multi-select and other types', () => {
    expect(isKanbanGroupableColumn(STATUS_COL)).toBe(true);
    expect(isKanbanGroupableColumn(SELECT_SINGLE)).toBe(true);
    expect(isKanbanGroupableColumn(SELECT_MULTI)).toBe(false);
    expect(isKanbanGroupableColumn({ id: 'title', name: 'Title', type: 'text' })).toBe(false);
    expect(isKanbanGroupableColumn({ id: 'owner', name: 'Owner', type: 'user' })).toBe(false);
  });

  it('prefers status over single select for default grouping column', () => {
    expect(defaultKanbanGroupColumn([SELECT_MULTI, SELECT_SINGLE, STATUS_COL])?.id).toBe('status');
    expect(defaultKanbanGroupColumn([SELECT_MULTI, SELECT_SINGLE])?.id).toBe('priority');
    expect(defaultKanbanGroupColumn([SELECT_MULTI])).toBeUndefined();
  });
});

describe('pickKanbanTitleColumn', () => {
  it('picks the first visible text column, falling back to first non-groupBy column', () => {
    const num: TableColumn = { id: 'points', name: 'Points', type: 'number' };
    const title: TableColumn = { id: 'task', name: 'Task', type: 'text' };
    expect(pickKanbanTitleColumn([STATUS_COL, num, title], 'status')?.id).toBe('task');
    expect(pickKanbanTitleColumn([STATUS_COL, num], 'status')?.id).toBe('points');
    expect(pickKanbanTitleColumn([STATUS_COL], 'status')?.id).toBe('status');
    expect(pickKanbanTitleColumn([], 'status')).toBeUndefined();
  });
});

describe('groupRowsForKanban', () => {
  it('keeps declared option order including empty options, plus No value and out-of-list values', () => {
    const rows: TableRow[] = [
      { id: 'r1', values: { status: 'Done' } },
      { id: 'r2', values: { status: null } },
      { id: 'r3', values: { status: 'Legacy' } },
      { id: 'r4', values: { status: 'Todo' } },
      { id: 'r5', values: { status: '' } },
      { id: 'r6', values: { status: 'Legacy' } },
    ];

    const groups = groupRowsForKanban(rows, STATUS_COL);
    expect(groups.map((g) => ({ kind: g.kind, value: g.value, ids: g.rows.map((r) => r.id) }))).toEqual([
      { kind: 'option', value: 'Todo', ids: ['r4'] },
      { kind: 'option', value: 'In progress', ids: [] },
      { kind: 'option', value: 'Done', ids: ['r1'] },
      { kind: 'empty', value: null, ids: ['r2', 'r5'] },
      { kind: 'outOfList', value: 'Legacy', ids: ['r3', 'r6'] },
    ]);
  });

  it('does not collide when a declared option is literally named "empty" or "null"', () => {
    const col: TableColumn = {
      id: 'stage',
      name: 'Stage',
      type: 'select',
      options: [
        { value: 'empty', color: 'gray' },
        { value: 'null', color: 'blue' },
      ],
    };
    const rows: TableRow[] = [
      { id: 'r1', values: { stage: 'empty' } },
      { id: 'r2', values: { stage: 'null' } },
      { id: 'r3', values: { stage: null } },
    ];
    const groups = groupRowsForKanban(rows, col);
    expect(groups.map((g) => [g.key, g.rows.map((r) => r.id)])).toEqual([
      ['opt:empty', ['r1']],
      ['opt:null', ['r2']],
      ['empty', ['r3']],
    ]);
  });

  it('keeps rows visible as out-of-list columns even when options list is empty', () => {
    const col: TableColumn = { id: 'stage', name: 'Stage', type: 'select', options: [] };
    const rows: TableRow[] = [
      { id: 'r1', values: { stage: 'Draft' } },
      { id: 'r2', values: { stage: null } },
    ];
    const groups = groupRowsForKanban(rows, col);
    expect(groups.map((g) => ({ kind: g.kind, value: g.value, ids: g.rows.map((r) => r.id) }))).toEqual([
      { kind: 'empty', value: null, ids: ['r2'] },
      { kind: 'outOfList', value: 'Draft', ids: ['r1'] },
    ]);
  });

  it('normalizes array values defensively without dropping any row', () => {
    const rows: TableRow[] = [
      { id: 'r1', values: { status: ['', 'Done'] } },
      { id: 'r2', values: { status: [] } },
    ];
    const groups = groupRowsForKanban(rows, STATUS_COL);
    expect(groups.find((g) => g.value === 'Done')?.rows.map((r) => r.id)).toEqual(['r1']);
    expect(groups.find((g) => g.kind === 'empty')?.rows.map((r) => r.id)).toEqual(['r2']);
  });
});
