/** Space kept between a menu and the edge of the window. */
export const EDGE = 8;
/** Space between a menu and the button that opened it. */
export const GAP = 4;

/** The parts of a DOMRect placement needs, so it can be tested without a DOM. */
export interface AnchorRect { top: number; right: number; bottom: number; }
export interface Size { width: number; height: number; }

/**
 * Where to put a dropdown menu opened from `anchor`, in viewport coordinates.
 *
 * The menu's right edge lines up with the anchor's, then the menu is pushed back inside the
 * window — a menu wider than a tile in the leftmost column would otherwise start left of the
 * window, or under whatever sits there. It opens below the anchor when it fits, above when
 * only that fits, and otherwise as low as it can while its top stays on screen.
 */
export function placeMenu(anchor: AnchorRect, menu: Size, viewport: Size): { left: number; top: number } {
  const left = Math.max(EDGE, Math.min(anchor.right - menu.width, viewport.width - menu.width - EDGE));

  const below = anchor.bottom + GAP;
  const above = anchor.top - GAP - menu.height;
  let top: number;
  if (below + menu.height <= viewport.height - EDGE) top = below;
  else if (above >= EDGE) top = above;
  else top = Math.max(EDGE, viewport.height - menu.height - EDGE);

  return { left, top };
}

/**
 * Where to put a context menu opened at `point` (the pointer), in viewport coordinates: its
 * top-left corner at the point, as a native one opens, flipped to the left of the point or
 * above it where it would run off the right or the bottom. A menu taller than the window
 * starts at the top and gets `maxHeight`, to scroll.
 */
export function placeAtPoint(point: { x: number; y: number }, menu: Size, viewport: Size): { left: number; top: number; maxHeight: number } {
  let left = point.x;
  if (left + menu.width > viewport.width - EDGE) left = point.x - menu.width;
  left = Math.max(EDGE, Math.min(left, viewport.width - menu.width - EDGE));

  const maxHeight = viewport.height - 2 * EDGE;
  let top = point.y;
  if (top + menu.height > viewport.height - EDGE) top = point.y - menu.height;
  top = Math.max(EDGE, Math.min(top, viewport.height - Math.min(menu.height, maxHeight) - EDGE));
  return { left, top, maxHeight: viewport.height - top - EDGE };
}

/** The parts of a DOMRect a submenu is placed against. */
export interface ItemRect { left: number; right: number; top: number; }

/**
 * Where to put a submenu opened from the menu item `item`: beside it on the right, its first
 * item level with the item, or on the left where the right has no room (near the window's
 * right edge). With room on neither side (a phone), it overlaps the parent menu, kept on
 * screen. Pushed up as far as it must be to fit above the bottom.
 */
export function placeSubmenu(item: ItemRect, menu: Size, viewport: Size): { left: number; top: number; side: "right" | "left" } {
  let left: number;
  let side: "right" | "left" = "right";
  if (item.right + menu.width <= viewport.width - EDGE) {
    left = item.right;
  } else if (item.left - menu.width >= EDGE) {
    left = item.left - menu.width;
    side = "left";
  } else {
    left = Math.max(EDGE, viewport.width - menu.width - EDGE);
    side = left < item.left ? "left" : "right";
  }
  // The submenu's own top padding (py-1, 4 px) lines its first item up with the trigger.
  const top = Math.max(EDGE, Math.min(item.top - 4, viewport.height - menu.height - EDGE));
  return { left, top, side };
}
