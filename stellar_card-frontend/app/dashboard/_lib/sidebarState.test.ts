import { describe, it, expect } from 'vitest';
import {
  SIDEBAR_ATTRIBUTE,
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_COLLAPSED_VALUE,
  SIDEBAR_INIT_SCRIPT,
  SIDEBAR_WIDTH_COLLAPSED,
  SIDEBAR_WIDTH_EXPANDED,
  applyCollapsedAttribute,
  isCollapsedAttribute,
  isEditableTarget,
  isSidebarToggleShortcut,
  parseCollapsed,
  readSidebarCollapsed,
  sidebarShortcutHint,
  writeSidebarCollapsed,
  type AttributeTarget,
  type ShortcutEventLike,
  type SidebarStorage,
} from './sidebarState';

function fakeStorage(
  initial: Record<string, string> = {},
): SidebarStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

function fakeElement(): AttributeTarget & { attrs: Record<string, string> } {
  const attrs: Record<string, string> = {};
  return {
    attrs,
    setAttribute: (name, value) => {
      attrs[name] = value;
    },
    removeAttribute: (name) => {
      delete attrs[name];
    },
    getAttribute: (name) => attrs[name] ?? null,
  };
}

const key = (overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike => ({
  key: 'b',
  ctrlKey: true,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  target: { tagName: 'BODY' },
  ...overrides,
});

describe('constants', () => {
  it('uses the documented storage key and widths', () => {
    expect(SIDEBAR_COLLAPSED_KEY).toBe('stellar_card_sidebar_collapsed');
    expect(SIDEBAR_WIDTH_EXPANDED).toBe(240);
    expect(SIDEBAR_WIDTH_COLLAPSED).toBe(64);
  });
});

describe('parseCollapsed', () => {
  it('is collapsed only for the exact string "true"', () => {
    expect(parseCollapsed('true')).toBe(true);
    for (const raw of ['false', '', 'TRUE', '1', 'yes', ' true', null, undefined]) {
      expect(parseCollapsed(raw)).toBe(false);
    }
  });
});

describe('readSidebarCollapsed / writeSidebarCollapsed', () => {
  it('defaults to expanded when nothing is stored', () => {
    expect(readSidebarCollapsed(fakeStorage())).toBe(false);
  });

  it('round-trips both states under the documented key', () => {
    const storage = fakeStorage();
    expect(writeSidebarCollapsed(true, storage)).toBe(true);
    expect(storage.data[SIDEBAR_COLLAPSED_KEY]).toBe('true');
    expect(readSidebarCollapsed(storage)).toBe(true);
    expect(writeSidebarCollapsed(false, storage)).toBe(true);
    expect(storage.data[SIDEBAR_COLLAPSED_KEY]).toBe('false');
    expect(readSidebarCollapsed(storage)).toBe(false);
  });

  it('treats a corrupt stored value as expanded', () => {
    expect(
      readSidebarCollapsed(fakeStorage({ [SIDEBAR_COLLAPSED_KEY]: '{"collapsed":true}' })),
    ).toBe(false);
  });

  it('does not throw when storage is unavailable', () => {
    expect(readSidebarCollapsed(null)).toBe(false);
    expect(writeSidebarCollapsed(true, null)).toBe(false);
  });

  it('does not throw when storage access throws, and reports the failed write', () => {
    const broken: SidebarStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readSidebarCollapsed(broken)).toBe(false);
    expect(writeSidebarCollapsed(true, broken)).toBe(false);
  });
});

describe('html attribute helpers', () => {
  it('adds and removes data-sidebar="collapsed"', () => {
    const el = fakeElement();
    applyCollapsedAttribute(el, true);
    expect(el.attrs).toEqual({ [SIDEBAR_ATTRIBUTE]: SIDEBAR_COLLAPSED_VALUE });
    expect(isCollapsedAttribute(el)).toBe(true);
    applyCollapsedAttribute(el, false);
    expect(el.attrs).toEqual({});
    expect(isCollapsedAttribute(el)).toBe(false);
  });

  it('is idempotent', () => {
    const el = fakeElement();
    applyCollapsedAttribute(el, true);
    applyCollapsedAttribute(el, true);
    expect(isCollapsedAttribute(el)).toBe(true);
    applyCollapsedAttribute(el, false);
    applyCollapsedAttribute(el, false);
    expect(isCollapsedAttribute(el)).toBe(false);
  });

  it('is false for a missing element or another value', () => {
    expect(isCollapsedAttribute(null)).toBe(false);
    expect(isCollapsedAttribute(undefined)).toBe(false);
    const el = fakeElement();
    el.setAttribute(SIDEBAR_ATTRIBUTE, 'wide');
    expect(isCollapsedAttribute(el)).toBe(false);
  });
});

describe('SIDEBAR_INIT_SCRIPT (runs before first paint)', () => {
  /** Runs the script against fake globals, the way the browser would. */
  function run(storage: unknown): AttributeTarget & { attrs: Record<string, string> } {
    const el = fakeElement();
    const fn = new Function('localStorage', 'document', SIDEBAR_INIT_SCRIPT);
    fn(storage, { documentElement: el });
    return el;
  }

  it('sets the attribute when the stored preference is collapsed', () => {
    expect(isCollapsedAttribute(run(fakeStorage({ [SIDEBAR_COLLAPSED_KEY]: 'true' })))).toBe(true);
  });

  it.each([['false'], ['garbage'], ['']])('leaves it expanded for stored %j', (value) => {
    expect(isCollapsedAttribute(run(fakeStorage({ [SIDEBAR_COLLAPSED_KEY]: value })))).toBe(false);
  });

  it('leaves it expanded when nothing is stored', () => {
    expect(isCollapsedAttribute(run(fakeStorage()))).toBe(false);
  });

  it('never throws when localStorage throws or is missing', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
    };
    expect(() => run(broken)).not.toThrow();
    expect(() => run(undefined)).not.toThrow();
  });

  it('is a single self-contained statement with no external references', () => {
    expect(SIDEBAR_INIT_SCRIPT).toContain(SIDEBAR_COLLAPSED_KEY);
    expect(SIDEBAR_INIT_SCRIPT).not.toContain('</script');
  });
});

describe('isEditableTarget', () => {
  it('is true for inputs, textareas, selects and contenteditable', () => {
    expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'textarea' })).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  });

  it('is false for other elements and missing targets', () => {
    expect(isEditableTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isEditableTarget({ tagName: 'BODY' })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget(undefined)).toBe(false);
    expect(isEditableTarget({})).toBe(false);
  });
});

describe('isSidebarToggleShortcut', () => {
  it('accepts Ctrl+B and Cmd+B', () => {
    expect(isSidebarToggleShortcut(key())).toBe(true);
    expect(isSidebarToggleShortcut(key({ ctrlKey: false, metaKey: true }))).toBe(true);
  });

  it('accepts an upper-case B (caps lock)', () => {
    expect(isSidebarToggleShortcut(key({ key: 'B' }))).toBe(true);
  });

  it('rejects B without Ctrl or Cmd', () => {
    expect(isSidebarToggleShortcut(key({ ctrlKey: false }))).toBe(false);
  });

  it('rejects other keys', () => {
    expect(isSidebarToggleShortcut(key({ key: 'k' }))).toBe(false);
    expect(isSidebarToggleShortcut(key({ key: 'Control' }))).toBe(false);
  });

  it('rejects extra modifiers so it does not hijack other shortcuts', () => {
    expect(isSidebarToggleShortcut(key({ altKey: true }))).toBe(false);
    expect(isSidebarToggleShortcut(key({ shiftKey: true }))).toBe(false);
  });

  it('is ignored while typing (Ctrl+B means bold there)', () => {
    expect(isSidebarToggleShortcut(key({ target: { tagName: 'INPUT' } }))).toBe(false);
    expect(isSidebarToggleShortcut(key({ target: { tagName: 'TEXTAREA' } }))).toBe(false);
    expect(
      isSidebarToggleShortcut(key({ target: { tagName: 'DIV', isContentEditable: true } })),
    ).toBe(false);
  });

  it('is ignored when already handled or during IME composition', () => {
    expect(isSidebarToggleShortcut(key({ defaultPrevented: true }))).toBe(false);
    expect(isSidebarToggleShortcut(key({ isComposing: true }))).toBe(false);
  });

  it('works with no target', () => {
    expect(isSidebarToggleShortcut(key({ target: null }))).toBe(true);
  });
});

describe('sidebarShortcutHint', () => {
  it('uses the platform modifier', () => {
    expect(sidebarShortcutHint(true)).toBe('⌘B');
    expect(sidebarShortcutHint(false)).toBe('Ctrl+B');
  });
});
