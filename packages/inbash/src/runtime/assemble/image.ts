/**
 * The image loader the machine calls while `fetching-image`: loadImage (image-node:
 * URL sources, Node's build.sh dist dir and defaults) plus throttled progress. Progress
 * is committed at most once per `step` bytes, and always at 0 and at the end.
 */
import type { ResolvedImage, ImageSource } from "../../rootfs/image.ts";
import { loadImage } from "../image-node.ts";

/** Image download progress is committed at most once per this many bytes (and at the end). */
const PROGRESS_STEP = 1024 * 1024;

export interface ImageLoaderOptions {
  readonly source: ImageSource | undefined;
  /** False outside the `fetching-image` phase: progress is ignored then. */
  readonly fetching: () => boolean;
  /** Record fetched/total bytes (machine detail + a machine.phase event). */
  readonly commit: (fetched: number, total: number) => void;
  readonly step?: number;
  /** Defaults to image-node's loadImage; tests pass a fake. */
  readonly load?: typeof loadImage;
}

export interface ImageLoader {
  readonly load: (signal: AbortSignal) => Promise<ResolvedImage>;
  readonly progress: (fetched: number, total: number) => void;
}

export function createImageLoader(options: ImageLoaderOptions): ImageLoader {
  const step = options.step ?? PROGRESS_STEP;
  const load = options.load ?? loadImage;
  let reported = -1;
  const progress = (fetched: number, total: number): void => {
    if (!options.fetching()) return;
    if (fetched !== total && fetched !== 0 && fetched - reported < step) return;
    reported = fetched;
    options.commit(fetched, total);
  };
  return { load: (signal) => load(options.source, { signal, onProgress: progress }), progress };
}
