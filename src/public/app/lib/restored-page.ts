import { useEffect, useRef } from "react";

/**
 * Run `onRestore` when the browser brings this page back from its back/forward cache.
 *
 * A button that sends the browser to an identity provider stays in its pending state on
 * purpose, because the page is going away. Pressing Back can restore that page exactly as
 * it was left, still pending and so still disabled, until a reload. A fresh load reports
 * `persisted` false and is left alone.
 */
export function useOnPageRestore(onRestore: () => void): void {
  const latest = useRef(onRestore);
  latest.current = onRestore;
  useEffect(() => {
    const handle = (event: PageTransitionEvent) => { if (event.persisted) latest.current(); };
    window.addEventListener("pageshow", handle);
    return () => window.removeEventListener("pageshow", handle);
  }, []);
}
