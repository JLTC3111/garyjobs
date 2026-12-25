// Position maths for FlexCarousel, kept apart from WebGL so it can be tested.

/** Shortest signed distance on a loop of the given size. */
export const wrap = (value, size) => ((((value + size / 2) % size) + size) % size) - size / 2;

/**
 * True when a card is on screen or close to it. Half a view is kept ready on
 * each side, and at least 320px on phones, so the next photos are there when
 * a visitor swipes. Every other photo waits, which saves most of the download.
 */
export function isNearView({ centers, widths, loop }, index, position, viewWidth) {
  const reach = Math.max(viewWidth, viewWidth / 2 + 320);
  return Math.abs(wrap(centers[index] - position, loop)) - widths[index] / 2 <= reach;
}
