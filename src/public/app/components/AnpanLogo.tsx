import anpanIcon from "../../anpan-icon.svg";

/**
 * The anpan-os logo: the same SVG the browser tab shows as its icon.
 *
 * Decorative by default, since it always sits next to the name "anpan-os"; pass `label`
 * where it stands alone.
 */
export function AnpanLogo({ size, className, label }: { size: number; className?: string; label?: string }) {
  return (
    <img
      src={anpanIcon}
      width={size}
      height={size}
      alt={label ?? ""}
      aria-hidden={label ? undefined : true}
      draggable={false}
      className={`shrink-0 select-none ${className ?? ""}`}
    />
  );
}
