// src/components/Lightbox.tsx
// The full-screen player a card opens into.
//
// This plays the whole video, not the preview: a card loops `previewUrl`, the
// three-second clip the app generates, and opening one here switches to
// `media.url` — the file the merchant actually uploaded.
//
// The shape is the reels viewer everyone already knows: the video on a dimmed
// page, tap to pause, a hairline of progress along the bottom, the neighbours
// an arrow away. It renders through `Portal`, so it is out of the card's
// `overflow:hidden` and out of the theme's stacking contexts before any of
// these styles are asked to do anything.
//
// Inline styles for the same reason as the rest of the widget: this is a
// stranger inside a merchant's theme, and a class name of ours may collide
// with theirs.
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { trackProductTap, WatchSession } from "../lib/analytics";
import { posterOf, type SJEMedia } from "../lib/sje";
import { Portal } from "../lib/portal";
import { useElementWidth } from "../lib/useElementWidth";
import { ChevronLeft, ChevronRight, ChevronUp, Play, Volume2, VolumeX, X } from "../lib/icons";
import { NBSP, NOT_EMPTY } from "../lib/notEmpty";
import { useMedia } from "../lib/useMedia";
import { BASE_SPACING, fs, sp, SPACING_VAR, useTokenPx } from "../lib/tokens";
import { Sticker } from "./Sticker";
import { ProductRail } from "./ProductRail";
import { ProductSheet, type SheetState } from "./ProductSheet";
import { Watermark } from "./Watermark";
import { watermarkOn } from "../lib/watermark";
import type { LiveProducts } from "../lib/products";
import { DEFAULT_SETTINGS, cartButtonOf, type CartButton, type PlayerProducts } from "../lib/settings";

/**
 * The fallback, and only the fallback.
 *
 * `2147483647` is the largest value a 32-bit z-index holds, and it is still
 * not enough: a theme's sticky header that also writes a huge number and sits
 * later in the document wins the tie, which is exactly what it was seen doing
 * — nav crisp and white while the rest of the page dimmed behind the scrim.
 * There is no number that reliably wins an argument someone else can also
 * join.
 *
 * So the overlay does not argue. It is a `<dialog>` opened with `showModal()`,
 * which promotes it to the browser's TOP LAYER: painted above the whole
 * document, z-index and stacking contexts included, with the viewport as its
 * containing block. Nothing in the page can rank above it, because the top
 * layer is not part of the page's stacking order at all.
 *
 * This constant is what holds the overlay up on a browser too old for
 * `showModal` — where the `<dialog>` is an ordinary block and the old rules,
 * with their old caveats, apply again.
 */
const TOP_LAYER = 2147483647;

/** Enough of a dim that the page reads as "behind", without being pitch black. */
const SCRIM = "rgba(0,0,0,0.92)";

/**
 * The breathing room around the stage, as a CSS length off the spacing token.
 *
 * This overlay renders into `<body>` (see `lib/portal.tsx`), outside the
 * widget wrapper entirely — which is exactly why the tokens are declared on
 * `:root` in `sje-widget.css` and not on `.sje-widget`. Nothing here would
 * inherit them otherwise.
 */
const GUTTER = sp(2);

/** Twice the gutter, for the stage's `100vw` sum. */
const GUTTER_X2 = sp(4);

/**
 * The mute and close buttons — `* 6`, so 48px on desktop and 36px on a phone.
 *
 * Up from `* 5`. On a full-bleed phone player these two are the ONLY chrome
 * left: the arrows are hidden on touch and there is no longer a gutter to
 * separate them from the video, so they have to hold their own against
 * whatever frame happens to be behind them. 36px also clears the 24px pointer
 * minimum with room to spare, which `* 5` at 30px did not.
 */
const CONTROL_STEPS = 6;

/** The glyph inside one, at half its diameter. */
const CONTROL_ICON = sp(3);

/**
 * How far the controls sit from the edge.
 *
 * ⚠️ NOT `GUTTER`, which they used to share. The gutter goes to zero on a
 * phone so the video can reach the edges; the controls must not go with it,
 * or the close button ends up under the browser's own chrome and half off the
 * screen. `env(safe-area-inset-*)` is what keeps it clear of a notch, and
 * resolves to `0px` on everything that has none.
 */
const CONTROL_INSET = `max(${sp(2)}, env(safe-area-inset-top, 0px))`;
const CONTROL_INSET_X = `max(${sp(2)}, env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px))`;

/**
 * How far a finger must travel before it is a swipe and not a shaky tap, in
 * spacing steps — `* 6`, so 48px on desktop and 36px on a phone.
 *
 * Below this the gesture is left alone and the tap-to-pause it almost
 * certainly was goes through.
 */
const SWIPE_STEPS = 6;

/**
 * How far a finger must move before the frame starts following it — `* 1`, so
 * 8px on desktop and 6px on a phone.
 *
 * Small, because this is only the question "is this a drag or a tap". The
 * bigger question — "is this drag enough to change the video" — is settled on
 * release by `commits()`.
 */
const GRAB_STEPS = 1;

/**
 * How far the frame must be dragged to commit, as a fraction of the stage.
 *
 * A fraction and not a token: this is the shopper saying "far enough that I
 * clearly mean it", and how far that is depends on how tall the frame is, not
 * on the type scale. `SWIPE_STEPS` is the floor under it for a very short
 * stage.
 */
const COMMIT_FRACTION = 0.18;

/**
 * A flick, in px per ms.
 *
 * Distance alone is not enough to feel right. A quick 40px flick is
 * unmistakably "next" and would sit under any sensible distance threshold,
 * and waiting for the shopper to drag a fifth of the screen every time is
 * exactly what makes a homemade carousel feel homemade.
 */
const FLICK_SPEED = 0.5;

/**
 * How long the frame takes to settle after release, in ms.
 *
 * Unlike the sheet's and the toast's, this duration is NOT paired with the
 * stylesheet — the transition is inline, because it is a transition and not a
 * keyframe, so this constant is the only place it is written. The easing is
 * decelerating: fast off the release, slowing into place.
 */
const GLIDE_MS = 260;
const GLIDE_EASE = "cubic-bezier(0.22, 0.61, 0.36, 1)";

/** Resistance at the two ends of the reel, where there is nothing to drag to. */
const RUBBER = 3;

/** A settle in flight: where the track is going, and what it means. */
interface Glide {
  /** The track's target offset in px. */
  to: number;
  /**
   * What happens on arrival. `-1` and `1` move the reel, `0` is a snap back,
   * and `"close"` dismisses the player — the shopper has swiped past the last
   * video, and past the last video there is nothing to go to but out.
   */
  step: -1 | 0 | 1 | "close";
}

/**
 * How long the swipe hint stays up, in ms.
 *
 * ⚠️ Paired with the `.sje-hint` animation in `sje-widget.css`, which fades it
 * in and back out across exactly this span. The JS timer is what unmounts it
 * at the end. Same arrangement as the product sheet's toast.
 */
const HINT_MS = 2000;

/**
 * How long a video must be stalled before the spinner appears, in ms.
 *
 * ⚠️ Not zero, and the delay is the whole design. `waiting` fires for every
 * momentary hiccup — a keyframe arriving late, a buffer dipping for two
 * frames — many times a minute on an ordinary connection, and a spinner
 * wired straight to it strobes over video that is playing perfectly well.
 * A quarter of a second is longer than any hiccup a shopper would have
 * noticed and shorter than one they would call a freeze.
 */
const SPINNER_DELAY_MS = 250;

/**
 * Whether the shopper has swiped yet, for the life of the page.
 *
 * Module scope on purpose. The hint answers one question — "is there anything
 * past this video?" — and a shopper who has swiped has answered it themselves.
 * Showing it again on the next video would be the player explaining a control
 * they are already using, which is the point at which a hint becomes noise.
 */
let swipedBefore = false;

interface NeighbourProps {
  media: SJEMedia;
  /** `-1` for the frame above, `1` for the frame below. */
  slot: -1 | 1;
  frameWidth: number;
  live: LiveProducts;
  products: PlayerProducts;
}

/**
 * The video before or after this one, as it appears mid-swipe.
 *
 * ── A poster, not a video ──
 *
 * What the shopper sees of a neighbour during a 260ms slide is one still
 * frame. `<video>` gives them that at the cost of a second decoder, a second
 * network stream and a second element to keep paused — on a phone, on a
 * gesture that may be a snap-back. The poster is the same picture.
 *
 * There is no pop when it commits, either: the real `<video>` carries the SAME
 * poster and shows it until it can play, so the still simply becomes the still
 * of a video that then starts.
 *
 * ── What rides along, and what does not ──
 *
 * The badge does, because it is free: `live` already holds every tagged
 * product on the widget, fetched in one batch for the row behind, so drawing
 * the neighbour's badge costs no request. The free-scroll RAIL does not — it
 * fetches every product of its own media, and pulling two neighbours' worth on
 * every drag would be a burst of requests for a video the shopper may not
 * even arrive at.
 */
function Neighbour({ media, slot, frameWidth, live, products }: NeighbourProps) {
  const poster = posterOf(media);

  return (
    <div
      class="sje-player__neighbour"
      // Stacked exactly one stage away, so the track's own offset is the only
      // thing that decides what is on screen.
      style={{
        position: "absolute",
        inset: 0,
        transform: `translateY(${slot * 100}%)`,
        background: "#000",
      }}
      // It is scenery for the length of a gesture. A screen reader announcing
      // the next video's title while the shopper is still on this one would be
      // reading out the future.
      aria-hidden="true"
    >
      {poster && (
        <img
          class="sje-player__neighbour-poster"
          src={poster}
          alt=""
          draggable={false}
          style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }}
        />
      )}

      {products === "sticker" && (
        <Sticker media={media} frameWidth={frameWidth} live={live} />
      )}

      {media.title && media.showTitle !== false && products !== "free-scroll" && (
        <div
          class="sje-player__neighbour-veil"
          style={{
            position: "absolute",
            insetInline: 0,
            bottom: 0,
            padding: `${sp(6)} ${sp(2)} ${sp(2)}`,
            background: "linear-gradient(to top, rgba(0,0,0,0.65), transparent)",
            fontSize: fs(1),
            fontWeight: 600,
          }}
        >
          {media.title}
        </div>
      )}
    </div>
  );
}

/**
 * Whether this is a touch device — NOT whether the viewport is narrow.
 *
 * `(pointer: coarse)` and not the spacing token, deliberately. The two
 * questions are different: the breakpoint asks how much ROOM there is, and
 * this asks what the shopper is pointing WITH. A desktop browser dragged
 * narrow is below the breakpoint and still has a mouse, and taking its only
 * on-screen way between videos away would leave nothing but the arrow keys.
 *
 * ⚠️ Half an answer on its own. Swipe-versus-arrows needs BOTH this and the
 * width — see `phone`, which is what the gesture and the arrows actually read.
 */
const COARSE = "(pointer: coarse)";

/**
 * The frame following a finger is DIRECT MANIPULATION, not decoration, and it
 * is left alone here — a drag that does not track the thumb is broken, not
 * calm. What this switches off is the part the shopper did not ask for: the
 * settle after release, which becomes an instant cut.
 */
const STILL = "(prefers-reduced-motion: reduce)";

// Five standard spacings: 40px on desktop, 30px on a phone. Still past the
// 24px minimum a pointer target has to clear, but it is the tightest thing on
// the scale — if the mobile spacing token is ever taken below 6px, raise this
// multiplier rather than letting the tap target follow it down.
const BUTTON = {
  display: "grid",
  placeItems: "center",
  width: sp(CONTROL_STEPS),
  height: sp(CONTROL_STEPS),
  padding: 0,
  border: "none",
  borderRadius: "50%",
  background: "rgba(0,0,0,0.45)",
  color: "#fff",
  cursor: "pointer",
  // ⚠️ `inherit`, and it has to be SAID. A `button` does not inherit
  // `font-family` — the UA stylesheet gives every form control a font of its
  // own — so leaving this out is not "inherit the theme's font", it is
  // "render in whatever the browser thinks a button should look like".
  // Deleting the declaration and inheriting are different things here.
  fontFamily: "inherit",
  // Themes like a global `button { transition: … }`; this keeps ours still.
  transition: "none",
  WebkitTapHighlightColor: "transparent",
} as const;

interface LightboxProps {
  /** Everything the carousel holds, so the viewer can move between them. */
  items: SJEMedia[];
  /** Which one is open. */
  index: number;
  /**
   * Passed down from the carousel rather than fetched again: the same batch
   * already ran for the row behind, so the badge here is drawn from cache with
   * no second request and no flash of skeleton.
   */
  live: LiveProducts;
  /** How this placement shows the video's products. See `PlayerProducts`. */
  products: PlayerProducts;
  /**
   * The widget this player was opened from.
   *
   * Analytics only — nothing here renders it. Every view, watch-second and
   * product tap counted below is counted twice: once against the video, and
   * once against the video WITHIN this widget, which is what lets the dashboard
   * answer "which placement is earning". It also travels on to the cart
   * attribution through `ProductSheet`.
   *
   * Optional so a player opened from somewhere with no widget in scope still
   * records the video rather than recording nothing.
   */
  widgetId?: string;
  /**
   * This placement's Add to cart button — shown or not, and its colours.
   * Passed straight through to `ProductSheet`; the player draws no button of
   * its own. Optional so a caller without block settings gets the defaults.
   */
  cartButton?: CartButton;
  onIndex: (next: number) => void;
  onClose: () => void;
}

export function Lightbox({
  items,
  index,
  live,
  products,
  widgetId,
  cartButton = cartButtonOf(DEFAULT_SETTINGS),
  onIndex,
  onClose,
}: LightboxProps) {
  const videoRef = useRef<HTMLVideoElement>(null);

  /**
   * The stage, measured — the badge's stored size is a percentage of the frame
   * and has to become pixels somewhere.
   *
   * The stage is the 9:16 box, not the video's own letterboxed rectangle
   * inside it. That matches the app's editor, whose preview is a 9:16 box too,
   * so a badge lands where the merchant placed it. A video that is not 9:16
   * is the exception, and there the badge follows the box.
   */
  const stageRef = useRef<HTMLDivElement>(null);
  const stageWidth = useElementWidth(stageRef);

  /**
   * Opens the dialog the instant Preact hands the element over.
   *
   * A ref callback rather than an effect, because the element is built by the
   * portal's root and this component's effects belong to the carousel's — and
   * `showModal()` throws on an element not yet in the document. The callback
   * fires during the portal root's own commit, by which point the node is
   * attached, so the question never arises.
   */
  const attachDialog = useCallback((el: HTMLDialogElement | null) => {
    // Guarded for browsers without the dialog API, where the element is an
    // ordinary block and the inline `position:fixed` / `z-index` carry it.
    if (!el || typeof el.showModal !== "function" || el.open) return;
    el.showModal();
  }, []);

  /**
   * The product sheet, or `null` for closed.
   *
   * Owned here rather than by either of the two things that open it, because
   * the sticker and the rail open the SAME sheet in different states — see
   * `SheetState` — and because closing it has to be reachable from the
   * dialog's own Escape handling below.
   */
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const sheetOpen = sheet !== null;

  const coarse = useMedia(COARSE);
  const still = useMedia(STILL);

  /**
   * The vertical distance a swipe has to cover, in real pixels.
   *
   * Read off the live token rather than written as a number, so it steps down
   * at the breakpoint with everything else — a 48px throw on a phone is a
   * bigger fraction of the screen than it is on a desktop.
   */
  const spacing = useTokenPx(stageRef, SPACING_VAR, BASE_SPACING);
  const swipeMin = spacing * SWIPE_STEPS;

  /** How far a finger moves before the frame starts following it. */
  const grabMin = spacing * GRAB_STEPS;

  /** Zero settles instantly, which is what reduced motion is asking for. */
  const glideMs = still ? 0 : GLIDE_MS;

  /** Where the finger went down, when, and what it turned into. */
  const from = useRef<{ x: number; y: number; at: number } | null>(null);
  const dragging = useRef(false);
  const swiped = useRef(false);

  /** The track's live offset while a finger is on it. */
  const [drag, setDrag] = useState(0);
  /** The settle after release, or `null` when nothing is in flight. */
  const [glide, setGlide] = useState<Glide | null>(null);

  // Anything on screen other than one still frame — which is when the
  // neighbours have to exist, and the only time this pays for them.
  const moving = drag !== 0 || glide !== null;

  /** Swiped past the last video, and on its way out. */
  const leaving = glide?.step === "close";

  /**
   * Whether to give the video the whole screen.
   *
   * Read off the SPACING TOKEN rather than a media query, because the
   * breakpoint lives in `sje-widget.css` and nowhere else — CLAUDE.md §3. The
   * token is 8px above it and 6px below, so a value under the desktop base
   * means the stylesheet's own media query has fired. A sheet that fails to
   * load leaves the fallback at 8 and the desktop layout, which is the right
   * way to be wrong.
   *
   * NOT `(pointer: coarse)`, which is half of what the swipe and the arrows
   * read. That asks what the shopper is pointing WITH; this asks how much room
   * there is, and a desktop window dragged narrow wants the full-bleed
   * treatment too. See `phone` just below for the pair.
   */
  const fullBleed = spacing < BASE_SPACING;

  /**
   * Whether this is a PHONE: swipe between videos, no arrows.
   *
   * ⚠️ Both halves, and neither alone is enough:
   *
   *   • `coarse` alone is what this used to be, and it swept tablets in with
   *     phones. An iPad has a coarse pointer and a 768px-wide screen — room
   *     for arrows, and a reach across it that makes a full-height swipe a
   *     worse way to move than a button. Tablets keep the arrows.
   *   • The token alone would take the arrows off a DESKTOP window dragged
   *     narrow, which has a mouse and cannot swipe at all — leaving the arrow
   *     keys as the only way between videos. That is the case `COARSE`'s note
   *     warns about, and it still applies.
   *
   * The width half is read off the SPACING TOKEN rather than a media query,
   * for the reason `fullBleed` gives directly above: the breakpoint lives in
   * `sje-widget.css` and nowhere else (CLAUDE.md §3).
   *
   * ⚠️ A phone in LANDSCAPE is wider than the breakpoint, so it gets the
   * arrows. That is deliberate rather than overlooked — the whole extension
   * treats that viewport as a desktop one, and a player that swipes in
   * portrait and not in landscape would be stranger than one that follows the
   * same line everything else does.
   */
  const phone = coarse && spacing < BASE_SPACING;

  const [hint, setHint] = useState(false);

  const [paused, setPaused] = useState(false);
  // Opened by a tap, so sound is allowed to start on. `play()` is still the
  // authority — the effect below falls back to muted if the browser disagrees.
  const [muted, setMuted] = useState(false);
  const [progress, setProgress] = useState(0);

  /**
   * The raw signal — the element says it has run out of data — and the
   * delayed, visible one. Kept apart so `SPINNER_DELAY_MS` has somewhere to
   * live: the first flips the instant the video stalls, the second only if it
   * is still stalled a moment later.
   */
  //
  // ⚠️ Starts TRUE, and that is the fix for the case this first missed.
  // `waiting` fires when playback STOPS for want of data — so it says nothing
  // at all about a video that has not started yet. Open the player on a slow
  // connection and the element sits at `readyState: 0` with no event to
  // announce it: no `waiting`, no spinner, just a poster and a wait. Beginning
  // stalled and clearing on `canplay` covers the opening as well as the
  // stutters, and the 250ms delay below is what keeps a cached video from
  // flashing one on the way past.
  const [stalled, setStalled] = useState(true);
  const [spinner, setSpinner] = useState(false);

  useEffect(() => {
    if (!stalled) {
      setSpinner(false);
      return;
    }

    const timer = setTimeout(() => setSpinner(true), SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [stalled]);

  const media = items[index];
  const poster = posterOf(media);
  // `url` is the upload itself. The fallback is for a media saved before the
  // app recorded one: the preview on loop beats a black rectangle.
  const source = media.kind === "video" ? media.url || media.previewUrl : undefined;

  const hasPrev = index > 0;
  const hasNext = index < items.length - 1;

  const goPrev = useCallback(() => {
    if (hasPrev) onIndex(index - 1);
  }, [hasPrev, index, onIndex]);

  const goNext = useCallback(() => {
    if (hasNext) onIndex(index + 1);
  }, [hasNext, index, onIndex]);

  // Shown once per opening of the player, and only where it is true: a touch
  // device, with somewhere to swipe to, for a shopper who has not swiped yet.
  //
  // Mount only. `items.length` rather than `hasNext`, so moving to the last
  // video does not re-run this and put the hint back up mid-session.
  useEffect(() => {
    if (!phone || items.length < 2 || swipedBefore) return;

    setHint(true);
    const timer = setTimeout(() => setHint(false), HINT_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The page must not scroll under the overlay. The previous value is put back
  // rather than cleared, so a theme that sets its own `overflow` on <body> —
  // an open drawer menu, say — is left as it was found.
  useEffect(() => {
    const body = document.body;
    const previous = body.style.overflow;
    body.style.overflow = "hidden";
    return () => {
      body.style.overflow = previous;
    };
  }, []);

  // Arrows only. Escape belongs to the dialog, which raises `cancel` for it —
  // see `onCancel` below.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // While the sheet is up it is what the shopper is looking at, and the
      // arrows would move the player out from under it. Escape closes the
      // sheet first — see `onCancel`.
      if (sheetOpen) return;

      if (event.key === "ArrowLeft") goPrev();
      else if (event.key === "ArrowRight") goNext();
      else return;
      // Only for the keys actually handled, so a theme's own shortcuts are
      // left alone.
      event.preventDefault();
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goPrev, goNext, sheetOpen]);

  // A new item starts from the top, playing, at zero progress. `muted` is
  // deliberately left alone: a shopper who silenced one video meant it for the
  // session, not for that one clip.
  useEffect(() => {
    setPaused(false);
    setProgress(0);
    // TRUE, not false: the next video starts from nothing buffered exactly as
    // the first one did. Clearing here would leave a swipe onto an unbuffered
    // video with no spinner at all, which is the same gap as the opening.
    setStalled(true);
    // The sheet belongs to the video it was opened from. Carrying it across
    // would leave the previous video's products over the next one's frame.
    setSheet(null);
  }, [index]);

  /**
   * Put the element in the state the buttons say it is in.
   *
   * Called from an effect AND from the element's own `loadedmetadata`, on
   * purpose. The video lives in the portal's root, not this one, so the order
   * the two roots run their effects in is the only thing that would otherwise
   * decide whether `videoRef` is filled by the time the effect fires — and a
   * player that opens silent and still, once, on some browsers, is exactly the
   * kind of bug that never reproduces. Whichever call arrives second is a
   * no-op, so there is no cost to both.
   */
  const applyPlayback = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;

    // Belt and braces for a video the browser already has. `canplay` may have
    // fired before Preact attached the handler — a cached clip, or one the
    // carousel behind was already playing — and nothing would clear the
    // opening `stalled` then. `HAVE_FUTURE_DATA` is the same readiness that
    // event announces.
    if (video.readyState >= 3) setStalled(false);

    video.muted = muted;

    if (paused) {
      video.pause();
      return;
    }

    void video.play().catch(() => {
      // Refused — all but always because it would have made noise. Muting and
      // trying once more turns a dead player into a silent one, and the button
      // then reads "unmute", which is a tap the browser will honour.
      video.muted = true;
      setMuted(true);
      void video.play().catch(() => setPaused(true));
    });
  }, [paused, muted]);

  useEffect(applyPlayback, [index, applyPlayback]);

  /** The stage's height in px, read when a gesture needs it. */
  const stageHeight = () => stageRef.current?.clientHeight ?? 0;

  const onTouchStart = (event: TouchEvent) => {
    // ⚠️ Not on a tablet, which fires touch events like a phone but keeps the
    // arrows. Refused HERE rather than by not binding the handler, so that
    // `from.current` is cleared either way and a rotation mid-gesture cannot
    // leave a half-finished drag behind.
    //
    // Tap-to-pause is unaffected: that is the stage's `onClick`, not this.
    if (!phone) {
      from.current = null;
      return;
    }

    // Two fingers is a pinch, and none of this applies to it. Neither does a
    // touch that arrives mid-settle — the frame is already going somewhere.
    if (event.touches.length !== 1 || glide) {
      from.current = null;
      return;
    }

    const touch = event.touches[0];
    from.current = { x: touch.clientX, y: touch.clientY, at: Date.now() };
    dragging.current = false;
    swiped.current = false;
  };

  const onTouchMove = (event: TouchEvent) => {
    const start = from.current;
    const touch = event.touches[0];
    // While the sheet is up it owns the shopper's gestures, and moving the
    // player out from under it is the last thing a drag there should do.
    if (!start || !touch || sheetOpen) return;

    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;

    // Not ours until it is clearly vertical AND has travelled far enough to be
    // a drag. The second test is what keeps a scroll of the free-scroll
    // product rail from dragging the frame with it.
    if (!dragging.current) {
      if (Math.abs(dy) < grabMin || Math.abs(dy) <= Math.abs(dx)) return;
      dragging.current = true;
      // The stage toggles play/pause on click, and a touch that moved still
      // raises one. This is what stops a drag also pausing the video.
      swiped.current = true;
    }

    // ⚠️ Only the TOP end resists. Past the FIRST video there is genuinely
    // nowhere to go, so the frame gives a little and springs back, the way
    // every native list does it.
    //
    // Past the LAST video there is somewhere to go — out — so that end drags
    // freely. Rubber-banding it would make the exit feel like a wall the
    // shopper had to push through, which is the opposite of what it is.
    const nowhere = dy > 0 && !hasPrev;
    setDrag(nowhere ? dy / RUBBER : dy);
  };

  const onTouchEnd = (event: TouchEvent) => {
    const start = from.current;
    from.current = null;

    const touch = event.changedTouches[0];
    if (!start || !touch || !dragging.current || sheetOpen) {
      // A drag that began and was then disqualified still has to be put back.
      if (drag !== 0) setGlide({ to: 0, step: 0 });
      dragging.current = false;
      return;
    }

    dragging.current = false;

    const dy = touch.clientY - start.y;
    const height = stageHeight();

    // Far enough, OR fast enough. Distance alone makes a quick flick feel
    // ignored; speed alone makes a careful drag feel like it needs a run-up.
    const elapsed = Math.max(1, Date.now() - start.at);
    const far = Math.abs(dy) >= Math.max(swipeMin, height * COMMIT_FRACTION);
    const fast = Math.abs(dy) / elapsed >= FLICK_SPEED && Math.abs(dy) >= grabMin;

    // Finger up means the next video, as it does in every reels player there
    // is. The frame follows the thumb, and then keeps going the same way.
    const wants: -1 | 0 | 1 = !(far || fast) ? 0 : dy < 0 ? 1 : -1;

    const step: Glide["step"] =
      // Up, with nothing above: the reel is over, and the player goes with
      // it. Carrying on in the direction they were already going is a
      // gentler end than a bounce that says "no" and leaves them to find the
      // close button.
      wants === 1 && !hasNext
        ? "close"
        : // Down, with nothing below: a real dead end, so it springs back.
          wants === -1 && !hasPrev
          ? 0
          : wants;

    if (step !== 0) {
      // They have found it. It never needs explaining again.
      swipedBefore = true;
      setHint(false);
    }

    setGlide({
      to: step === 0 ? 0 : step === "close" ? -height : -step * height,
      step,
    });
  };

  /**
   * Land the settle: swap the index and put the track back to zero.
   *
   * A timer rather than `transitionend`, because a transition that changes
   * nothing — a release at exactly the offset it is gliding to — never fires
   * one, and a player stuck mid-swipe is a worse failure than a frame of
   * imprecision. `GLIDE_MS` is the same number the inline transition uses, so
   * there is one source for it and nothing to keep in step.
   *
   * Both updates happen in one pass, so the frame that was the neighbour
   * becomes the current one at offset zero in a single paint — with
   * `transition: none` applied in the same style change, which is what stops
   * the browser animating the jump back.
   */
  useEffect(() => {
    if (!glide) return;

    const timer = setTimeout(() => {
      // Nothing after this: closing unmounts the whole component, and the two
      // resets below would be writing state into something already gone.
      if (glide.step === "close") {
        onClose();
        return;
      }

      if (glide.step !== 0) onIndex(index + glide.step);
      setGlide(null);
      setDrag(0);
    }, glideMs);

    return () => clearTimeout(timer);
  }, [glide, glideMs, index, onIndex, onClose]);

  /**
   * Watchtime and the view threshold, for the video currently on screen.
   *
   * A ref rather than state: it is written four times a second by `timeupdate`
   * and nothing renders from it, so putting it in state would be a re-render
   * per tick for no visible change.
   *
   * Re-made whenever the media changes, which is what makes a shopper swiping
   * back to a video they already watched count as a SECOND view. A `null` guard
   * rather than creating it eagerly, because the session must not start until
   * there is genuinely a video to attribute it to.
   */
  const watch = useRef<WatchSession | null>(null);

  useEffect(() => {
    watch.current = new WatchSession(media.id, widgetId);
    return () => {
      watch.current = null;
    };
  }, [media.id, widgetId]);

  const onTimeUpdate = () => {
    const video = videoRef.current;
    if (!video) return;
    const { currentTime, duration } = video;

    watch.current?.tick(currentTime);

    // A stream still working out how long it is reports `NaN` or `Infinity`.
    if (!duration || !isFinite(duration)) return;
    setProgress(Math.min(1, Math.max(0, currentTime / duration)));
  };

  /**
   * A seek is not watching.
   *
   * Without this the jump lands in `timeupdate` as one enormous forward step.
   * `WatchSession` already refuses a step that large, so this is belt and braces
   * — but it also means a seek BACKWARDS does not leave the tracker measuring
   * the same seconds twice.
   */
  const onSeeked = () => {
    const video = videoRef.current;
    if (video) watch.current?.seeked(video.currentTime);
  };

  return (
    <Portal>
      <dialog
        class="sje-player"
        ref={attachDialog}
        aria-label={media.title || "Video"}
        // Escape, raised by the dialog itself. Prevented so the browser does
        // not also close it behind our back — the carousel owns whether this
        // component exists, and it unmounting is what removes it.
        onCancel={(event) => {
          event.preventDefault();
          // One layer at a time, innermost first — the same thing every other
          // stacked overlay on the web does with Escape. Closing the player
          // out from under an open sheet would take two things away for one
          // keypress.
          if (sheetOpen) setSheet(null);
          else onClose();
        }}
        onClick={onClose}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: TOP_LAYER,
          background: SCRIM,
          // The frame slides up and off; without this the shopper would be
          // left looking at an empty black rectangle for the length of that,
          // and the player would then vanish in one cut. Fading the whole
          // overlay on the same clock makes the two read as one dismissal —
          // the video leaves and takes the player with it.
          opacity: leaving ? 0 : 1,
          transition: `opacity ${glideMs}ms ease`,
          // Undoing the UA stylesheet, which gives a dialog a border, padding,
          // a white background and centring margins, caps it at
          // `max-width/max-height: calc(100% - 6px - 2em)`, and — the one that
          // matters most — sizes it `width: fit-content; height: fit-content`.
          //
          // That last pair BEATS `inset: 0`. A fixed element only stretches to
          // its insets while its size is `auto`, and `fit-content` is not
          // `auto`, so the box shrink-wrapped the video instead of filling the
          // screen: an overlay the shape of the clip, with the theme still lit
          // beside it. The explicit `100%`s are what put that right. Both
          // percentages resolve against the viewport, which is the containing
          // block for a fixed element and for a top-layer dialog alike.
          border: "none",
          margin: 0,
          width: "100%",
          height: "100%",
          maxWidth: "none",
          maxHeight: "none",
          // `display` also overrides `dialog:not([open]) { display: none }`,
          // which is what keeps the fallback path visible on a browser that
          // never ran `showModal()` and so never set the `open` attribute.
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          // No gutter on a phone: the scrim around a 9:16 video on a 9:20
          // screen is already most of what is showing, and framing it further
          // makes the player look like a dialog rather than a video.
          padding: fullBleed ? 0 : GUTTER,
          boxSizing: "border-box",
          // The theme's typeface, not ours. This renders into `<body>` (see
          // `lib/portal.tsx`), so it inherits whatever the theme set there,
          // which is the point: a player inside a merchant's storefront should
          // look like it belongs to that storefront.
          //
          // Written out rather than as the `font` shorthand, which cannot take
          // a `calc()` size without the slash before `line-height` turning
          // ambiguous.
          fontFamily: "inherit",
          fontSize: fs(1),
          lineHeight: 1.4,
          color: "#fff",
          // Stops a swipe that runs out of overlay from scrolling the page
          // behind it, on the browsers that chain scrolls by default.
          overscrollBehavior: "contain",
          // It closes on a click, so a phone would otherwise flash its tap
          // highlight across the whole scrim. See the stage below.
          WebkitTapHighlightColor: "transparent",
        }}
      >
        {/* The stage. Clicks stop here, so only the scrim closes.
            The height is the smaller of the room available and the height a
            9:16 frame may be before it is wider than the room available —
            portrait on a phone, letterboxed on a desktop, with no reliance on
            how a browser clamps `aspect-ratio` against `max-width`. */}
        <div
          class="sje-player__stage"
          ref={stageRef}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          onTouchCancel={onTouchEnd}
          onClick={(event) => {
            event.stopPropagation();

            // The click that follows a swipe is not a tap. Cleared here rather
            // than in `onTouchEnd`, because this is the event it exists to
            // suppress and there is exactly one of it.
            if (swiped.current) {
              swiped.current = false;
              return;
            }

            setPaused((was) => !was);
          }}
          style={{
            position: "relative",
            // ── Two shapes ──
            //
            // On a desktop the stage is a 9:16 box: the height is the smaller
            // of the room available and the height that ratio may be before
            // it is wider than the room available, with no reliance on how a
            // browser clamps `aspect-ratio` against `max-width`.
            //
            // On a phone it is simply the screen. A 9:16 box on a 9:20 handset
            // leaves a band of scrim top and bottom, which is what made the
            // player read as a page with a video on it rather than as a
            // video. Stated as `100%` of a dialog that is itself `100%` of
            // the viewport, so it follows the browser's chrome appearing and
            // disappearing without a `100vh` that does not.
            ...(fullBleed
              ? { width: "100%", height: "100%" }
              : {
                  height: `min(100%, calc((100vw - ${GUTTER_X2}) * 16 / 9))`,
                  aspectRatio: "9 / 16",
                  maxWidth: "100%",
                }),
            // A radius needs a corner to sit in, and full bleed has none.
            borderRadius: fullBleed ? 0 : sp(1.5),
            overflow: "hidden",
            background: "#000",
            cursor: "pointer",
            // ⚠️ Every element with a click handler needs this, not only the
            // buttons. Android Chrome paints its tap highlight over the whole
            // of the nearest ancestor that handles clicks — and the stage
            // handles them (tap to pause), so every tap on the video flashed
            // a blue wash over the entire frame.
            WebkitTapHighlightColor: "transparent",
          }}
        >
          {/* ── The reel ──

              One track carrying the video and the two stills either side of
              it, offset by the finger. Everything that belongs to THIS media
              rides with it; the player's own chrome — the progress hairline,
              the close and mute buttons, the sheet — sits on the stage and
              stays put, which is the division every reels player makes.

              The neighbours exist only while something is moving. Two more
              frames rendered permanently would mean two more `video` elements
              on every open, for a swipe that may never come. */}
          <div
            class="sje-player__track"
            style={{
              position: "absolute",
              inset: 0,
              transform: `translateY(${glide ? glide.to : drag}px)`,
              // ⚠️ `none` while a finger is down. A transition on a value
              // being set from `touchmove` fights the finger: every frame the
              // browser starts a new 260ms animation towards a target that
              // has already moved, and the frame trails the thumb like it is
              // stuck in treacle.
              transition: glide ? `transform ${glideMs}ms ${GLIDE_EASE}` : "none",
              // Only while it is actually moving. A permanent `will-change`
              // keeps a compositor layer alive for a video that is going
              // nowhere, which on a phone is memory that could have been the
              // decoder's.
              willChange: moving ? "transform" : undefined,
            }}
          >
            {moving && hasPrev && (
              <Neighbour
                media={items[index - 1]}
                slot={-1}
                frameWidth={stageWidth}
                live={live}
                products={products}
              />
            )}

            <div class="sje-player__frame" style={{ position: "absolute", inset: 0 }}>
          {source ? (
            <video
              class="sje-player__video"
              // Keyed by media: moving to the next item must build a new
              // element rather than re-point this one, which would otherwise
              // carry the outgoing video's buffered time and readyState in.
              key={media.id}
              ref={videoRef}
              src={source}
              poster={poster}
              autoPlay
              playsInline
              loop
              preload="auto"
              onLoadedMetadata={applyPlayback}
              onTimeUpdate={onTimeUpdate}
              onSeeked={onSeeked}
              // `waiting` is the exact event for this and the only one worth
              // trusting: "playback has stopped because of a temporary lack of
              // data". `stalled` is the tempting alternative and it is wrong —
              // it means the browser is not RECEIVING data, which it fires
              // happily while playing from a buffer that is minutes deep.
              onWaiting={() => setStalled(true)}
              onPlaying={() => setStalled(false)}
              // The recovery event for a video that filled its buffer without
              // resuming — one paused mid-stall, which raises no `playing`.
              onCanPlay={() => setStalled(false)}
              // A source that has failed is not coming back, and a spinner
              // that turns forever is a worse answer than a still poster.
              onError={() => setStalled(false)}
              // The browser's own controls are the wrong furniture here, and on
              // iOS they carry a fullscreen button that leaves the overlay.
              controls={false}
              style={{
                width: "100%",
                height: "100%",
                // ⚠️ `cover` only when the stage is the whole screen, and it
                // is the price of asking for full bleed. A 9:16 clip on a 9:20
                // handset cannot fill the screen and stay whole: `contain`
                // would letterbox it — which is the banding full bleed exists
                // to remove — so it is scaled up and cropped instead, the way
                // every reels player does it.
                //
                // The cost is real and worth knowing: the product badge is
                // positioned as a percentage of the STAGE, and the stage is
                // now the screen rather than the video's own 9:16 frame. On a
                // tall handset the crop shifts the footage under it by a few
                // percent, so a badge the merchant lined up against something
                // in the shot sits slightly off it. The badge is a hotspot,
                // not an annotation, and its default is a corner placement
                // that nothing in the frame anchors — but a merchant who has
                // pinned one precisely will see the drift.
                objectFit: fullBleed ? "cover" : "contain",
                display: "block",
              }}
            />
          ) : (
            poster && (
              <img
                class="sje-player__poster"
                src={poster}
                alt={media.title || ""}
                style={{
                  width: "100%",
                  height: "100%",
                  objectFit: fullBleed ? "cover" : "contain",
                  display: "block",
                }}
              />
            )
          )}

          {/* `sticker` — the same badge the card draws, in the spot the
              merchant placed it. Before the paused badge and the title in the
              tree, so both draw over it. */}
          {products === "sticker" && (
            <Sticker
              media={media}
              frameWidth={stageWidth}
              live={live}
              onOpen={() => {
                // The badge names one product and its "+N" hints at the rest,
                // so it opens the rest — UNLESS there is no rest, in which
                // case a list of one is a screen the shopper has to tap
                // through to reach the only thing on it. Straight to the
                // product then, with no Back arrow, because there is nothing
                // behind it.
                const tagged = media.products ?? [];

                // The sticker names ONE product, so that is what the tap is
                // about even when it opens the list of all of them. Counting
                // the whole list here would inflate every tagged product's taps
                // on every badge tap.
                const named = media.stickyProductId ?? tagged[0]?.id;
                if (named) trackProductTap(media.id, named, widgetId);

                setSheet(
                  tagged.length === 1
                    ? { productId: tagged[0].id, stacked: false }
                    : { productId: null, stacked: true },
                );
              }}
            />
          )}

          {/* Centred rather than tucked along the bottom, and that is not a
              style choice: the bottom of the stage is where the title scrim
              and the free-scroll product rail live, and their heights are not
              things this can know. The middle is clear in every mode, and the
              hint is gone in two seconds either way. */}
          {hint && (
            <div
              class="sje-player__hint sje-hint"
              aria-hidden="true"
              style={{
                position: "absolute",
                inset: 0,
                display: "grid",
                placeItems: "center",
                // It explains the gesture; it must never be in the way of it.
                pointerEvents: "none",
              }}
            >
              <div
                class="sje-player__hint-body"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: sp(0.5),
                  padding: `${sp(1.5)} ${sp(2)}`,
                  borderRadius: sp(2),
                  background: "rgba(0,0,0,0.55)",
                  fontSize: fs(0.85),
                  fontWeight: 600,
                }}
              >
                {/* The arrow is the message; the words are the caption. The
                    loop is on the arrow alone so the text does not judder. */}
                <div class="sje-player__hint-arrow sje-hint__arrow">
                  <ChevronUp size={sp(3)} />
                </div>
                Swipe up for next
              </div>
            </div>
          )}

          {/* ⚠️ `!paused` is not belt and braces. A shopper who taps pause
              mid-stall would otherwise get a spinner AND a play badge stacked
              on the same spot, each contradicting the other about why nothing
              is moving. Paused is the shopper's doing and takes precedence:
              it is an answer, and the spinner is only ever a question. */}
          {source && spinner && !paused && (
            <div
              class="sje-player__status"
              // Announced, because a shopper who cannot see the screen has no
              // other way to tell a slow video from a broken one.
              role="status"
              aria-label="Loading video"
              style={{
                position: "absolute",
                inset: 0,
                display: "grid",
                placeItems: "center",
                // The stage is the play/pause control and this sits over the
                // middle of it. It must never eat that tap.
                pointerEvents: "none",
              }}
            >
              <div
                // The class carries the rotation. A `style` attribute cannot
                // hold a keyframe, which is the only reason this widget ever
                // uses one.
                class="sje-player__spinner sje-spinner"
                style={{
                  width: sp(4),
                  height: sp(4),
                  // One lit quarter on a dim ring — the ring is what makes the
                  // lit part legible as a circuit rather than a stray mark,
                  // and both are white because this only ever sits on video.
                  border: `${sp(0.25)} solid rgba(255,255,255,0.25)`,
                  borderTopColor: "#fff",
                  borderRadius: "50%",
                  boxSizing: "border-box",
                  // ⚠️ THIS is why the spinner never appeared. A ring drawn
                  // entirely from a border has no children, and a theme's
                  // `div:empty { display: none }` hides it — every style on
                  // it correct, and nothing on the screen. See `notEmpty.ts`.
                  ...NOT_EMPTY,
                }}
              >
                {NBSP}
              </div>
            </div>
          )}

          {/* Paused badge — a hint, not a control. The stage is the control. */}
          {source && paused && (
            <div
              class="sje-player__paused"
              aria-hidden="true"
              style={{
                position: "absolute",
                inset: 0,
                display: "grid",
                placeItems: "center",
                pointerEvents: "none",
              }}
            >
              {/* `paddingLeft` nudges the glyph right by a hair: a triangle's
                  optical centre sits left of its bounding box, so one centred
                  by geometry looks off-centre to the eye. */}
              <div
                class="sje-player__paused-glyph"
                style={{
                  ...BUTTON,
                  width: sp(8),
                  height: sp(8),
                  paddingLeft: sp(0.5),
                  background: "rgba(0,0,0,0.55)",
                }}
              >
                <Play size={sp(3.5)} filled />
              </div>
            </div>
          )}

          {media.title && media.showTitle !== false && products !== "free-scroll" && (
            <div
              class="sje-player__title"
              style={{
                position: "absolute",
                insetInline: 0,
                bottom: 0,
                // Bottom-up scrim, so the title survives a bright frame.
                padding: `${sp(6)} ${sp(2)} ${sp(2)}`,
                background: "linear-gradient(to top, rgba(0,0,0,0.65), transparent)",
                fontSize: fs(1),
                fontWeight: 600,
                pointerEvents: "none",
              }}
            >
              {media.title}
            </div>
          )}

            </div>

            {moving && hasNext && (
              <Neighbour
                media={items[index + 1]}
                slot={1}
                frameWidth={stageWidth}
                live={live}
                products={products}
              />
            )}
          </div>

          {/* `free-scroll` — every tagged product, in a row of its own. After
              the title so it draws over that scrim, before the progress so the
              hairline still tops everything.

              It does NOT ride the track: it is a scroller of its own, and a
              horizontal scroller inside a vertically dragging box is a
              gesture argument nobody wins. It fades instead, so it is not
              still advertising the outgoing video's products over the
              incoming one's frame. */}
          {products === "free-scroll" && (
            <div
              class="sje-player__rail"
              style={{
                opacity: moving ? 0 : 1,
                transition: `opacity ${glideMs}ms ease`,
              }}
            >
              {/* The rail IS the list, so a tap on a card has nothing to list
                  and goes straight to the product — `stacked: false`, no
                  Back. */}
              <ProductRail
                media={media}
                onOpen={(productId) => {
                  trackProductTap(media.id, productId, widgetId);
                  setSheet({ productId, stacked: false });
                }}
              />
            </div>
          )}

          {/* Progress. After the title in the tree, so it is drawn over it. */}
          {source && (
            <div
              class="sje-player__progress"
              aria-hidden="true"
              style={{
                position: "absolute",
                insetInline: 0,
                bottom: 0,
                height: sp(0.375),
                background: "rgba(255,255,255,0.25)",
                pointerEvents: "none",
              }}
            >
              {/* Empty but for the space: the same rule as the spinner. */}
              <div
                class="sje-player__progress-fill"
                style={{
                  width: `${progress * 100}%`,
                  height: "100%",
                  background: "#fff",
                  ...NOT_EMPTY,
                }}
              >
                {NBSP}
              </div>
            </div>
          )}

          {/* Top-left of the stage, opposite mute and close. Before the sheet
              so an open product sheet covers it. */}
          {watermarkOn() && <Watermark placement="player" />}

          {/* Last in the stage, so it draws over the rail, the title and the
              progress hairline alike. It renders nothing at all until it is
              opened, and keeps itself mounted for the length of its exit —
              see `ProductSheet`. */}
          <ProductSheet
            media={media}
            state={sheet}
            widgetId={widgetId}
            cartButton={cartButton}
            // Picking a row out of the list is the tap that says which product
            // the shopper actually wanted — the badge tap that opened the list
            // only counted the one it named.
            onSelect={(productId) => {
              trackProductTap(media.id, productId, widgetId);
              setSheet({ productId, stacked: true });
            }}
            onBack={() => setSheet({ productId: null, stacked: true })}
            onClose={() => setSheet(null)}
          />
        </div>

        {/* The controls sit on the scrim, outside the stage, so a tap on one is
            never also a tap on the video. */}
        <div
          class="sje-player__controls"
          onClick={(event) => event.stopPropagation()}
          style={{
            position: "absolute",
            top: CONTROL_INSET,
            insetInlineEnd: CONTROL_INSET_X,
            display: "flex",
            gap: sp(1),
            // Handles a click (to stop propagation); see the stage.
            WebkitTapHighlightColor: "transparent",
          }}
        >
          {source && (
            <button
              class="sje-player__mute"
              type="button"
              onClick={() => setMuted((was) => !was)}
              aria-label={muted ? "Unmute" : "Mute"}
              style={BUTTON}
            >
              {muted ? <VolumeX size={CONTROL_ICON} /> : <Volume2 size={CONTROL_ICON} />}
            </button>
          )}
          <button class="sje-player__close" type="button" onClick={onClose} aria-label="Close" style={BUTTON}>
            <X size={CONTROL_ICON} />
          </button>
        </div>

        {/* ⚠️ Not on a touch device. They are a mouse affordance — a 40px
            target either side of a portrait frame, sitting on the video —
            and on a phone the swipe replaces them entirely. The keyboard
            arrows are unaffected and still work everywhere. */}
        {hasPrev && !phone && (
          <button
            class="sje-player__prev"
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              goPrev();
            }}
            aria-label="Previous video"
            style={{
              ...BUTTON,
              position: "absolute",
              insetInlineStart: CONTROL_INSET_X,
              top: "50%",
              marginTop: sp(CONTROL_STEPS / -2),
            }}
          >
            <ChevronLeft size={CONTROL_ICON} />
          </button>
        )}

        {hasNext && !phone && (
          <button
            class="sje-player__next"
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              goNext();
            }}
            aria-label="Next video"
            style={{
              ...BUTTON,
              position: "absolute",
              insetInlineEnd: CONTROL_INSET_X,
              top: "50%",
              marginTop: sp(CONTROL_STEPS / -2),
            }}
          >
            <ChevronRight size={CONTROL_ICON} />
          </button>
        )}
      </dialog>
    </Portal>
  );
}
