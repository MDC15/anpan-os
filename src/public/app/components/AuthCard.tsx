import React, { useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { AnpanLogo } from "./AnpanLogo";
import { ThemeMenu } from "./ThemeMenu";
import { useBrandingStore } from "../stores/brandingStore";

/**
 * The picture behind the screen, and a layer that darkens it.
 *
 * Both stay invisible until the image has loaded, so a slow or missing picture leaves the
 * ordinary page colour rather than a bare dark veil (which in the light theme would flash).
 * The veil is black in both themes: the card is a solid surface and the heading sits on a panel
 * (see AuthCard), so neither depends on what the picture looks like.
 */
function BackgroundLayer({ url }: { url: string }) {
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  // A picture already in the browser's cache may have loaded before React attached onLoad.
  useLayoutEffect(() => {
    setLoaded(Boolean(imgRef.current?.complete && imgRef.current.naturalWidth > 0));
  }, [url]);
  return (
    <div aria-hidden="true" className={`pointer-events-none fixed inset-0 transition-opacity duration-300 ${loaded ? "opacity-100" : "opacity-0"}`}>
      <img
        ref={imgRef}
        src={url}
        alt=""
        draggable={false}
        onLoad={() => setLoaded(true)}
        onError={() => setLoaded(false)}
        className="size-full object-cover"
      />
      <div className="absolute inset-0 bg-black/45" />
    </div>
  );
}

/** The logo the admin uploaded, or the anpan icon when there is none or it cannot be loaded. */
function BrandLogo({ url }: { url: string | null }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!url || failed === url) return <AnpanLogo size={64} className="mx-auto" />;
  return (
    <img
      src={url}
      width={64}
      height={64}
      alt=""
      aria-hidden="true"
      draggable={false}
      onError={() => setFailed(url)}
      className="mx-auto size-16 object-contain select-none"
    />
  );
}

/**
 * The frame of every screen shown before sign-in: sign-in, first-time setup and the passkey
 * offer. It carries the server's branding (a title, a logo, a background picture; see
 * stores/brandingStore) and a theme switcher in the corner, which needs no session.
 *
 * Over a picture the page's own colours are not safe to read against, so the heading (logo,
 * title) moves into the card, a solid surface, at its top: one card, not a second block above
 * it. The theme switcher sits on a small translucent chip of the page colour, which
 * tests/branding-contrast.test.ts holds to WCAG AA against the worst picture, pure black or
 * pure white. With no picture the heading stays above the card on the page, as it always was.
 */
export function AuthCard({ title, subtitle, children }: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  const { title: brandTitle, logoUrl, backgroundUrl, cardOpacity, cardBlur } = useBrandingStore(
    useShallow(s => ({ title: s.title, logoUrl: s.logoUrl, backgroundUrl: s.backgroundUrl, cardOpacity: s.cardOpacity, cardBlur: s.cardBlur })),
  );
  // See-through only over a picture, as the admin chose, and the picture behind it blurred only
  // if asked (a blur makes every opacity look alike). Without one the card is solid as always.
  const seeThrough = backgroundUrl !== null && cardOpacity < 100;
  const cardStyle = seeThrough
    ? { backgroundColor: `color-mix(in srgb, var(--color-gray-900) ${cardOpacity}%, transparent)` }
    : undefined;
  const panel = backgroundUrl ? "bg-gray-950/90 backdrop-blur-sm" : "";
  const heading = (
    <>
      <BrandLogo url={logoUrl} />
      <h1 className="text-2xl font-bold text-white mt-3 break-words">{brandTitle}</h1>
      {subtitle && <p className="text-gray-400 text-sm mt-1">{subtitle}</p>}
    </>
  );

  return (
    <div className="relative flex flex-col min-h-screen bg-gray-950">
      {backgroundUrl && <BackgroundLayer url={backgroundUrl} />}

      <div className="relative z-20 flex justify-end p-3">
        <div className={`rounded-lg ${panel}`}>
          <ThemeMenu />
        </div>
      </div>

      <div className="relative z-10 flex-1 flex items-center justify-center px-4 pb-16">
        <div className="w-full max-w-sm">
          {!backgroundUrl && <div className="text-center mb-8">{heading}</div>}

          <div style={cardStyle} className={`bg-gray-900 border border-gray-800 rounded-xl p-6 shadow-xl ${seeThrough && cardBlur ? "backdrop-blur-md" : ""}`}>
            {backgroundUrl && <div className="text-center pb-5 mb-5 border-b border-gray-800">{heading}</div>}
            <h2 className="text-lg font-semibold text-white mb-5 text-center">{title}</h2>
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
