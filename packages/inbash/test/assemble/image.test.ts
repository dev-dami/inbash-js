/** Image progress: ignored outside fetching-image, committed at most once per step, always at 0 and the end. */
import { describe, expect, it, vi } from "vitest";
import { createImageLoader } from "../../src/runtime/assemble/image.ts";
import { readFileSync } from "node:fs";
import { DEFAULT_IMAGE_MANIFEST, type ResolvedImage } from "../../src/rootfs/image.ts";
import { resolveDefaultImage } from "../../src/runtime/image-node.ts";
import { VERSION } from "../../src/version.ts";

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

describe("default image", () => {
  const manifestUrl = `https://dev-dami.github.io/inbash-js/image/v${VERSION}/manifest.json`;
  const sha = async (b: Uint8Array<ArrayBuffer>) =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b)), (x) => x.toString(16).padStart(2, "0")).join("");

  it("builds the GitHub Pages image URL from the package version", () => {
    expect(DEFAULT_IMAGE_MANIFEST).toBe(manifestUrl);
    expect(VERSION).toBe((JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version);
  });

  it("fetches the manifest and verifies every artifact", async () => {
    const files = new Map<string, Uint8Array<ArrayBuffer>>(["k", "i", "s", "v"].map((n, i) => [n, new Uint8Array([i + 1, 2, 3])]));
    const a = async (n: string) => ({ path: n, bytes: 3, sha256: await sha(files.get(n)!) });
    const manifest = { schema: 1, arch: "i386", kernel: await a("k"), initrd: await a("i"), bios: { seabios: await a("s"), vgabios: await a("v") } };
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (u: URL) => {
      seen.push(u.href);
      const name = u.pathname.split("/").pop()!;
      if (name === "manifest.json") return new Response(JSON.stringify(manifest));
      return new Response(files.get(name)!);
    });
    try {
      const image = await resolveDefaultImage({ cache: "none" });
      expect(seen[0]).toBe(manifestUrl);
      expect(seen).toHaveLength(5);
      expect(image.manifest.kernel.path).toBe("k");
      files.set("i", new Uint8Array([9, 9, 9]));
      await expect(resolveDefaultImage({ cache: "none" })).rejects.toThrow(/sha256/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("names the URL and the way out on a 404", async () => {
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 404 }));
    try {
      const err = await resolveDefaultImage({ cache: "none" }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(manifestUrl);
      expect((err as Error).message).toContain("HTTP 404");
      expect((err as Error).message).toContain("pass options.image or host the image");
      expect((err as Error).message).toContain("served from GitHub Pages once the repo is public");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
