// The eval extension's service worker exposes `ventriloFidelity` on its global
// object, and its hit-test page exposes `ventriloHit`; the Node runner reads
// both through Playwright's evaluate.
export interface FidelityCapture {
  readonly png: string;
  readonly view: string;
  readonly settling: 'settled' | 'changing';
  readonly captureMs: number;
  readonly documents: number | null;
  // Capture's own phase sums: measurement (including the snapshot) and render.
  readonly measureMs: number | null;
  readonly renderMs: number | null;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

// What the image shows at each point: the captured element ID of the nearest
// annotated element of the rasterized snapshot, and how the click path's
// target relates to it.
export type HitRelation =
  'exact' | 'target-contains-shown' | 'shown-contains-target' | 'mismatch';
export interface HitRow {
  readonly shown: number | null;
  readonly relation: HitRelation | null;
  // For a mismatch: short descriptions of the element shown and the target
  // (tag, id, class), to diagnose without the images.
  readonly detail: string | null;
}

// The top document's render request as Capture's snapshot observer passed it.
// The runner only forwards it to the hit page, which validates it in full.
export interface SnapshotRequest {
  readonly width: number;
  readonly height: number;
}

// Capture's `resolveViewPoint` result.
export type ResolvedViewPoint =
  | {
      readonly status: 'target';
      readonly elementId: number;
      readonly inFrame: boolean;
    }
  | {
      readonly status: 'refused';
      readonly reason: string;
      readonly code: string | null;
    };

declare global {
  var ventriloFidelity:
    | {
        readonly see: () => Promise<FidelityCapture>;
        readonly lastSnapshot: () => SnapshotRequest | null;
        readonly resolve: (
          view: string,
          points: readonly Point[],
        ) => Promise<ResolvedViewPoint[]>;
      }
    | undefined;
  var ventriloHit:
    | {
        readonly hitTest: (
          request: SnapshotRequest,
          points: readonly Point[],
          targets: readonly (number | null)[],
        ) => Promise<HitRow[]>;
      }
    | undefined;
}
