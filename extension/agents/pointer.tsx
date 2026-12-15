// The Ventrilo pointer on the tape, drawn from the shared artwork and motion.
import { useLayoutEffect, useRef, type ReactElement } from 'react';
import {
  fieldRingKeyframes,
  placePointer,
  pointerArt,
  pointerLoopMotion,
  pointerMotion,
  type Point,
} from '../agent-pointer.ts';

/**
 * The pointer visiting `path` in order: it glides from `from`, or appears in
 * place at the first point, presses at each point and rests on the last. The
 * whole visit fits `budgetMs`. When `loop` is true (an action still in flight),
 * it cycles gently instead of freezing. When `fieldRings` is provided, each
 * visited point gets a synced focus/typing ring underneath the pointer.
 * Without motion, the pointer is drawn statically on the last point.
 */
export function Pointer({
  path,
  from,
  scale,
  budgetMs,
  loop = false,
  fieldRings,
}: {
  readonly path: readonly [Point, ...Point[]];
  readonly from: Point | null;
  readonly scale: number;
  readonly budgetMs: number;
  readonly loop?: boolean;
  readonly fieldRings?: { readonly unit: number } | undefined;
}): ReactElement {
  const outer = useRef<SVGGElement>(null);
  const body = useRef<SVGGElement>(null);
  const rings = useRef<SVGGElement>(null);
  const rest = path.at(-1) ?? path[0];
  // Restart only when what is drawn changes, not on every parent render.
  const signature = JSON.stringify([
    path,
    from,
    scale,
    budgetMs,
    loop,
    fieldRings?.unit ?? null,
  ]);
  useLayoutEffect(() => {
    const group = outer.current;
    const pressed = body.current;
    if (group === null || pressed === null) return undefined;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (reduced.matches) return undefined;
    const motion = loop
      ? pointerLoopMotion(path, scale, budgetMs)
      : pointerMotion(from, path, scale, budgetMs);
    const options: KeyframeAnimationOptions = {
      duration: motion.totalMs,
      iterations: loop ? Infinity : 1,
    };
    const animations: Animation[] = [
      group.animate(motion.travel, options),
      pressed.animate(motion.press, options),
    ];
    if (rings.current !== null) {
      const circles = rings.current.children;
      motion.visits.forEach((visit, index) => {
        const circle = circles.item(index);
        if (circle instanceof SVGCircleElement)
          animations.push(
            circle.animate(
              fieldRingKeyframes(visit, motion.totalMs, loop),
              options,
            ),
          );
      });
    }
    const cancelAll = (): void => {
      for (const animation of animations) animation.cancel();
    };
    const onMotionChange = (): void => {
      if (reduced.matches) cancelAll();
    };
    reduced.addEventListener('change', onMotionChange);
    return () => {
      reduced.removeEventListener('change', onMotionChange);
      cancelAll();
    };
    // eslint has no hook-dependency rule here; `signature` stands for the inputs.
  }, [signature]);
  return (
    <>
      {fieldRings === undefined ? null : (
        <g ref={rings} className="action-field-rings">
          {path.map((point, at) => (
            <circle
              key={String(at)}
              className="action-field-ring"
              cx={point.x}
              cy={point.y}
              r={11 * fieldRings.unit}
              strokeWidth={2.2 * fieldRings.unit}
            />
          ))}
        </g>
      )}
      <g
        ref={outer}
        className="pointer"
        style={{ transform: placePointer(rest, scale) }}
      >
        <g ref={body} className="pointer-body">
          <circle
            className="pointer-badge"
            cx={pointerArt.badge.x}
            cy={pointerArt.badge.y}
            r={pointerArt.badge.radius}
          />
          <path
            className="pointer-logo"
            d={pointerArt.logoPath}
            transform={pointerArt.logoTransform}
          />
          <g className="pointer-arrow" transform={pointerArt.arrowTransform}>
            <path className="pointer-arrow-outline" d={pointerArt.arrowPath} />
            <path className="pointer-arrow-fill" d={pointerArt.arrowPath} />
          </g>
        </g>
      </g>
    </>
  );
}
