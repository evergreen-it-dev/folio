/**
 * Pasting and dropping files into the page.
 *
 * The upload is the only side effect; everything that reaches the document goes
 * through a normal `view.dispatch`, so it lands in Yjs and the undo history like
 * anything the user typed. A placeholder line marks the spot while the request
 * is in flight and is re-located by exact text match at commit time — if the
 * author deleted it meanwhile, nothing is inserted.
 */
import { EditorView } from '@codemirror/view';
import type { EditorState, Extension, TransactionSpec } from '@codemirror/state';
import { t } from './i18n';
import { isLive, pageContextFacet } from './live-preview';
import { pastedImages, pastedTable, tablePasteEdit } from './block-paste';
import { showToast } from './toast';
import type { AssetUploader, TextEdit } from './upload-text';
import {
  imageCaption,
  assetLinkTarget,
  markdownFor,
  placeholderFor,
  replacePlaceholderEdit,
  replaceClipboardImageEdit,
  lineInsertEdit,
  isImageFile,
  PageRequiredError,
  uploadFailure,
} from './upload-text';
import {
  convertClipboardHtml,
  htmlHasRichFormatting,
  isFolioClipboardHtml,
  looksLikeMarkdown,
  type ConvertedClipboardHtml,
} from './html-paste';
// The pure half moved to `upload-text.ts`; everything is still importable from here.
export * from './upload-text';
/* ---------------------------------------------------------------- upload -- */

export const uploadAsset: AssetUploader = async (space, file, pageId) => {
  const body = new FormData();
  // The file belongs to the page it is uploaded to; the server reads this field, so it goes before the file.
  if (pageId) body.append('pageId', pageId);
  // Field name must stay "file" — see the multipart handler in server/routes.ts.
  body.append('file', file, file.name);

  const response = await fetch(`/api/spaces/${encodeURIComponent(space)}/assets`, {
    method: 'POST',
    body,
    credentials: 'same-origin',
  });
  if (!response.ok) {
    const failed = (await response.json().catch(() => ({}))) as { code?: unknown };
    if (failed.code === 'page_required') throw new PageRequiredError('page_required');
    throw new Error(`upload failed with ${response.status}`);
  }

  const data = (await response.json()) as { url?: unknown; path?: unknown };
  if (typeof data.url !== 'string' || !data.url) throw new Error('upload response has no url');
  return typeof data.path === 'string' && data.path ? { url: data.url, path: data.path } : { url: data.url };
};

/* -------------------------------------------------------------- handling -- */

/** Uploads run one after another so two files never share a placeholder. */
export async function insertFiles(
  view: EditorView,
  files: readonly File[],
  at: number,
  upload: AssetUploader,
): Promise<void> {
  const { space, pagePath, pageId } = view.state.facet(pageContextFacet);
  let pos = at;

  for (const file of files) {
    if (!view.dom.isConnected) return; // page switched away mid-upload

    pos = Math.min(pos, view.state.doc.length);
    const placeholder = placeholderFor(file.name);
    const edit = lineInsertEdit(view.state.doc.lineAt(pos), pos, placeholder);
    view.dispatch({ changes: edit });
    const hint = edit.from + edit.insert.indexOf(placeholder);

    let markdown = '';
    try {
      const uploaded = await upload(space, file, pageId);
      markdown = markdownFor(file.name, assetLinkTarget(uploaded, pagePath), isImageFile(file));
    } catch (error) {
      if (view.dom.isConnected) showToast(view, uploadFailure(error, file.name));
    }

    if (!view.dom.isConnected) return;
    const replace = replacePlaceholderEdit(view.state.doc.toString(), placeholder, markdown, hint);
    if (!replace) continue;
    const settled = settleUploadedImage(view.state, replace, markdown !== '' && isImageFile(file));
    view.dispatch(settled);
    pos = replace.from + replace.insert.length;
  }
}

/**
 * The transaction that swaps a placeholder for the finished image. Live mode shows
 * the source of an image the caret touches, and a caret left on the placeholder's
 * line (CodeMirror keeps it before text inserted at it) would hide the picture
 * until the user moves away. So when the only selection is a caret still on the
 * placeholder, it moves to the start of the next line — a new empty last line is
 * added in the same transaction when the image ends the document. A caret the
 * user moved elsewhere, and any range selection, stay exactly as they are.
 */
export function settleUploadedImage(state: EditorState, replace: TextEdit, isImage: boolean): TransactionSpec {
  const { doc, selection } = state;
  const line = doc.lineAt(replace.from);
  const caret = selection.main;
  const caretOnPlaceholder =
    selection.ranges.length === 1 && caret.empty && caret.from >= replace.from && caret.from <= replace.to;
  // Only an image that is the whole line becomes a widget; anything else is left alone.
  if (!isImage || !caretOnPlaceholder || line.from !== replace.from || line.to !== replace.to) {
    return { changes: replace };
  }
  const atEnd = line.to === doc.length;
  return {
    changes: atEnd ? { ...replace, insert: `${replace.insert}\n` } : replace,
    selection: { anchor: replace.from + replace.insert.length + 1 },
  };
}

function pasteInsertEdit(
  view: EditorView,
  from: number,
  to: number,
  text: string,
  block: boolean,
): TextEdit {
  if (!block) return { from, to, insert: text };
  const doc = view.state.doc;
  const here = doc.lineAt(from);
  if (from === to && here.text.trim() === '') {
    // An empty line between blocks: keep one blank line on each side, so the pasted blocks neither glue onto
    // the paragraph above nor lazily continue into the one below.
    const prev = here.number > 1 ? doc.line(here.number - 1).text.trim() !== '' : false;
    const next = here.number < doc.lines ? doc.line(here.number + 1).text.trim() !== '' : false;
    return { from, to, insert: `${prev ? '\n' : ''}${text}${next ? '\n' : ''}` };
  }
  const before = view.state.doc.lineAt(from).text.slice(0, from - view.state.doc.lineAt(from).from);
  const endLine = view.state.doc.lineAt(to);
  const after = endLine.text.slice(to - endLine.from);
  return {
    from,
    to,
    insert: `${before.trim() ? '\n' : ''}${text}${after.trim() ? '\n' : ''}`,
  };
}

/** Insert converted HTML once, then resolve every embedded image in place. */
export async function insertConvertedHtml(
  view: EditorView,
  converted: ConvertedClipboardHtml,
  from: number,
  to: number,
  upload: AssetUploader,
): Promise<void> {
  if (!converted.markdown) return;
  const { space, pagePath, pageId } = view.state.facet(pageContextFacet);
  // Leave room for the cursor after the last block if it becomes a widget.
  const { markdown, block } = converted;
  const parts = markdown.split('\n\n');
  const tail = parts.at(-1) ?? '';
  // One newline suffices before a paragraph even when an image follows it.
  const separateBefore = parts.length === 1 || !!pastedTable(parts[0]) || !!pastedImages(parts[0]);
  const edit: TextEdit & { caret?: number } = pastedTable(tail) || pastedImages(tail)
    ? tablePasteEdit(view.state.doc, from, to, markdown, separateBefore)
    : pasteInsertEdit(view, from, to, markdown, block);
  const caret = edit.caret ?? (from + edit.insert.indexOf(markdown) + markdown.length);
  view.dispatch({
    changes: edit,
    selection: { anchor: caret },
    userEvent: 'input.paste',
    scrollIntoView: true,
  });

  for (const image of converted.images) {
    if (!view.dom.isConnected) return;
    let url = '';
    try {
      url = assetLinkTarget(await upload(space, image.file, pageId), pagePath);
    } catch (error) {
      showToast(view, uploadFailure(error, image.file.name));
    }
    if (!view.dom.isConnected) return;
    const edit = replaceClipboardImageEdit(view.state.doc.toString(), image.marker, url);
    if (edit) view.dispatch({ changes: edit });
  }
}

/**
 * Open the OS image picker. `onPicked` gets the image files (at least one);
 * `onCancel` runs when nothing usable came back: the dialog was dismissed or
 * only non-images were chosen. Shared by the page slash menu and the table
 * cell's one.
 */
export function chooseImageFiles(view: EditorView, onPicked: (images: File[]) => void, onCancel?: () => void): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.multiple = true;
  input.style.position = 'fixed';
  input.style.left = '-9999px';
  input.style.opacity = '0';
  document.body.appendChild(input);

  const cleanup = () => input.remove();
  input.addEventListener('cancel', () => {
    cleanup();
    onCancel?.();
  });
  input.addEventListener('change', () => {
    const chosen = filesFrom(input.files);
    cleanup();
    if (chosen.length === 0) {
      onCancel?.();
      return;
    }

    // `accept` is a hint, not a guarantee: most pickers let you override it.
    const images = chosen.filter(isImageFile);
    if (images.length < chosen.length) {
      showToast(view, t('upload.onlyImages'));
    }
    if (images.length === 0) {
      onCancel?.();
      return;
    }
    onPicked(images);
  });

  input.click();
}

/**
 * Slash-menu entry point: ask for files, then run the same upload pipeline that
 * paste and drop use. Cancelling the dialog inserts nothing.
 */
export function pickImageFiles(view: EditorView, upload: AssetUploader = uploadAsset): void {
  chooseImageFiles(view, (images) => {
    view.focus();
    void insertFiles(view, images, view.state.selection.main.head, upload);
  });
}

function filesFrom(list: FileList | null | undefined): File[] {
  return list ? Array.from(list) : [];
}

function hasFiles(transfer: DataTransfer | null): boolean {
  return !!transfer && Array.from(transfer.types).includes('Files');
}

/**
 * Paste and drop handling. Pasted non-images are left to CodeMirror (a copied
 * spreadsheet cell should stay text); dropped non-images are uploaded and
 * inserted as a plain link.
 */
export function assetUploads(upload: AssetUploader = uploadAsset): Extension {
  return EditorView.domEventHandlers({
    paste(event, view) {
      if (view.state.readOnly) return false;
      const plain = event.clipboardData?.getData('text/plain') ?? '';
      const images = filesFrom(event.clipboardData?.files).filter(isImageFile);
      if (images.length > 0) {
        event.preventDefault();
        const caption = imageCaption(plain);
        if (isLive(view.state)) {
          const files = images.map((file) => ({ file, marker: 'folio-clipboard-image://' + crypto.randomUUID() }));
          const lines = files.map(({ file, marker }) => markdownFor(file.name, marker, true));
          if (caption) lines.unshift(caption.replace(/\r\n?/g, '\n'));
          const markdown = lines.join('\n\n');
          const { from, to } = view.state.selection.main;
          void insertConvertedHtml(view, { markdown, images: files, block: true }, from, to, upload);
        } else {
          void insertFiles(view, images, view.state.selection.main.head, upload);
        }
        return true;
      }

      // Google Docs (and most rich editors) put formatting in text/html. Docs
      // also embeds copied images as data URLs rather than File objects, so the
      // file-only branch above can never see them.
      const html = event.clipboardData?.getData('text/html') ?? '';
      if (!html) return false;
      // "Source" is a plain-text editor: whatever the clipboard's HTML twin
      // says, the user wants the raw text. And in live mode, text that already
      // reads as markdown must be pasted verbatim — turndown would escape it.
      if (!isLive(view.state)) return false;
      // Copied out of Folio's own Live edit: `text/plain` IS the markdown.
      if (isFolioClipboardHtml(html) && (event.clipboardData?.getData('text/plain') ?? '') !== '') return false;
      // Google Docs' plain-text list/link markup also "looks like markdown",
      // but its HTML twin carries real formatting (links, bold, lists…) that
      // plain text can't — only skip the HTML conversion when the HTML has
      // nothing worth converting.
      if ((looksLikeMarkdown(plain) || /[\r\n]/.test(plain)) && !htmlHasRichFormatting(html)) return false;
      let converted: ConvertedClipboardHtml | null = null;
      try {
        converted = convertClipboardHtml(html);
      } catch {
        // Conversion is an enhancement. If malformed clipboard HTML defeats
        // it, leave the event untouched and CodeMirror will paste text/plain.
        return false;
      }
      if (!converted?.markdown) return false;
      // Plain text must preserve whitespace at both ends of the selection.
      if (!converted.block && plain.trim() === converted.markdown) return false;
      event.preventDefault();
      const { from, to } = view.state.selection.main;
      void insertConvertedHtml(view, converted, from, to, upload);
      return true;
    },

    // Without preventDefault here the browser navigates to the dropped file.
    dragover(event) {
      if (hasFiles(event.dataTransfer)) event.preventDefault();
      return false;
    },

    drop(event, view) {
      const files = filesFrom(event.dataTransfer?.files);
      if (files.length === 0) return false;
      event.preventDefault();
      const at =
        view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
      void insertFiles(view, files, at, upload);
      return true;
    },
  });
}
