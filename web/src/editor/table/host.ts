/**
 * What the table widget knows about the editor it sits in (stage 4, step 5).
 *
 * The widget reads the table, writes an edit, undoes, focuses and uploads
 * through this interface and nothing else; `cm/cm-host.ts` is the one place that
 * turns each call into CodeMirror. Types only: a position is a plain number
 * (where the table starts in the document), a text change is plain data.
 */
import type { CommentsBridge } from '../comment-highlights';
import type { PageContext } from '../live-preview';
import type { FlagName } from '../../flags';

/** A change to the document: replace [from, to) with `insert`. */
export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/** The lines of a table as written in the document, the metadata line above it included. */
export interface TableSlice {
  from: number;
  to: number;
  /** `> ` and the like for a table inside a callout or quote; empty otherwise. */
  prefix: string;
  /** The document text of [from, to), prefixes still on. */
  text: string;
}

export interface TableHost {
  /* ------------------------------------------------------------ flags -- */
  /** The document may not be edited (a viewer, a locked page). */
  readonly readOnly: boolean;
  /** Live preview, not source mode. */
  isLive(): boolean;
  /** Whether a client feature flag (`web/src/flags.ts`) is on. */
  flag(name: FlagName): boolean;
  /** False once the editor is gone from the page; an upload that finishes later checks it. */
  isAlive(): boolean;
  /** Where a closing popup menu hands focus back to. */
  readonly returnFocusTo: HTMLElement;

  /* ------------------------------------------------- page / settings -- */
  pageContext(): PageContext;
  emojiFavourites(): readonly string[];
  /** The comments panel's hook, or null when commenting is off. */
  comments(): CommentsBridge | null;

  /* ---------------------------------------------------------- reading -- */
  /** Every table widget mounted in the editor. */
  widgets(): HTMLElement[];
  /**
   * Where the table drawn in `wrap` starts in the document. The adapter keeps
   * the position and maps it through every change, so it is right mid-update
   * too; it throws for a node that is not in the editor, or one it never saw
   * (see `safePosAtDOM`).
   */
  positionOf(wrap: HTMLElement): number;
  /** True when the update in progress deleted the whole table drawn in `wrap` (the element is about to show another table). */
  wasReplaced(wrap: HTMLElement): boolean;
  /** The table that contains document position `at`, or null if none is there. */
  readTable(at: number): TableSlice | null;
  /** How many tables start before `at` (0-based index of the table at `at`). */
  tableIndexAt(at: number): number;
  /** The whole document as text. */
  docText(): string;

  /* ----------------------------------------------------------- writing -- */
  /** One edit, as a single undo step. Throws if the editor is mid-update. */
  write(changes: TextChange[] | TextChange): void;
  /**
   * Runs `run` (which writes) so that its change joins the document's last undo
   * step instead of becoming a step of its own; a plain write when there is
   * nothing to join. For the alignment a live cell writes when it closes: one
   * Ctrl+Z after leaving the cell takes back the typing, not an invisible
   * change of blanks first.
   */
  joinUndo(run: () => void): void;
  /** Pins every scroller where it is; the returned function gives the position back after the write. */
  holdViewport(): () => void;
  /** A transient message over the editor, with an optional button. */
  toast(message: string, action?: { label: string; run: () => void }): void;
  /** Put the caret in the document at the table, in source (the bar's `</>` button). */
  revealSource(wrap: HTMLElement): void;

  /* ------------------------------------------------- focus / history -- */
  /** Hand focus back to the document. */
  focus(): void;
  /** The document's own undo/redo, for a cell whose own history is spent. */
  undo(): void;
  redo(): void;
  /**
   * Put the document's caret on the line just under the table drawn in `wrap`,
   * without scrolling or taking focus. A cell that writes on every keystroke
   * leaves the caret there while it is open: the document's undo restores the
   * selection from before the change and scrolls to it, and from inside the
   * table that is the table's own source or somewhere far from the cell.
   * Does nothing when no such line exists (a table that ends the document),
   * or when called from inside an editor update (callers defer to a microtask).
   */
  placeCaretBelow(wrap: HTMLElement): void;

  /* ------------------------------------------------------------ images -- */
  /** The OS image picker; see `chooseImageFiles`. */
  chooseImages(onPicked: (images: File[]) => void, onCancel?: () => void): void;
  /** Uploads one file to the page's space and gives the link target to write; reads the page context once, now. */
  uploader(): (file: File) => Promise<string>;
}
