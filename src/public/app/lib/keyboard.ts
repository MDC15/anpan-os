/** Whether typing into `target` is in progress, so a shortcut pressed there belongs to the field. */
export function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target instanceof HTMLInputElement && !["button", "checkbox", "radio", "submit", "reset", "file", "range", "color"].includes(target.type);
}

/** Whether a dialog or a menu is open, which then owns the keyboard rather than the page behind. */
export function overlayOpen(): boolean {
  return document.querySelector('[role="dialog"], dialog[open], [role="menu"]') !== null;
}
