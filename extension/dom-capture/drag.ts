import type { DragInput } from '../../src/browser-bridge/index.ts';
import type { PageRect } from './messages.ts';

// Intersect the two parameter intervals where the segment is inside the
// clipped frame. A thin unavailable region can fall between pointer moves.
export function dragCrossesFrame(
  input: DragInput,
  frame: { readonly rect: PageRect; readonly clip: PageRect },
): boolean {
  let from = 0;
  let to = 1;
  function crosses(
    start: number,
    end: number,
    low: number,
    high: number,
  ): boolean {
    if (high <= low) return false;
    if (start === end) return start >= low && start < high;
    const a = (low - start) / (end - start);
    const b = (high - start) / (end - start);
    from = Math.max(from, Math.min(a, b));
    to = Math.min(to, Math.max(a, b));
    return from <= to;
  }
  const { rect, clip } = frame;
  return (
    crosses(
      input.x,
      input.to_x,
      Math.max(rect.x, clip.x),
      Math.min(rect.x + rect.width, clip.x + clip.width),
    ) &&
    crosses(
      input.y,
      input.to_y,
      Math.max(rect.y, clip.y),
      Math.min(rect.y + rect.height, clip.y + clip.height),
    )
  );
}
