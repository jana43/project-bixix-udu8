// src/lib/watermark.ts
// Whether this page draws the "Powered by Glimz" watermark, and where it links.
//
// The decision is made in Liquid, not here: `sje-mount.liquid` writes
// `SJE.plan.watermark` as `false` only when the plan's `removeWatermark` is
// true AND the merchant's `branding.hideWatermark` preference is on. A free
// plan therefore cannot turn it off by editing the preference — the plan half
// of the test is a metafield only the app's server writes.
//
// ⚠️ Anything other than an explicit `false` means SHOWN. `SJE.plan` is absent
// on the Vite dev page and on any page whose data script did not run; the
// watermark is the safe direction to be wrong in, unlike analytics, where a
// missing plan keeps the old behaviour.
import { sje } from "./sje";

/** Where the watermark goes. The marketing site, tagged so visits are countable. */
export const WATERMARK_URL =
  "https://glimz.sjecom.com/?utm_source=storefront&utm_medium=watermark";

export const WATERMARK_TEXT = "Powered by Glimz";

export function watermarkOn(): boolean {
  return sje().plan?.watermark !== false;
}
