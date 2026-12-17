export const PX_PER_SEC = 6;
export const LANE_LEFT = 140;

export function pxFromEvent(clientX, laneLeft, scrollLeft = 0) {
  return clientX - laneLeft + scrollLeft;
}

export function pxToTimeSec(px) {
  return Math.max(0, (px - LANE_LEFT) / PX_PER_SEC);
}

export function timeSecToPx(timeSec) {
  return LANE_LEFT + Math.max(0, timeSec) * PX_PER_SEC;
}

export function clipMediaTimeSec(timeSec, clipStartSec, clipDurSec, inMs = 0) {
  if (timeSec < clipStartSec || timeSec >= clipStartSec + clipDurSec) return null;
  return Math.max(0, (timeSec - clipStartSec) + (inMs / 1000));
}
