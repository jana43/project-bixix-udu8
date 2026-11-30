// src/components/Watermark.tsx
// The "Powered by Glimz" label free plans carry on the storefront.
//
// Three placements, one component:
//  * `below` — a right-aligned line after the widget, appended to the
//    `.sje-widget` wrapper by `mount.tsx`. In a flex-column wrapper (carousel,
//    stacked) it is a `flex: 0 0 auto` item, so the fixed-height row shrinks to
//    make room instead of the label overflowing into the next section.
//  * `corner` — a pill pinned to the bottom-right of a box that already has
//    geometry of its own. The banner, whose wrapper is an aspect-ratio box with
//    everything inside it absolutely positioned: a line in the flow would sit
//    at its top.
//  * `player` — a pill at the top-left of the Lightbox stage, opposite the
//    mute and close buttons. The one placement the floating bubble gets, since
//    it draws nothing in place.
//
// Rendered only when `watermarkOn()` — callers check, this component draws.
// The click is stopped so a tap on the label inside the player never also
// pauses the video.
import { fs, sp } from "../lib/tokens";
import { WATERMARK_TEXT, WATERMARK_URL } from "../lib/watermark";

export type WatermarkPlacement = "below" | "corner" | "player";

const PILL = {
  padding: `${sp(0.5)} ${sp(1)}`,
  borderRadius: sp(2),
  background: "rgba(0,0,0,0.55)",
  color: "#fff",
} as const;

export function Watermark({ placement }: { placement: WatermarkPlacement }) {
  const box =
    placement === "below"
      ? {
          display: "flex",
          justifyContent: "flex-end",
          flex: "0 0 auto",
          marginBlockStart: sp(1),
        }
      : {
          position: "absolute" as const,
          zIndex: 2,
          ...(placement === "player"
            ? { top: sp(1.5), insetInlineStart: sp(1.5) }
            : { bottom: sp(1.5), insetInlineEnd: sp(1.5) }),
        };

  return (
    <div class={`sje-watermark sje-watermark--${placement}`} style={box}>
      <a
        class="sje-watermark__link"
        href={WATERMARK_URL}
        target="_blank"
        rel="noopener"
        onClick={(event) => event.stopPropagation()}
        style={{
          display: "inline-block",
          fontFamily: "inherit",
          fontSize: fs(0.75),
          lineHeight: 1.4,
          fontWeight: 500,
          letterSpacing: "0.02em",
          textDecoration: "none",
          opacity: placement === "below" ? 0.7 : 1,
          color: "inherit",
          ...(placement === "below" ? {} : PILL),
        }}
      >
        {WATERMARK_TEXT}
      </a>
    </div>
  );
}
