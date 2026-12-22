import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';
import type { SpacePropertyTypesResponse } from '@shared/contracts';
import { positionMenu } from '../ui/Menu';

interface Props {
  value: string;
  onChange: (value: string) => void;
  duplicate: boolean;
  suggestions: SpacePropertyTypesResponse['known'];
}

const ROW = 'grid grid-cols-[minmax(0,1fr)_26%_22%] items-center gap-2 px-2';

/** Allow custom keys. Picking a suggestion fills the field without submitting the form. */
export function PropertyKeyField({ value, onChange, duplicate, suggestions }: Props) {
  const { t } = useTranslation('app');
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const query = value.trim().toLowerCase();
  const matches = suggestions.filter(({ key }) => key.toLowerCase().includes(query));
  const shown = open && matches.length > 0;
  const selected = shown ? matches[active] : undefined;

  // Keep the list in the form while the browser top layer lets it
  // extend beyond the scrolling properties panel.
  useLayoutEffect(() => {
    const field = input.current;
    const panel = popup.current;
    if (!shown || !field || !panel) return;
    if (typeof panel.showPopover === 'function' && !panel.matches(':popover-open')) {
      panel.popover = 'manual';
      panel.showPopover();
    }
    const place = (event?: Event) => {
      if (event?.target === list.current) return;
      const rect = field.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        close();
        return;
      }
      const { top, left } = positionMenu(rect, panel.getBoundingClientRect(), 'left');
      panel.style.top = top + 'px';
      panel.style.left = left + 'px';
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [shown, matches.length]);

  useLayoutEffect(() => {
    if (!list.current) return;
    if (active < 0) list.current.scrollTop = 0;
    else list.current.children[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [active, query, shown]);

  function close() {
    setOpen(false);
    setActive(-1);
  }

  function pick(key: string) {
    onChange(key);
    close();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (matches.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      setOpen(true);
      const last = matches.length - 1;
      setActive(event.key === 'ArrowDown' ? Math.min(last, active + 1) : active <= 0 ? last : active - 1);
    } else if (shown && event.key === 'Escape') {
      close();
    } else if (selected && event.key === 'Enter') {
      pick(selected.key);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div className="relative w-48 min-w-0">
      <input
        ref={input}
        autoFocus
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={shown ? id : undefined}
        aria-activedescendant={selected ? id + '-' + active : undefined}
        aria-label={t('properties.keyLabel')}
        aria-invalid={duplicate || undefined}
        title={duplicate ? t('properties.duplicateKey') : undefined}
        placeholder={t('properties.keyPlaceholder')}
        value={value}
        maxLength={100}
        onClick={() => shown ? close() : setOpen(true)}
        onBlur={close}
        onChange={(event) => {
          onChange(event.target.value);
          setActive(-1);
          setOpen(true);
        }}
        onKeyDown={handleKeyDown}
        className="w-full rounded-md border border-neutral-300 bg-transparent py-1 pr-7 pl-2 text-sm text-neutral-900 outline-none focus:border-neutral-500 dark:border-neutral-700 dark:text-neutral-100"
      />
      {matches.length > 0 && (
        <ChevronDown size={14} aria-hidden="true" className={`pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-neutral-500 ${shown ? 'rotate-180' : ''}`} />
      )}
      {shown && (
        <div
          ref={popup}
          onMouseDown={(event) => event.preventDefault()}
          className="fixed inset-auto z-50 m-0 w-96 max-w-[calc(100vw-16px)] overflow-hidden rounded-lg border border-neutral-200 bg-white p-1 text-sm text-neutral-900 shadow-lg dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
        >
          <div className={`${ROW} py-1 text-xs font-medium text-neutral-500 dark:text-neutral-400`} aria-hidden="true">
            <span className="truncate">{t('properties.inSpace')} ({matches.length})</span>
            <span>{t('properties.typeColumn')}</span>
            <span className="text-right">{t('properties.pagesColumn')}</span>
          </div>
          <div ref={list} id={id} role="listbox" aria-label={t('properties.inSpace')} className="max-h-[min(12rem,40dvh)] overflow-y-auto overscroll-contain">
            {matches.map(({ key, inferred, pages }, i) => {
              const type = t(`properties.types.${inferred}`);
              return (
                <div
                  key={key}
                  id={id + '-' + i}
                  role="option"
                  aria-selected={i === active}
                  aria-label={key + ', ' + t('properties.knownKey', { type, pages })}
                  onClick={() => pick(key)}
                  className={`${ROW} cursor-pointer rounded py-1.5 hover:bg-neutral-100 aria-selected:bg-neutral-100 dark:hover:bg-neutral-800 dark:aria-selected:bg-neutral-800`}
                >
                  <span className="truncate" title={key}>{key}</span>
                  <span className="truncate text-xs text-neutral-500 dark:text-neutral-400" title={type}>{type}</span>
                  <span className="text-right text-xs text-neutral-500 tabular-nums dark:text-neutral-400">{pages}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
