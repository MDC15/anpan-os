/**
 * Put `text` on the clipboard. Resolves to whether it got there.
 *
 * The Async Clipboard API exists only in a secure context, and anpan-os is often opened over
 * plain HTTP on a LAN address, where `navigator.clipboard` is undefined. There, and when the
 * write is refused, this falls back to the deprecated `document.execCommand("copy")` on a
 * hidden text field, which still works in that case. Call it from the click that asks for the
 * copy: the fallback needs that user gesture, so it runs before anything is awaited when the
 * API is missing.
 */
export async function copyText(text: string): Promise<boolean> {
  if (!window.isSecureContext || !navigator.clipboard?.writeText) return legacyCopy(text);
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return legacyCopy(text);
  }
}

/** Copy through a hidden, selected text field; gives focus back to where it was. */
function legacyCopy(text: string): boolean {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = Object.assign(document.createElement("textarea"), { value: text });
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0;pointer-events:none";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}
