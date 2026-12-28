import { scrubText } from '@shared/sentryScrub';

/** `/art/<body>.<mac>/...` (server/artifact/token.ts). Narrower than the scrubber: a page may link to somebody's `/art/`. */
const ARTIFACT_TOKEN_RE = /\/art\/[\w-]+\.[\w-]+\//;

/**
 * On a shared page the token of the link is in the addresses of images, files, child pages, "Sign in" and the
 * backgrounds of a canvas, and an artifact has a token of its own. The browser's own copy would put them on the
 * clipboard as they are. The editor writes its own clipboard (editor/copy-html.ts).
 */
export function copyWithoutToken(event: ClipboardEvent, token: string): void {
  const selection = document.getSelection();
  if (event.defaultPrevented || !event.clipboardData || !selection?.rangeCount) return;
  const holdsToken = (text: string) => text.includes(token) || ARTIFACT_TOKEN_RE.test(text);
  // A document of its own, so that no image is requested again.
  const { body } = document.implementation.createHTMLDocument('');
  body.append(selection.getRangeAt(0).cloneContents());
  if (!holdsToken(body.innerHTML)) return;
  for (const element of body.querySelectorAll('*')) {
    for (const attribute of element.attributes) {
      if (holdsToken(attribute.value)) attribute.value = scrubText(attribute.value).replaceAll(token, '[token]');
      if (/^(href|src)$/.test(attribute.name) && /^\/(?!\/)/.test(attribute.value)) attribute.value = window.location.origin + attribute.value;
    }
  }
  event.clipboardData.setData('text/plain', selection.toString());
  event.clipboardData.setData('text/html', body.innerHTML);
  event.preventDefault();
}
