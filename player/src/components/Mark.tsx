// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The brand mark: the letter S as five rounded bars, three long and two short, in the
// brand orange on every background. Never rotated or recoloured. Motion encodes state:
// live = the two short bars breathe; playing = the bars light in sequence along the S.

export type MarkState = "static" | "live" | "playing";

export const MARK_ORANGE = "#e87500";

// In S-path order (top bar, left square, middle bar, right square, bottom bar), so the
// playing sequence reads as the letter being drawn.
const BARS = [
  { x: 106, y: 6, w: 288, short: false },
  { x: 6, y: 106, w: 88, short: true },
  { x: 106, y: 206, w: 288, short: false },
  { x: 406, y: 306, w: 88, short: true },
  { x: 106, y: 406, w: 288, short: false },
];

export function Mark({ state = "static", size = 24 }: { state?: MarkState; size?: number }) {
  const stateClass = state === "live" ? "mark-live" : state === "playing" ? "mark-playing" : "";
  return (
    <svg width={size} height={size} viewBox="0 0 500 500" aria-hidden="true" className={`mark ${stateClass}`.trim()}>
      {BARS.map((b, i) => (
        <rect
          key={`${b.x}-${b.y}`}
          className={b.short ? "mark-short" : "mark-long"}
          x={b.x}
          y={b.y}
          width={b.w}
          height={88}
          rx={22}
          fill={MARK_ORANGE}
          style={{ animationDelay: `${i * 0.18}s` }}
        />
      ))}
    </svg>
  );
}
