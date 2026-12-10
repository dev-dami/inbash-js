/**
 * Session snapshot vs shutdown. A save already capturing state (hidden page, idle timer)
 * is part of shutdown: shutdown waits for the whole save, then saves the settled machine,
 * so no live=true snapshot is written after shutdown returns.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { script } from "../../src/core/command.ts";
import type { Process } from "../../src/runtime/process.ts";
import type { Machine } from "../../src/runtime/assemble/machine.ts";
import { create } from "../../src/runtime/boot.ts";
import { testAdapter } from "../../src/testing/index.ts";
import { imageDir } from "./helpers.ts";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
};

let dir: string;
let home: string;
const savedHome = process.env.HOME;
const scope = `save-race-${Math.random().toString(36).slice(2)}`;
const snapshotDir = (): string => join(home, ".cache", "inbash", "snapshots", scope);

beforeAll(async () => {
  dir = await imageDir();
  home = await mkdtemp(join(tmpdir(), "inbash-save-race-home-"));
  process.env.HOME = home;
});
afterAll(async () => {
  process.env.HOME = savedHome;
  await rm(dir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

const untilRunning = async (process: Process): Promise<void> => {
  for (let i = 0; i < 200 && process.inspect().status !== "running"; i++) await tick();
  expect(process.inspect().status).toBe("running");
};

describe("session snapshot vs shutdown", () => {
  it("shutdown waits for an in-flight save, then saves the settled machine", async () => {
    const held = deferred();
    let slow = false;
    const adapter = testAdapter();
    const saveState = adapter.save;
    // A slow saveState: the save sits inside the state capture, before any write is queued.
    Object.assign(adapter, {
      save: async () => {
        if (slow) await held.promise;
        return saveState();
      },
    });
    adapter.script(script("sleep 100"), { hang: true });

    const rt = create({ kernel: () => adapter, image: { dir }, storage: "memory", snapshot: "session", scope });
    await rt.machine.start();
    slow = true;
    const sleeper = rt.exec("sleep 100", { reject: false });
    await untilRunning(sleeper);

    // A hidden-page save: it captures state with the process live, then hangs in saveState.
    const hidden = (rt.machine as Machine).saveSession();
    await tick();
    const closing = rt.shutdown();
    let closed = false;
    void closing.then(
      () => (closed = true),
      () => (closed = true),
    );
    for (let i = 0; i < 5; i++) await tick();
    expect(closed).toBe(false);

    held.release();
    await Promise.all([hidden, closing]);
    // A stale write would land now, after shutdown returned. Give it the chance.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const index = JSON.parse(await readFile(join(snapshotDir(), "index.json"), "utf8")) as { session: { live?: boolean } };
    expect(index.session.live).toBe(false);
    expect(adapter.calls().save).toBeGreaterThanOrEqual(3);
  });
});
