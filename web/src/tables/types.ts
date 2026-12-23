import type { ReactNode } from 'react';
import type { RowMoveTarget, TableCellValue, TableColumn, TableDoc, TableRow, TableView } from '@shared/contracts';

/**
 * Round 26 (DATA TABLES) — TABLES-UI zone-local types.
 *
 * Everything that crosses a zone boundary (TableDoc/TableColumn/TableView/
 * TableRow/TableCellValue) comes from @shared/contracts and is NOT redefined
 * here. What lives in this file is purely how the UI talks to itself: the
 * role gate, the draft-view state described in spec §5, and the patch shape
 * the grid's onChange is translated into.
 */

/** Space role, as it reaches the table UI. Drives `disabled`/`lockRows`. */
export type TableRole = 'viewer' | 'editor' | 'admin';

export function canEdit(role: TableRole): boolean {
  return role !== 'viewer';
}

/** Only an editor/admin may persist a view; a viewer may still drive a local draft (spec §5). */
export function canSaveViews(role: TableRole): boolean {
  return role !== 'viewer';
}

/**
 * The single shape every mutation in this zone is expressed as.
 *
 * NORMATIVE (DEV-PLAN R26, "Agent 4"): the grid's `onChange(value,
 * operations)` is translated into these patches *by operation*, never by
 * diffing the whole row array — on 5 000 rows a full diff is both slow and
 * ambiguous (it cannot tell "row deleted" from "row moved"). Wave 3 hands
 * these to COLLAB-TABLES' `editTableDoc(id, patch)` / the Y.Doc binding
 * verbatim; wave 1 applies them to local mock state via applyPatch() in
 * ./patch.ts. The union is deliberately closed so the collab side can
 * exhaustively switch on `kind`.
 */
export type TablePatch =
  | { kind: 'rows:create'; at: number; rows: TableRow[] }
  // `values` is a PARTIAL set of cells — only the ones that changed, not the
  // whole row (see translateOperations). Typed as TableCellValue rather than
  // `unknown` so applying a patch back onto a TableRow needs no cast, and so
  // the collab side in wave 3 gets the real value union to switch on.
  | { kind: 'rows:update'; rows: { id: string; values: Record<string, TableCellValue> }[] }
  | { kind: 'rows:delete'; ids: string[] }
  // Manual order: only the row's own rank changes (never a clone-delete-reinsert).
  | { kind: 'rows:move'; id: string; target: RowMoveTarget }
  | { kind: 'columns:create'; at: number; column: TableColumn }
  | { kind: 'columns:update'; id: string; patch: Partial<TableColumn> }
  | { kind: 'columns:delete'; id: string }
  | { kind: 'views:create'; view: TableView }
  | { kind: 'views:update'; id: string; patch: Partial<TableView> }
  | { kind: 'views:delete'; id: string };

/** Where a TablePatch goes. Wave 1: local state. Wave 3: the CRDT binding. */
export type TablePatchSink = (patch: TablePatch) => void;

/** A sink that can also apply several patches as one transaction (one undo step, one frame to peers). */
export type TableBatchPatchSink = TablePatchSink & { batch?: (patches: readonly TablePatch[]) => void };

/**
 * A view being edited locally without being saved (spec §5): "playing with
 * a filter" must never rewrite the shared view, nor produce a commit. `base` is
 * the saved view this draft descends from; `dirty` drives the appearance of
 * the "Save changes" / "Add as a new view" buttons.
 */
export interface ViewDraft {
  baseId: string;
  view: TableView;
  dirty: boolean;
}

/** Row-height token → px. Grid-wide, not per-row — see spec §12a, constraint 2. */
export const ROW_HEIGHT_PX: Record<TableView['rowHeight'], number> = {
  short: 32,
  medium: 44,
  tall: 64,
};

/**
 * Comments on cells, handed in by the shell (the comment data and panel live
 * in app/comments; the grid only draws markers and reports clicks). Absent:
 * the table has no comments (a share link, a signed-out reader).
 */
export interface TableCommentsProps {
  /** May start a thread: shows the add button on a hovered cell. */
  canComment: boolean;
  /** Open threads per cell: rowId -> columnId -> thread ids. */
  cells: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  /** The cell being talked about (a hovered or opened thread, the draft), ringed in the grid. */
  highlight?: { rowId: string; columnId: string } | null;
  /** Asks for a cell to be brought into view; a new object each time, even for the same cell. */
  reveal?: { rowId: string; columnId: string } | null;
  addLabel: string;
  markerLabel: (count: number) => string;
  onStart: (rowId: string, columnId: string) => void;
  onOpenThread: (threadId: string) => void;
}

/** Undo/redo bridge from the table's Y.UndoManager so toolbar, shortcuts and toast Undo share one history. */
export interface TableUndoBridge {
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  stopCapturing: () => void;
  /** Runs `fn` as an isolated undo step and returns a callback that undoes it only if it is still top-of-stack. */
  runIsolated: (fn: () => void) => () => boolean;
}

export interface TableToastAction {
  label: string;
  onClick: () => void;
}

export type TableToastFn = (message: string, tone?: 'error' | 'info', action?: TableToastAction) => void;

/** Props of the table zone's public entry point (wired by SHELL-TABLES in wave 3). */
export interface TableEditorProps {
  pageId: string;
  /** Wave 1 supplies this directly from a fixture; wave 3 from the CRDT mirror. */
  doc: TableDoc;
  role?: TableRole;
  /** Deep link from Cmd+K / `?row=<id>` (spec §11). */
  highlightRowId?: string;
  /** Wave 3 wires this to editTableDoc; wave 1 leaves it to internal mock state. */
  onPatch?: TableBatchPatchSink;
  /** Mentionable users for the `user` column type; empty in wave 1 mocks. */
  mentionable?: string[];
  /** The reader's username, for the "is me" filter. Without it (a guest) that filter matches nothing. */
  currentUser?: string;
  /**
   * Builds the deep link the row panel's "copy link" writes to the
   * clipboard. Wave 3 (SHELL-TABLES) supplies a router-aware, ABSOLUTE one;
   * without it the link falls back to the current window.location, which is
   * right for mocks and tests but knows nothing about a router basename and
   * yields a relative path that isn't clickable when pasted.
   */
  rowLinkFor?: (rowId: string) => string;
  /**
   * R23 tail (export view picker, SHELL's zone): notifies the shell which
   * SAVED view is active in the grid, so the header's export menu can default
   * its `?view=` to it. Fired on mount and on every active-view change with
   * the resolved saved view's id (the one the read pipeline actually uses,
   * i.e. after the fall-back-to-first-view when a selected view was deleted).
   * Pure notification — the table surface itself does not change behavior.
   */
  onActiveViewChange?: (viewId: string) => void;
  /** Comments on cells (markers, the add button, reveal); see TableCommentsProps. */
  comments?: TableCommentsProps;
  /** Extra toolbar content (the shell puts the comments toggle here). */
  toolbarExtra?: ReactNode;
  /** Undo controls backed by the live Y.UndoManager. */
  undo?: TableUndoBridge;
  /** Toast notification callback (wired to App's ToastProvider by TablePageView). */
  onToast?: TableToastFn;
}
