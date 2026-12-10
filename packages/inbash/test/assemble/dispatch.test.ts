/** The dispatch table: not-wired until wire(); control routes job:* to cron, the rest to live controllers. */
import { describe, expect, it, vi } from "vitest";
import { createDispatchTable, type DispatchPieces } from "../../src/runtime/assemble/dispatch.ts";
import { createState } from "../../src/core/state.ts";
import { envelope, type Op } from "../../src/core/ops.ts";
import { argv } from "../../src/core/command.ts";
import { TestStore } from "../core/helpers.ts";

const pieces = () => {
  const exec = vi.fn(async () => "process:1" as const);
  const control = vi.fn(async (op: Extract<Op, { op: "control" }>) => op.target);
  const netHandle = vi.fn(async () => "request:1" as const);
  const p = {
    exec: { handlers: { exec } },
    store: { handlers: { "store.set": vi.fn(async () => null), "store.delete": vi.fn(async () => null), "store.clear": vi.fn(async () => null) } },
    cron: { handlers: { "cron.register": vi.fn(async () => null), "cron.run": vi.fn(async () => null) }, control },
    net: { handle: netHandle },
  } as unknown as DispatchPieces;
  return { p, exec, control, netHandle };
};

const setup = () => {
  const state = createState();
  const source = new TestStore(state, "src");
  const table = createDispatchTable(state, source.id);
  return { state, table };
};

describe("createDispatchTable", () => {
  it("rejects every op before wire()", async () => {
    const { table } = setup();
    await expect(table.dispatch(envelope({ op: "store.clear", ns: "x" } as Op))).rejects.toThrow("not wired");
  });

  it("routes ops to the wired pieces", async () => {
    const { table } = setup();
    const { p, exec, netHandle } = pieces();
    table.wire(p);
    await table.dispatch(envelope({ op: "exec", spec: { command: argv("ls") } }));
    expect(exec).toHaveBeenCalledTimes(1);
    await table.dispatch(envelope({ op: "net.fetch", spec: { url: "https://example.com" } }));
    expect(netHandle).toHaveBeenCalledTimes(1);
  });

  it("control on job:* goes to cron.control", async () => {
    const { table } = setup();
    const { p, control } = pieces();
    table.wire(p);
    const result = await table.dispatch(envelope({ op: "control", verb: "pause", target: "job:nightly" }));
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ target: "job:nightly", verb: "pause" }));
    expect(result.target).toBe("job:nightly");
  });

  it("control on a live controller calls the verb with the reason", async () => {
    const { state, table } = setup();
    const { p, control } = pieces();
    table.wire(p);
    const target = new TestStore(state, "t");
    const pause = vi.spyOn(target, "pause").mockResolvedValue(undefined as never);
    const result = await table.dispatch(envelope({ op: "control", verb: "pause", target: target.id, reason: "why" }));
    expect(pause).toHaveBeenCalledWith("why");
    expect(control).not.toHaveBeenCalled();
    expect(result.target).toBe(target.id);
  });

  it("control on an unknown controller fails not-found", async () => {
    const { table } = setup();
    table.wire(pieces().p);
    await expect(table.dispatch(envelope({ op: "control", verb: "cancel", target: "store:nope" }))).rejects.toMatchObject({ code: "not-found" });
  });
});
