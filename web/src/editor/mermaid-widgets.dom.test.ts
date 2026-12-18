// @vitest-environment jsdom
/**
 * Live mode's diagram block. Round 21 made a click the way into the editor;
 * 11.09 the owner took that back — a diagram is read far more often than it
 * is edited, and click-to-edit made it impossible to simply grab and look
 * closer. Now the press pans, Ctrl/Cmd+wheel zooms, and the editor is behind
 * a DOUBLE click (or the pencil, which was always there).
 */
import { act } from 'react';
import { EditorState, type StateEffect } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import type { EditorView } from '@codemirror/view';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MermaidBlockProps } from '../diagrams';

const mermaidRenderMock = vi.fn(async (id: string, code: string) => ({
  svg: `<svg id="${id}" data-code="${code.replace(/"/g, '&quot;')}"></svg>`,
  bindFunctions: undefined,
}));
const mermaidBlockSpy = vi.fn((_props: MermaidBlockProps) => null);

vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: mermaidRenderMock,
  },
}));

vi.mock('../diagrams', async () => {
  const actual = await vi.importActual<typeof import('../diagrams')>('../diagrams');
  return {
    ...actual,
    MermaidBlock: (props: MermaidBlockProps) => mermaidBlockSpy(props),
  };
});

const { blockAnchorField, editorServicesFacet } = await import('./editor-services');
const { MermaidWidget } = await import('./mermaid-widgets');

const DOC = ['```mermaid', 'flowchart TD', '  A --> B', '```', '', 'after'].join('\n');

interface Harness {
  widget: InstanceType<typeof MermaidWidget>;
  dom: HTMLElement;
  host: HTMLElement;
  fullscreen: HTMLButtonElement;
  pencil: HTMLElement;
  tools: string[];
  stage: HTMLElement;
  opened: Array<{ code: string }>;
  effects: Array<StateEffect<unknown>>;
  selections: number[];
}

const mountedWidgets: Array<{ widget: InstanceType<typeof MermaidWidget>; dom: HTMLElement }> = [];

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  mermaidBlockSpy.mockClear();
  mermaidRenderMock.mockClear();
});

async function flushReact() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

function mount(doc = DOC): Harness {
  const opened: Array<{ code: string }> = [];
  const effects: Array<StateEffect<unknown>> = [];
  const selections: number[] = [];

  const state = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage }),
      blockAnchorField,
      editorServicesFacet.of({
        openMermaidEditor: (request) => void opened.push({ code: request.code }),
        createChildPage: async () => null,
      }),
    ],
  });

  const view = {
    state,
    // The widget replaces the fence, so CodeMirror reports its start.
    posAtDOM: () => 0,
    focus: () => {},
    dom: document.body,
    dispatch: (spec: { effects?: StateEffect<unknown> | StateEffect<unknown>[]; selection?: { anchor: number } }) => {
      if (spec.effects) effects.push(...(Array.isArray(spec.effects) ? spec.effects : [spec.effects]));
      if (spec.selection) selections.push(spec.selection.anchor);
    },
  } as unknown as EditorView;

  const widget = new MermaidWidget('flowchart TD\n  A --> B');
  let dom!: HTMLElement;
  act(() => {
    dom = widget.toDOM(view);
  });
  document.body.append(dom);
  mountedWidgets.push({ widget, dom });

  const buttons = [...dom.querySelectorAll<HTMLButtonElement>('.cm-md-blocktools button')];
  return {
    widget,
    dom,
    host: dom.querySelector<HTMLElement>('.cm-md-mermaid__host')!,
    // Fullscreen sits right before the pencil, which stays the LAST tool.
    fullscreen: buttons.at(-2)!,
    pencil: buttons.at(-1)!,
    tools: buttons.map((b) => b.getAttribute('aria-label') ?? ''),
    stage: dom.querySelector<HTMLElement>('.cm-md-mermaid__stage')!,
    opened,
    effects,
    selections,
  };
}

const click = (node: EventTarget): boolean =>
  node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
const dblclick = (node: EventTarget): boolean =>
  node.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, button: 0 }));
const pointerdown = (node: EventTarget): boolean =>
  node.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));

afterEach(async () => {
  act(() => {
    for (const { widget, dom } of mountedWidgets.splice(0)) {
      widget.destroy(dom);
    }
  });
  await flushReact();
  document.body.innerHTML = '';
  document.body.style.overflow = '';
});

describe('MermaidWidget in live mode', () => {
  it('opens the visual editor on a DOUBLE click on the diagram', () => {
    const page = mount();

    dblclick(page.host);

    expect(page.opened).toEqual([{ code: 'flowchart TD\n  A --> B' }]);
    // The anchor the modal re-resolves the block through at save time.
    expect(page.effects).toHaveLength(1);
  });

  it('a single click does NOT open it — that press is for panning', () => {
    const page = mount();

    click(page.host);

    expect(page.opened).toEqual([]);
  });

  it('never puts the caret into the fence instead', () => {
    const page = mount();

    // The press is swallowed so CodeMirror does not move the selection into
    // the replaced range, which is what used to reveal the source.
    expect(pointerdown(page.host)).toBe(false);
    dblclick(page.host);

    expect(page.selections).toEqual([]);
  });

  it('keeps the pencil as the second way in', () => {
    const page = mount();

    click(page.pencil);

    expect(page.opened).toEqual([{ code: 'flowchart TD\n  A --> B' }]);
  });

  it('ignores anything but the primary button', () => {
    const page = mount();

    page.host.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, button: 2 }));

    expect(page.opened).toEqual([]);
  });

  it('001-AC8: offers zoom trio, fullscreen, and pencil last (5 distinct tools)', () => {
    const page = mount();

    // Labels are translated (the suite runs in whatever language i18n booted
    // in), so this asserts the SHAPE of the toolbar; fullscreen and pencil are
    // covered by their dedicated tests.
    expect(page.tools).toHaveLength(5);
    expect(new Set(page.tools).size).toBe(5);
  });

  it('zoom buttons scale the stage, and fit puts it back', () => {
    const page = mount();
    const [zoomOut, zoomIn, fit] = [...page.dom.querySelectorAll<HTMLElement>('.cm-md-blocktools button')];

    expect(page.stage.style.transform).toContain('scale(1)');
    click(zoomIn);
    expect(page.stage.style.transform).not.toContain('scale(1)');
    click(zoomOut);
    expect(page.stage.style.transform).toContain('scale(1)');

    click(zoomIn);
    click(fit);
    expect(page.stage.style.transform).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)$/);
  });

  it('zooms on Ctrl+wheel and leaves a plain wheel to the page', () => {
    const page = mount();

    const plain = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -200 });
    page.host.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);
    expect(page.stage.style.transform).toContain('scale(1)');

    const zoomed = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -200, ctrlKey: true });
    page.host.dispatchEvent(zoomed);
    expect(zoomed.defaultPrevented).toBe(true);
    expect(page.stage.style.transform).not.toContain('scale(1)');
  });

  // 001-AC5, 001-AC8
  it('001-AC8: mounts MermaidBlock with interactive={false} to avoid duplicate inline controls', async () => {
    mount();
    await flushReact();

    expect(mermaidBlockSpy).toHaveBeenCalled();
    expect(mermaidBlockSpy.mock.calls.at(-1)![0]).toMatchObject({
      code: 'flowchart TD\n  A --> B',
      interactive: false,
    });
  });

  // 001-AC5, 001-AC8
  it('001-AC5 001-AC8: fullscreen button opens the lightbox dialog without double-opening and closes cleanly', async () => {
    const page = mount();
    await flushReact();

    act(() => {
      click(page.fullscreen);
    });
    await flushReact();
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);

    // Clicking fullscreen again while open must not mount a second dialog.
    act(() => {
      click(page.fullscreen);
    });
    await flushReact();
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);

    // Closing via Escape unmounts the portal cleanly.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    await flushReact();
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(0);
  });

  // 001-AC8
  it('001-AC8: destroy detaches zoom/pan listeners and unmounts an open lightbox', async () => {
    const page = mount();
    await flushReact();

    act(() => {
      click(page.fullscreen);
    });
    await flushReact();
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);

    act(() => {
      page.widget.destroy(page.dom);
    });
    await flushReact();

    // Open lightbox was unmounted.
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(0);

    // Zoom/pan listeners were detached: Ctrl+wheel and pointerdown no longer fire.
    const transformBefore = page.stage.style.transform;
    const ctrlWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -200, ctrlKey: true });
    page.host.dispatchEvent(ctrlWheel);
    expect(ctrlWheel.defaultPrevented).toBe(false);
    expect(page.stage.style.transform).toBe(transformBefore);
    expect(pointerdown(page.host)).toBe(true);
  });
});
