import { ZoomAxis, ZoomDimension } from '../../state/zoomSlice';
import { axisIncludes, isInteractiveZoomTarget, PointerRegion, ZoomGestureInstaller } from './ZoomGestureApi';

export type WheelRegion = Exclude<PointerRegion, 'outside'>;

/** Key that must be held for the wheel to act. `ctrl` accepts Ctrl or Cmd (Meta). */
export type WheelModifier = 'none' | 'alt' | 'ctrl';

export type WheelGestureConfig = {
  /** Which dimensions the wheel may change. */
  axis: ZoomAxis;
  /** Where the wheel is handled. Elsewhere the page scrolls as usual. */
  regions: ReadonlyArray<WheelRegion>;
  /**
   * Without this key held, the wheel is left to the page. A trackpad pinch needs no modifier. With
   * `ctrl`, the Ctrl / Cmd key is spent on this, so it no longer turns a Shift pan vertical.
   */
  modifier: WheelModifier;
  /** Zoom factor per wheel notch; `1.15` zooms in by 15%. Must be greater than 1. */
  step: number;
  /** Fraction of the visible window panned per pixel of wheel delta. */
  panStep: number;
};

/** Wheel delta, in pixels, that browsers on Windows report for one mouse wheel notch. */
const PIXELS_PER_NOTCH = 100;
/** A notch is three lines where a browser reports the delta in lines. */
const PIXELS_PER_LINE = PIXELS_PER_NOTCH / 3;
/** Browsers report a pinch as a delta of about 100 per unit of the natural logarithm of its scale. */
const PIXELS_PER_PINCH_E_FOLD = 100;
/**
 * Wheel events closer together than this (ms) belong to one continuous scroll, e.g. a trackpad swipe
 * with its momentum, or a spinning mouse wheel.
 */
const SCROLL_IDLE_TIMEOUT = 200;

type WheelAction = { zoom: ReadonlyArray<ZoomDimension> } | { pan: ZoomDimension };

/**
 * What the wheel does in each region. Over the plot it zooms, and Shift pans (`vertical`, i.e.
 * Ctrl/Cmd, makes that vertical). Over an axis band it zooms that axis, and Shift pans it. A
 * scrollbar swaps the two: the wheel pans, and Shift zooms, as does a pinch.
 */
function wheelAction(region: WheelRegion, shift: boolean, vertical: boolean, pinch: boolean): WheelAction {
  switch (region) {
    case 'plot':
      if (shift) {
        return { pan: vertical ? 'y' : 'x' };
      }
      return { zoom: ['x', 'y'] };
    case 'xAxis':
      return shift ? { pan: 'x' } : { zoom: ['x'] };
    case 'yAxis':
      return shift ? { pan: 'y' } : { zoom: ['y'] };
    case 'xScrollbar':
      return shift || pinch ? { zoom: ['x'] } : { pan: 'x' };
    case 'yScrollbar':
    default:
      return shift || pinch ? { zoom: ['y'] } : { pan: 'y' };
  }
}

function holdsModifier(event: WheelEvent, modifier: WheelModifier): boolean {
  switch (modifier) {
    case 'alt':
      return event.altKey;
    case 'ctrl':
      return event.ctrlKey || event.metaKey;
    case 'none':
    default:
      return true;
  }
}

/** The event's delta along its dominant axis, in pixels. */
function wheelPixels(event: WheelEvent): number {
  // Firefox reports lines only to code that reads `deltaMode` before the deltas, so read it first.
  const { deltaMode } = event;
  // Trackpads can report a horizontal-only swipe (deltaY === 0), and some platforms turn Shift + wheel
  // into deltaX, so the dominant delta decides both the zoom direction and the pan amount.
  const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
  switch (deltaMode) {
    case WheelEvent.DOM_DELTA_LINE:
      return delta * PIXELS_PER_LINE;
    case WheelEvent.DOM_DELTA_PAGE:
      // Sent when the system scrolls a page at a time; one notch is then one page.
      return delta * PIXELS_PER_NOTCH;
    default:
      return delta;
  }
}

/**
 * The zoom factor of one event, in proportion to its delta so that the many small events of a
 * trackpad add up to what a few large ones do. No single event zooms by more than `step`.
 *
 * A pinch has its own proportion: its deltas are small and encode the finger scale, so following
 * them keeps the zoom under the fingers. A delta of a whole notch is Ctrl + mouse wheel instead.
 */
function zoomFactor(pixels: number, pinch: boolean, step: number): number {
  const isPinch = pinch && Math.abs(pixels) < PIXELS_PER_NOTCH;
  const exponent = isPinch ? -pixels / (PIXELS_PER_PINCH_E_FOLD * Math.log(step)) : -pixels / PIXELS_PER_NOTCH;
  return step ** Math.min(Math.max(exponent, -1), 1);
}

/**
 * Wheel / trackpad zoom and pan.
 *
 * It calls `preventDefault`, so the page does not scroll, only where it changes the viewport. At a
 * limit the page scrolls instead, except for the rest of a continuous scroll that was changing the
 * viewport (so the page does not lurch the moment the limit is reached), and for an event with
 * `ctrlKey`, such as a pinch (which would otherwise zoom the whole page).
 *
 * A pinch arrives as `wheel` events with `ctrlKey` set, indistinguishable from Ctrl + wheel.
 */
export const installWheelGesture: ZoomGestureInstaller<WheelGestureConfig> = (api, getConfig) => {
  let lastCaptured = -Infinity;

  const onWheel = (event: WheelEvent) => {
    // The browser is already scrolling the page with this gesture and ignores preventDefault.
    if (!event.cancelable) {
      return;
    }
    const { axis, regions, modifier, step, panStep } = getConfig();
    const pinch = event.ctrlKey && !event.shiftKey;
    if (!pinch && !holdsModifier(event, modifier)) {
      return;
    }
    const region = api.pointerRegion(event.clientX, event.clientY, event.target);
    if (region === 'outside' || !regions.includes(region)) {
      return;
    }
    // Scrollbars are interactive targets too, but a configured scrollbar region belongs to the wheel.
    const isScrollbar = region === 'xScrollbar' || region === 'yScrollbar';
    if (!isScrollbar && isInteractiveZoomTarget(event.target)) {
      return;
    }
    const fractions = api.plotFractions(event.clientX, event.clientY);
    if (fractions == null) {
      return;
    }
    const vertical = modifier !== 'ctrl' && (event.ctrlKey || event.metaKey);
    const action = wheelAction(region, event.shiftKey, vertical, pinch);
    const dimensions = ('zoom' in action ? action.zoom : [action.pan]).filter(d => axisIncludes(axis, d));
    const pixels = wheelPixels(event);
    if (dimensions.length === 0 || pixels === 0) {
      return;
    }

    let changed: boolean;
    if ('zoom' in action) {
      const factor = zoomFactor(pixels, pinch, step);
      // map, not some: every dimension must be zoomed
      changed = dimensions.map(d => api.zoomBy(d, factor, fractions[d])).includes(true);
    } else {
      changed = api.panBy(action.pan, pixels * panStep);
    }

    const continuesCapturedScroll = event.timeStamp - lastCaptured < SCROLL_IDLE_TIMEOUT;
    // The browser's own action for Ctrl + wheel is zooming the page, which is never what was meant here.
    if (!changed && !event.ctrlKey && !continuesCapturedScroll) {
      return;
    }
    lastCaptured = event.timeStamp;
    event.preventDefault();
    if (changed) {
      api.refreshPointer(event.clientX, event.clientY);
    }
  };

  api.element.addEventListener('wheel', onWheel, { passive: false });
  return () => api.element.removeEventListener('wheel', onWheel);
};
