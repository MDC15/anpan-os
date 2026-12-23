import { useLayoutEffect, useRef, useState } from "react";
import type { Size } from "../../lib/preview-fit";

/**
 * The space a preview has to be drawn in: attach `stageRef` to the element that fills the
 * column (or dialog) and `space` follows its size, for `fitPreview` to shrink a real screen
 * into. Zero until measured.
 */
export function usePreviewSpace() {
  const stageRef = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState<Size>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSpace({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);
  return { stageRef, space };
}
