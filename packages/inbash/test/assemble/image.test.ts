/** Image progress: ignored outside fetching-image, committed at most once per step, always at 0 and the end. */
import { describe, expect, it, vi } from "vitest";
import { createImageLoader } from "../../src/runtime/assemble/image.ts";
import type { ResolvedImage } from "../../src/rootfs/image.ts";

describe("createImageLoader", () => {
  it("throttles progress to one commit per step", () => {
    const commit = vi.fn();
    const loader = createImageLoader({ source: undefined, fetching: () => true, commit, step: 10 });
    for (const fetched of [0, 3, 9, 10, 15, 21, 25, 30]) loader.progress(fetched, 30);
    expect(commit.mock.calls.map(([f]) => f)).toEqual([0, 10, 21, 30]);
  });

  it("ignores progress outside fetching-image", () => {
    const commit = vi.fn();
    const loader = createImageLoader({ source: undefined, fetching: () => false, commit });
    loader.progress(0, 10);
    loader.progress(10, 10);
    expect(commit).not.toHaveBeenCalled();
  });

  it("passes the source, signal and progress to the loader", async () => {
    const image = {} as ResolvedImage;
    const load = vi.fn(async () => image);
    const source = { url: "/m.json" };
    const loader = createImageLoader({ source, fetching: () => true, commit: () => {}, load });
    const signal = new AbortController().signal;
    expect(await loader.load(signal)).toBe(image);
    expect(load).toHaveBeenCalledWith(source, { signal, onProgress: loader.progress });
  });
});
