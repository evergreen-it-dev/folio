/**
 * The ONE colour palette of Folio's inline colours: callouts (`[!note|teal]`), status badges
 * (`:status[x]{color=teal}`) and text highlights (`==x=={.teal}`). Plain TS, importable from web and server.
 *
 * One token list, one order (the pickers draw it left to right), one set of names; each use has its own
 * values (badge fill and text, highlight background, callout stripe and tint) in a light and a dark variant.
 * The stylesheets (web/src/markdown/markdown.css, status.css, web/src/editor/editor.css) carry the same
 * values; palette.test.ts reads them and fails when one drifts.
 *
 * Tokens that exist in documents from before the unification keep rendering: `gray` is `grey`, `cyan` is `teal`.
 * Writing keeps whatever token was picked (the pickers offer the canonical ones).
 */

export const PALETTE_TOKENS = ['grey', 'brown', 'orange', 'yellow', 'green', 'teal', 'blue', 'indigo', 'purple', 'pink', 'red'] as const;
export type PaletteToken = (typeof PALETTE_TOKENS)[number];

/** Older spellings that still render: the American `gray` (highlights, table backgrounds) and `cyan`. */
export const PALETTE_ALIASES: Readonly<Record<string, PaletteToken>> = { gray: 'grey', cyan: 'teal' };

/** A token as it may be written in a document: canonical, or an older spelling. */
export type PaletteSpelling = PaletteToken | 'gray' | 'cyan';

/** `Teal` / `cyan` / `gray` -> the canonical token; anything else null. */
export function resolvePaletteToken(raw: string | null | undefined): PaletteToken | null {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value) return null;
  if ((PALETTE_TOKENS as readonly string[]).includes(value)) return value as PaletteToken;
  // A page may name `constructor` or `__proto__`: an inherited property is not a colour.
  return Object.hasOwn(PALETTE_ALIASES, value) ? PALETTE_ALIASES[value] : null;
}

export const PALETTE_NAMES: Readonly<Record<PaletteToken, { en: string; uk: string; ko: string; ja: string; es: string; pt: string; fr: string; de: string }>> = {
  grey: { en: 'Grey', uk: 'Сірий', ko: '회색', ja: 'グレー', es: 'Gris', pt: 'Cinza', fr: 'Gris', de: 'Grau' },
  brown: { en: 'Brown', uk: 'Коричневий', ko: '갈색', ja: 'ブラウン', es: 'Marrón', pt: 'Marrom', fr: 'Marron', de: 'Braun' },
  orange: { en: 'Orange', uk: 'Помаранчевий', ko: '주황색', ja: 'オレンジ', es: 'Naranja', pt: 'Laranja', fr: 'Orange', de: 'Orange' },
  yellow: { en: 'Yellow', uk: 'Жовтий', ko: '노란색', ja: 'イエロー', es: 'Amarillo', pt: 'Amarelo', fr: 'Jaune', de: 'Gelb' },
  green: { en: 'Green', uk: 'Зелений', ko: '초록색', ja: 'グリーン', es: 'Verde', pt: 'Verde', fr: 'Vert', de: 'Grün' },
  teal: { en: 'Teal', uk: 'Бірюзовий', ko: '청록색', ja: 'ティール', es: 'Verde azulado', pt: 'Azul-petróleo', fr: 'Sarcelle', de: 'Petrol' },
  blue: { en: 'Blue', uk: 'Синій', ko: '파란색', ja: 'ブルー', es: 'Azul', pt: 'Azul', fr: 'Bleu', de: 'Blau' },
  indigo: { en: 'Indigo', uk: 'Індиго', ko: '남색', ja: 'インディゴ', es: 'Índigo', pt: 'Índigo', fr: 'Indigo', de: 'Indigo' },
  purple: { en: 'Purple', uk: 'Фіолетовий', ko: '보라색', ja: 'パープル', es: 'Morado', pt: 'Roxo', fr: 'Violet', de: 'Lila' },
  pink: { en: 'Pink', uk: 'Рожевий', ko: '분홍색', ja: 'ピンク', es: 'Rosa', pt: 'Rosa', fr: 'Rose', de: 'Pink' },
  red: { en: 'Red', uk: 'Червоний', ko: '빨간색', ja: 'レッド', es: 'Rojo', pt: 'Vermelho', fr: 'Rouge', de: 'Rot' },
};

/** The name of a token in a shipped interface language, with English as the fallback. */
export function paletteName(token: PaletteToken, language: string | undefined): string {
  const tag = (language ?? '').toLowerCase();
  const locale = tag.startsWith('uk') ? 'uk' : /^ko(?:$|[-_])/.test(tag) ? 'ko' : /^ja(?:$|[-_])/.test(tag) ? 'ja' : /^es(?:$|[-_])/.test(tag) ? 'es' : /^pt(?:$|[-_])/.test(tag) ? 'pt' : /^fr(?:$|[-_])/.test(tag) ? 'fr' : /^de(?:$|[-_])/.test(tag) ? 'de' : 'en';
  return PALETTE_NAMES[token][locale];
}

export interface PaletteValues {
  /** Status badge fill and text. */
  badge: { bg: string; fg: string };
  /** Highlight (and table cell) background. */
  highlight: string;
  /** Callout stripe and label colour; the tint behind the callout is this colour at `tintAlpha`. */
  callout: { accent: string; tintAlpha: number };
}

export const PALETTE: Readonly<Record<PaletteToken, { light: PaletteValues; dark: PaletteValues }>> = {
  grey: {
    light: { badge: { bg: '#dfe1e6', fg: '#42526e' }, highlight: '#e9ecef', callout: { accent: '#57606a', tintAlpha: 0.08 } },
    dark: { badge: { bg: '#3a3835', fg: '#d6d3d1' }, highlight: '#2c2a28', callout: { accent: '#9da7b3', tintAlpha: 0.12 } },
  },
  brown: {
    light: { badge: { bg: '#f0e2d6', fg: '#6b4226' }, highlight: '#f1e4d9', callout: { accent: '#8a5a3c', tintAlpha: 0.08 } },
    dark: { badge: { bg: '#3b2d22', fg: '#d9b99b' }, highlight: '#3d2f26', callout: { accent: '#c49a7a', tintAlpha: 0.12 } },
  },
  orange: {
    light: { badge: { bg: '#ffe8cc', fg: '#a14a00' }, highlight: '#ffe8cc', callout: { accent: '#bc4c00', tintAlpha: 0.08 } },
    dark: { badge: { bg: '#4a3320', fg: '#ffb870' }, highlight: '#4a3320', callout: { accent: '#f0883e', tintAlpha: 0.12 } },
  },
  yellow: {
    light: { badge: { bg: '#fff0b3', fg: '#5e4500' }, highlight: '#fff3bf', callout: { accent: '#9a6700', tintAlpha: 0.1 } },
    dark: { badge: { bg: '#4a3f1a', fg: '#f2d466' }, highlight: '#4a3f1a', callout: { accent: '#e3b341', tintAlpha: 0.14 } },
  },
  green: {
    light: { badge: { bg: '#e3fcef', fg: '#006644' }, highlight: '#d3f9d8', callout: { accent: '#1a7f37', tintAlpha: 0.08 } },
    dark: { badge: { bg: '#1e3d24', fg: '#86e29a' }, highlight: '#1e3d24', callout: { accent: '#4bd166', tintAlpha: 0.12 } },
  },
  teal: {
    light: { badge: { bg: '#d3f5f7', fg: '#0b6b73' }, highlight: '#c5f6fa', callout: { accent: '#0a7c86', tintAlpha: 0.08 } },
    dark: { badge: { bg: '#10373d', fg: '#7fdde3' }, highlight: '#10373d', callout: { accent: '#4cc9cf', tintAlpha: 0.12 } },
  },
  blue: {
    light: { badge: { bg: '#deebff', fg: '#0747a6' }, highlight: '#d0ebff', callout: { accent: '#0969da', tintAlpha: 0.08 } },
    dark: { badge: { bg: '#16324f', fg: '#8ec5ff' }, highlight: '#16324f', callout: { accent: '#6cb6ff', tintAlpha: 0.12 } },
  },
  indigo: {
    light: { badge: { bg: '#e0e4ff', fg: '#2f3a9e' }, highlight: '#dbe0ff', callout: { accent: '#4c4fcf', tintAlpha: 0.08 } },
    dark: { badge: { bg: '#262b57', fg: '#aab3ff' }, highlight: '#262b57', callout: { accent: '#8b93ff', tintAlpha: 0.12 } },
  },
  purple: {
    light: { badge: { bg: '#eae6ff', fg: '#403294' }, highlight: '#e5dbff', callout: { accent: '#8250df', tintAlpha: 0.08 } },
    dark: { badge: { bg: '#2e2551', fg: '#c6b8ff' }, highlight: '#2e2551', callout: { accent: '#b083ff', tintAlpha: 0.14 } },
  },
  pink: {
    light: { badge: { bg: '#ffe0f0', fg: '#a1245f' }, highlight: '#fbd5e8', callout: { accent: '#bf3989', tintAlpha: 0.08 } },
    dark: { badge: { bg: '#4d2240', fg: '#ff9fd0' }, highlight: '#4d2240', callout: { accent: '#f778ba', tintAlpha: 0.12 } },
  },
  red: {
    light: { badge: { bg: '#ffebe6', fg: '#bf2600' }, highlight: '#ffdeeb', callout: { accent: '#cf222e', tintAlpha: 0.08 } },
    dark: { badge: { bg: '#4a2131', fg: '#ff9fa8' }, highlight: '#4a2131', callout: { accent: '#ff7b72', tintAlpha: 0.12 } },
  },
};

/** `r, g, b` of a `#rrggbb` colour, for `rgb(... / a)` tints. */
export function hexToRgb(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}
