/**
 * Round 18 — maps Folio's UI language (i18next.language: 'uk' | 'en' | 'ko' | 'ja' | 'es' | 'pt' | 'fr' | 'de',
 * see shared/contracts.ts's UiLanguage) to the `langCode` prop Excalidraw
 * expects for its own interface (toolbar, menus, dialogs, tooltips).
 *
 * Excalidraw's bundled locales use BCP-47-ish codes that don't always match
 * Folio's two-letter ones — 'uk' -> 'uk-UA' is a real,
 * shipped locale file in this version of @excalidraw/excalidraw (see the
 * uk-UA-*.js chunks under this package's dist build,
 * alongside dev and prod locales directories); 'en' matches as-is (it's
 * Excalidraw's own defaultLang.code).
 */
export function mapToExcalidrawLangCode(i18nextLanguage: string | null | undefined): string {
  const base = (i18nextLanguage ?? '').slice(0, 2).toLowerCase();
  switch (base) {
    case 'de':
      return 'de-DE';
    case 'es':
      return 'es-ES';
    case 'fr':
      return 'fr-FR';
    case 'pt':
      return 'pt-BR';
    case 'ja':
      return 'ja-JP';
    case 'ko':
      return 'ko-KR';
    case 'uk':
      return 'uk-UA';
    case 'en':
      return 'en';
    default:
      // i18next.language should always be a supported UI language (Folio's
      // central i18n constrains it via supportedLngs — see
      // web/src/i18n/index.ts), but fall back to Excalidraw's own default
      // rather than passing through something it won't recognize.
      return 'en';
  }
}
