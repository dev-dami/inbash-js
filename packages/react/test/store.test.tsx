import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useStoreKey } from "../src/index.ts";
import { FakeStore } from "./fake.ts";

function Flight({ store }: { readonly store: FakeStore }): React.ReactNode {
  const { status, entry } = useStoreKey(store, "LOS-LHR");
  return <output data-status={status}>{JSON.stringify(entry?.value ?? null)}</output>;
}

describe("useStoreKey", () => {
  it("is loading until the first read settles, then ready with the value", async () => {
    const store = new FakeStore("flights");
    store.seed("LOS-LHR", { price: 410 });
    render(<Flight store={store} />);
    const out = screen.getByRole("status");
    expect(out.getAttribute("data-status")).toBe("loading");
    await act(async () => {
      for (const finish of store.pending.splice(0)) finish();
    });
    expect(out.getAttribute("data-status")).toBe("ready");
    expect(out.textContent).toBe('{"price":410}');
  });

  it("updates when a write lands on the watched key, and not for other keys", async () => {
    const store = new FakeStore("flights");
    let renders = 0;
    function Probe(): React.ReactNode {
      renders += 1;
      const { status, entry } = useStoreKey(store, "LOS-LHR");
      return <output data-status={status}>{JSON.stringify(entry?.value ?? null)}</output>;
    }
    render(<Probe />);
    await act(async () => {
      for (const finish of store.pending.splice(0)) finish();
    });
    expect(screen.getByRole("status").textContent).toBe("null");

    await act(async () => {
      await store.set("LOS-LHR", { price: 380 });
    });
    expect(screen.getByRole("status").textContent).toBe('{"price":380}');

    const before = screen.getByRole("status").textContent;
    const rendersBefore = renders;
    await act(async () => {
      await store.set("ABV-LOS", { price: 90 });
    });
    expect(screen.getByRole("status").textContent).toBe(before);
    expect(renders).toBe(rendersBefore);
  });
});
