/**
 * A name for the device a passkey is made on, such as "Chrome on Android", from what the
 * browser says about itself. Only a suggestion: it can be changed before and after.
 */
export function guessDeviceName(ua: string = navigator.userAgent): string {
  const os =
    /iPhone/.test(ua) ? "iPhone"
    : /iPad/.test(ua) ? "iPad"
    : /Android/.test(ua) ? "Android"
    : /Mac OS X|Macintosh/.test(ua) ? "Mac"
    : /Windows/.test(ua) ? "Windows"
    : /CrOS/.test(ua) ? "ChromeOS"
    : /Linux/.test(ua) ? "Linux"
    : "";
  const browser =
    /Edg(iOS|A)?\//.test(ua) ? "Edge"
    : /OPR\//.test(ua) ? "Opera"
    : /(Firefox|FxiOS)\//.test(ua) ? "Firefox"
    // iOS browsers still say Safari; their own token comes first.
    : /(Chrome|CriOS)\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari"
    : "";
  return [browser, os].filter(Boolean).join(" on ") || "This device";
}
