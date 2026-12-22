import { fitWithin, needsRedraw } from "./branding";

/** Decode an image file into an element that can be drawn on a canvas. */
export function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload  = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That file could not be read as an image")); };
    img.src = url;
  });
}

/** A canvas as an encoded image; null where the browser cannot encode `type`. */
export function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise(resolve => canvas.toBlob(resolve, type, quality));
}

/** How {@link shrinkImage} redraws a picture. */
export interface ShrinkOptions {
  /** Longer side, in pixels, at most. */
  maxEdge: number;
  /** An image no larger than this in pixels and bytes is sent as it is. */
  keepBelowBytes: number;
  /** The server's size limit: a result over it is an error rather than an upload that fails. */
  maxBytes: number;
  /** Encodings to try in order, e.g. WebP and then JPEG (older Safari cannot encode WebP). */
  encodings: ReadonlyArray<{ type: string; quality?: number }>;
}

/**
 * Shrink a picked image in the browser so a 12 MB photo is not what every sign-in downloads.
 *
 * Redrawn on a canvas at most `maxEdge` on its longer side, and encoded with the first of
 * `encodings` the browser can produce. An image already small enough is returned untouched.
 *
 * @throws Error with a message fit to show, when the image cannot be read or is still too big.
 */
export async function shrinkImage(file: File, options: ShrinkOptions): Promise<Blob> {
  const img = await loadImage(file);
  const size = fitWithin(img.naturalWidth, img.naturalHeight, options.maxEdge);
  if (!size) throw new Error("That image is empty");
  if (!needsRedraw(img.naturalWidth, img.naturalHeight, file.size, options.maxEdge, options.keepBelowBytes)) return file;

  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser cannot resize images");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, size.width, size.height);

  for (const { type, quality } of options.encodings) {
    const blob = await canvasToBlob(canvas, type, quality);
    // A browser that cannot encode `type` hands back a PNG, or nothing.
    if (!blob || blob.type !== type) continue;
    if (blob.size > options.maxBytes) {
      throw new Error(`That image is still over ${options.maxBytes / (1024 * 1024)} MB after shrinking it: choose a smaller one`);
    }
    return blob;
  }
  throw new Error("This browser could not encode the image");
}
