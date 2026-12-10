import { act, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import { InbashProvider, useBoot, useMachine } from "../src/index.ts";
import { FakeRuntime, machineDetail } from "./fake.ts";

// `create` is the one seam out of this package: it would boot v86. Everything else stays real.
const created: FakeRuntime[] = [];
vi.mock("inbash", async (importOriginal) => ({
  ...(await importOriginal<typeof import("inbash")>()),
  create: () => {
    const runtime = new FakeRuntime();
    created.push(runtime);
    return runtime;
  },
}));

function Progress(): React.ReactNode {
  const { machine } = useBoot({ memory: 128 * 1024 * 1024 });
  if (!machine) return <p>no machine</p>;
  const { phase, image } = machine.detail;
  return <progress data-phase={phase} data-status={machine.status} value={image.bytesFetched} max={image.bytesTotal ?? 1} />;
}

describe("useBoot", () => {
  it("creates and starts one live runtime under StrictMode, follows the machine phase, shuts down on unmount", () => {
    created.length = 0;
    const { unmount } = render(
      <StrictMode>
        <Progress />
      </StrictMode>,
    );
    // StrictMode mounted twice: the first runtime is already shut down, the second is live.
    expect(created).toHaveLength(2);
    const [first, live] = created as [FakeRuntime, FakeRuntime];
    expect(first.shutdowns).toBe(1);
    expect(live.shutdowns).toBe(0);
    expect(live.machine.calls).toEqual(["start"]);

    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("data-status")).toBe("running");
    act(() => live.machine.commit({ detail: { ...machineDetail, phase: "fetching-image", image: { id: "alpine", bytesFetched: 5, bytesTotal: 11 } } }));
    expect(bar.getAttribute("data-phase")).toBe("fetching-image");
    expect(bar.getAttribute("value")).toBe("5");
    act(() => live.machine.commit({ detail: { ...machineDetail, phase: "ready" } }));
    expect(bar.getAttribute("data-phase")).toBe("ready");

    unmount();
    expect(live.shutdowns).toBe(1);
    expect(live.machine.listenerCount).toBe(0);
  });
});

describe("<InbashProvider>", () => {
  it("renders the fallback with runtime={null}, children with a runtime", () => {
    function Phase(): React.ReactNode {
      return <p>{useMachine().detail.phase}</p>;
    }
    const { rerender } = render(
      <InbashProvider runtime={null} fallback={<p>offline</p>}>
        <Phase />
      </InbashProvider>,
    );
    expect(screen.getByText("offline")).toBeTruthy();
    rerender(
      <InbashProvider runtime={new FakeRuntime()} fallback={<p>offline</p>}>
        <Phase />
      </InbashProvider>,
    );
    expect(screen.getByText("down")).toBeTruthy();
  });

  it("boots its own runtime when given options", () => {
    created.length = 0;
    function Phase(): React.ReactNode {
      return <p>{useMachine().status}</p>;
    }
    render(
      <InbashProvider options={{ storage: "memory" }} fallback={<p>booting</p>}>
        <Phase />
      </InbashProvider>,
    );
    expect(created).toHaveLength(1);
    expect(screen.getByText("running")).toBeTruthy();
  });
});
