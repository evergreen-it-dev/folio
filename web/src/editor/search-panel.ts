/**
 * The find and replace panel, drawn as part of Folio instead of the stock
 * grey one from @codemirror/search. It is a compact card floating at the top
 * right of the editor (under the pinned toolbar, over the text, never pushing
 * the layout), built on the package's own commands and query state, so keys,
 * highlighting and replace behave exactly as CodeMirror documents them. The
 * stock `[main-field]` marker is kept on the find input: `openSearchPanel`
 * looks for it to focus and select the input on a second ⌘F.
 */
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  replaceAll,
  replaceNext,
  SearchQuery,
  setSearchQuery,
} from '@codemirror/search';
import { EditorView, runScopeHandlers, type Panel, type ViewUpdate } from '@codemirror/view';
import { t } from './i18n';

/** More matches than this are counted as "N+" so a huge page stays cheap to type into. */
const COUNT_LIMIT = 5000;

/** Whether the replace row was last left open; it survives closing the panel. */
let replaceOpen = false;

export function countMatches(view: EditorView, query: SearchQuery): { total: number; current: number } {
  if (!query.search || !query.valid) return { total: 0, current: 0 };
  const sel = view.state.selection.main;
  let total = 0;
  let current = 0;
  const cursor = query.getCursor(view.state);
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    total++;
    if (next.value.from === sel.from && next.value.to === sel.to) current = total;
    if (total >= COUNT_LIMIT) break;
  }
  return { total, current };
}

function button(className: string, label: string, hint: string, text: string, onClick: () => void): HTMLButtonElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = className;
  el.textContent = text;
  el.title = hint;
  el.setAttribute('aria-label', label);
  // Keep focus in the input while buttons are used.
  el.addEventListener('mousedown', (event) => event.preventDefault());
  el.addEventListener('click', onClick);
  return el;
}

export function createFindPanel(view: EditorView): Panel {
  const initial = getSearchQuery(view.state);
  let current = initial;
  const readOnly = view.state.readOnly;

  const dom = document.createElement('div');
  dom.className = 'folio-find';
  dom.setAttribute('role', 'search');

  const field = (name: string, value: string, placeholder: string): HTMLInputElement => {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'folio-find__input';
    input.name = name;
    input.value = value;
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder);
    input.autocomplete = 'off';
    input.spellcheck = false;
    return input;
  };

  const search = field('search', initial.search, t('find.find'));
  search.setAttribute('main-field', 'true');
  const replace = field('replace', initial.replace, t('find.replace'));

  const counter = document.createElement('span');
  counter.className = 'folio-find__count';
  counter.setAttribute('aria-live', 'polite');

  const toggles = {
    caseSensitive: button('folio-find__chip', t('find.matchCase'), t('find.matchCase'), 'Aa', () => commit({ caseSensitive: !current.caseSensitive })),
    regexp: button('folio-find__chip', t('find.regexp'), t('find.regexp'), '.*', () => commit({ regexp: !current.regexp })),
    wholeWord: button('folio-find__chip', t('find.wholeWord'), t('find.wholeWord'), '⟦ab⟧', () => commit({ wholeWord: !current.wholeWord })),
  };

  const commit = (patch: Partial<{ caseSensitive: boolean; regexp: boolean; wholeWord: boolean }> = {}) => {
    const next = new SearchQuery({
      search: search.value,
      replace: replace.value,
      caseSensitive: patch.caseSensitive ?? current.caseSensitive,
      regexp: patch.regexp ?? current.regexp,
      wholeWord: patch.wholeWord ?? current.wholeWord,
    });
    if (!next.eq(current)) {
      current = next;
      view.dispatch({ effects: setSearchQuery.of(next) });
    }
    refresh();
  };

  const refresh = () => {
    for (const [key, el] of Object.entries(toggles)) {
      el.setAttribute('aria-pressed', String(current[key as keyof typeof toggles]));
    }
    const { total, current: at } = countMatches(view, current);
    const empty = Boolean(current.search) && total === 0;
    counter.dataset.empty = String(empty);
    counter.textContent = !current.search
      ? ''
      : empty
        ? t('find.noResults')
        : at > 0
          ? t('find.count', { current: at, total: total >= COUNT_LIMIT ? `${total}+` : total })
          : t('find.total', { total: total >= COUNT_LIMIT ? `${total}+` : total });
  };

  const findRow = document.createElement('div');
  findRow.className = 'folio-find__row';
  const chevron = button('folio-find__chip folio-find__chevron', t('find.toggleReplace'), t('find.toggleReplace'), '›', () => {
    replaceOpen = !replaceOpen;
    syncReplace();
    if (replaceOpen) replace.focus();
  });
  const box = document.createElement('div');
  box.className = 'folio-find__box';
  box.append(search, counter);
  findRow.append(
    ...(readOnly ? [] : [chevron]),
    box,
    button('folio-find__chip', t('find.previous'), `${t('find.previous')} (Shift+Enter)`, '↑', () => findPrevious(view)),
    button('folio-find__chip', t('find.next'), `${t('find.next')} (Enter)`, '↓', () => findNext(view)),
    toggles.caseSensitive,
    toggles.regexp,
    toggles.wholeWord,
    button('folio-find__chip', t('find.close'), `${t('find.close')} (Esc)`, '×', () => closeSearchPanel(view)),
  );

  const replaceRow = document.createElement('div');
  replaceRow.className = 'folio-find__row folio-find__row--replace';
  replaceRow.append(
    replace,
    button('folio-find__btn', t('find.replaceOne'), t('find.replaceOne'), t('find.replaceOne'), () => replaceNext(view)),
    button('folio-find__btn', t('find.replaceAll'), t('find.replaceAll'), t('find.replaceAll'), () => replaceAll(view)),
  );

  const syncReplace = () => {
    replaceRow.hidden = readOnly || !replaceOpen;
    chevron.setAttribute('aria-expanded', String(replaceOpen));
  };

  dom.append(findRow, ...(readOnly ? [] : [replaceRow]));
  syncReplace();

  dom.addEventListener('keydown', (event) => {
    if (runScopeHandlers(view, event, 'search-panel')) {
      event.preventDefault();
    } else if (event.key === 'Enter' && event.target === search) {
      event.preventDefault();
      (event.shiftKey ? findPrevious : findNext)(view);
    } else if (event.key === 'Enter' && event.target === replace) {
      event.preventDefault();
      replaceNext(view);
    }
  });
  for (const input of [search, replace]) {
    input.addEventListener('input', () => commit());
    input.addEventListener('change', () => commit());
  }

  refresh();

  return {
    dom,
    top: true,
    mount() {
      search.select();
    },
    update(update: ViewUpdate) {
      for (const tr of update.transactions) {
        for (const effect of tr.effects) {
          if (effect.is(setSearchQuery) && !effect.value.eq(current)) {
            current = effect.value;
            search.value = current.search;
            replace.value = current.replace;
          }
        }
      }
      refresh();
    },
  };
}
