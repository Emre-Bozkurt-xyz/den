/**
 * How a camera frame fills its tile (docs/CALLS.md §6).
 *
 * `cover` fills the tile by cropping; `contain` shows the whole frame with
 * bars. Cropping the SIDES of a frame is fine — faces sit in the middle — so a
 * desktop's landscape camera still fills a phone held upright. Cropping the
 * TOP AND BOTTOM cuts off foreheads and chins, and when the shapes differ a
 * lot it also magnifies a thin strip of the frame: a phone's portrait 720×1280
 * covering a landscape desktop window showed only a 720×405 strip blown up
 * ~2.7× (the 2026-12-03 "phone video looks bad on desktop" report). So cover
 * only when it trims at most a quarter of the frame's height.
 */
export type VideoFit = 'cover' | 'contain';

/** Most of the frame's height `cover` may crop before we switch to `contain`. */
const MAX_VERTICAL_CROP = 0.25;

export function chooseVideoFit(videoW: number, videoH: number, boxW: number, boxH: number): VideoFit {
  // Unknown sizes (before metadata / first layout): cover, the old behaviour.
  if (!(videoW > 0 && videoH > 0 && boxW > 0 && boxH > 0)) return 'cover';
  const videoRatio = videoW / videoH;
  const boxRatio = boxW / boxH;
  // Wider than the box (or equal): cover trims the sides only.
  if (videoRatio >= boxRatio) return 'cover';
  // Taller than the box: cover keeps videoRatio/boxRatio of the frame's height.
  return 1 - videoRatio / boxRatio <= MAX_VERTICAL_CROP ? 'cover' : 'contain';
}
