import { useLayoutEffect, useRef, useState } from "react";

/**
 * Whether the picture at `url` has loaded, for a layer that fades in only once it has: a slow
 * or missing picture then leaves the ordinary page colour rather than a bare veil.
 *
 * Spread `bind` on the `<img>`. A picture already in the browser's cache may have loaded before
 * React attached `onLoad`, so the element is checked too.
 */
export function useImageLoaded(url: string) {
  const ref = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  useLayoutEffect(() => {
    setLoaded(Boolean(ref.current?.complete && ref.current.naturalWidth > 0));
  }, [url]);
  return {
    loaded,
    bind: {
      ref,
      onLoad: () => setLoaded(true),
      onError: () => setLoaded(false),
    },
  };
}
