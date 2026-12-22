// Collapsible dashboard sidebar state (#846).
//
// The collapsed flag lives in localStorage under SIDEBAR_COLLAPSED_KEY and
// is mirrored onto <html data-sidebar="collapsed"> so the layout is
// correct on the very first paint. A tiny inline script (see
// SIDEBAR_INIT_SCRIPT, emitted by the root layout) sets the attribute
// before React hydrates, and all collapsed styling is driven by that
// attribute in CSS. That is what prevents a layout shift on SSR hydration:
// the server cannot read localStorage, but the browser can, before paint.
//
// Everything here is framework-free so it can be unit tested in Node.

export const SIDEBAR_COLLAPSED_KEY = 'stellar_card_sidebar_collapsed';
export const SIDEBAR_ATTRIBUTE = 'data-sidebar';
export const SIDEBAR_COLLAPSED_VALUE = 'collapsed';
export const SIDEBAR_CHANGE_EVENT = 'stellar-card:sidebar-change';

export const SIDEBAR_WIDTH_EXPANDED = 240;
export const SIDEBAR_WIDTH_COLLAPSED = 64;

/** The subset of the Storage API used here, so tests can pass a fake. */
export interface SidebarStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Only the exact string `"true"` means collapsed; anything else is expanded. */
export function parseCollapsed(raw: string | null | undefined): boolean {
  return raw === 'true';
}

function defaultStorage(): SidebarStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    // Accessing localStorage can throw (blocked storage, sandboxed iframe).
    return null;
  }
}

export function readSidebarCollapsed(storage: SidebarStorage | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    return parseCollapsed(storage.getItem(SIDEBAR_COLLAPSED_KEY));
  } catch {
    return false;
  }
}

/** @returns whether the value was persisted. A failure never throws. */
export function writeSidebarCollapsed(
  collapsed: boolean,
  storage: SidebarStorage | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? 'true' : 'false');
    return true;
  } catch {
    // Quota exceeded or storage disabled: the in-memory state still works
    // for this session, it just will not be remembered.
    return false;
  }
}

/** Minimal element shape so the attribute helpers can be tested without a DOM. */
export interface AttributeTarget {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getAttribute(name: string): string | null;
}

export function applyCollapsedAttribute(target: AttributeTarget, collapsed: boolean): void {
  if (collapsed) target.setAttribute(SIDEBAR_ATTRIBUTE, SIDEBAR_COLLAPSED_VALUE);
  else target.removeAttribute(SIDEBAR_ATTRIBUTE);
}

export function isCollapsedAttribute(target: AttributeTarget | null | undefined): boolean {
  return target?.getAttribute(SIDEBAR_ATTRIBUTE) === SIDEBAR_COLLAPSED_VALUE;
}

/**
 * Inline script that runs before first paint. It must never throw, or a
 * blocked localStorage would break the whole page, hence the try/catch.
 */
export const SIDEBAR_INIT_SCRIPT = `try{if(localStorage.getItem(${JSON.stringify(
  SIDEBAR_COLLAPSED_KEY,
)})==="true"){document.documentElement.setAttribute(${JSON.stringify(
  SIDEBAR_ATTRIBUTE,
)},${JSON.stringify(SIDEBAR_COLLAPSED_VALUE)})}}catch(e){}`;

export interface ShortcutEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  /** A DOM event target, or the small shape tests use. */
  target?: EventTarget | { tagName?: string; isContentEditable?: boolean } | null;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

/** True when the user is typing somewhere, where Ctrl/Cmd+B means "bold". */
export function isEditableTarget(target: ShortcutEventLike['target']): boolean {
  if (!target) return false;
  const element = target as { tagName?: string; isContentEditable?: boolean };
  if (element.isContentEditable) return true;
  return !!element.tagName && EDITABLE_TAGS.has(element.tagName.toUpperCase());
}

/**
 * Ctrl+B (Cmd+B on macOS) toggles the sidebar, as in most editors. It is
 * ignored while typing, during IME composition, with extra modifiers, and
 * when something else already handled the key.
 */
export function isSidebarToggleShortcut(event: ShortcutEventLike): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  if (event.key.toLowerCase() !== 'b') return false;
  if (!(event.ctrlKey || event.metaKey)) return false;
  if (event.altKey || event.shiftKey) return false;
  return !isEditableTarget(event.target);
}

/** Label for the toggle button's tooltip, matching the platform's modifier key. */
export function sidebarShortcutHint(isMac: boolean): string {
  return isMac ? '⌘B' : 'Ctrl+B';
}
