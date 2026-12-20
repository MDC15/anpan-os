/** The theme's colors as theme.css states them, and WCAG contrast between them. */
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const themeCss = await Bun.file(join(root, "src/public/theme.css")).text();
const tailwindCss = await Bun.file(join(root, "node_modules/tailwindcss/theme.css")).text();

export type Theme = "dark" | "light";

function declarations(css: string): Map<string, string> {
  return new Map([...css.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)].map(m => [m[1]!, m[2]!.trim()]));
}

/** The body of the rule that starts with `selector`. */
function block(css: string, selector: string): string {
  const at = css.indexOf(`\n${selector} {`);
  if (at === -1) throw new Error(`no rule for ${selector}`);
  return css.slice(at, css.indexOf("\n}", at));
}

export const palette = declarations(tailwindCss);

export const themes: Record<Theme, Map<string, string>> = {
  dark: declarations(block(themeCss, ':root,\n[data-theme="dark"]')),
  light: declarations(block(themeCss, '[data-theme="light"]')),
};

/** A variable's color in a theme, following `theme(--color-…)` into Tailwind's palette. */
export function color(theme: Theme, name: string): string {
  const value = themes[theme].get(name) ?? palette.get(name);
  if (!value) throw new Error(`${name} is not set in the ${theme} theme`);
  const ref = /^theme\((--[\w-]+)\)$/.exec(value);
  return ref ? palette.get(ref[1]!)! : value;
}

/** Linear-light sRGB channels of a `#rgb`, `#rrggbb` or `oklch(L% C H)` color. */
export function linearRgb(value: string): [number, number, number] {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const full = hex[1]!.length === 3 ? [...hex[1]!].map(c => c + c).join("") : hex[1]!;
    return [0, 2, 4].map(i => {
      const c = parseInt(full.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
  }
  const oklch = /^oklch\(([\d.]+)% ([\d.]+) ([\d.]+)\)$/.exec(value);
  if (!oklch) throw new Error(`unreadable color: ${value}`);
  const L = Number(oklch[1]) / 100;
  const hue = (Number(oklch[3]) * Math.PI) / 180;
  const a = Number(oklch[2]) * Math.cos(hue);
  const b = Number(oklch[2]) * Math.sin(hue);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (c: number) => Math.min(1, Math.max(0, c));
  return [
    clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** WCAG 2 contrast ratio of two colors. */
export function contrast(a: string, b: string): number {
  const luminance = (v: string) => {
    const [r, g, bl] = linearRgb(v);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
