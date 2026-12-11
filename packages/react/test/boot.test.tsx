import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootOptions } from "@dev-dami/inbash";
import { InbashProvider, useBoot, useMachine } from "../src/index.ts";
import { __resetRuntimes } from "../src/runtime.tsx";
import { FakeRuntime, machineDetail } from "./fake.ts";

// `create` is the one seam out of this package: it would boot v86. Everything else stays real.
const created: FakeRuntime[] = [];
let failNextBoot = false;
let gateNextShutdown: Promise<void> | undefined;
vi.mock("@dev-dami/inbash", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@dev-dami/inbash")>()),
  create: () => {
    const runtime = new FakeRuntime();
    // A machine already running rejects `start` with invalid-transition: a failed boot.
    if (failNextBoot) runtime.machine.commit({ status: "running" });
    failNextBoot = false;
    runtime.shutdownGate = gateNextShutdown;
    created.push(runtime);
    return runtime;
  },
}));

const GRACE = 1000;

beforeEach(() => {
  vi.useFakeTimers();
  created.length = 0;
  failNextBoot = false;
  gateNextShutdown = undefined;
});

afterEach(() => {
  // Unmount everything, then let every grace timer fire so no runtime leaks into the next test.
  cleanup();
  vi.runOnlyPendingTimers();
  __resetRuntimes();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Progress({ options = { memory: 128 * 1024 * 1024 } }: { readonly options?: BootOptions }): React.ReactNode {
  const { machine, error } = useBoot(options);
  if (error) return <p>boot failed</p>;
  if (!machine) return <p>no machine</p>;
  const { phase, image } = machine.detail;
  return <progress data-phase={phase} data-status={machine.status} value={image.bytesFetched} max={image.bytesTotal ?? 1} />;
}

describe("useBoot", () => {
  it("creates and starts exactly one runtime under StrictMode and follows the machine phase", () => {
    render(
      <StrictMode>
        <Progress />
      </StrictMode>,
    );
    expect(created).toHaveLength(1);
    const [live] = created as [FakeRuntime];
    expect(live.machine.calls).toEqual(["start"]);
    expect(live.shutdowns).toBe(0);

    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("data-status")).toBe("running");
    act(() => live.machine.commit({ detail: { ...machineDetail, phase: "fetching-image", image: { id: "alpine", bytesFetched: 5, bytesTotal: 11 } } }));
    expect(bar.getAttribute("data-phase")).toBe("fetching-image");
    expect(bar.getAttribute("value")).toBe("5");
    act(() => live.machine.commit({ detail: { ...machineDetail, phase: "ready" } }));
    expect(bar.getAttribute("data-phase")).toBe("ready");
  });

  it("shuts down after the grace delay on unmount, not before", () => {
    const { unmount } = render(<Progress />);
    const [live] = created as [FakeRuntime];
    unmount();
    expect(live.machine.listenerCount).toBe(0);
    vi.advanceTimersByTime(GRACE - 1);
    expect(live.shutdowns).toBe(0);
    vi.advanceTimersByTime(1);
    expect(live.shutdowns).toBe(1);
  });

  it("reuses the same runtime when remounted within the grace delay", () => {
    render(<Progress />).unmount();
    vi.advanceTimersByTime(GRACE / 2);
    render(<Progress />);
    vi.advanceTimersByTime(GRACE * 2);
    expect(created).toHaveLength(1);
    expect(created[0]?.shutdowns).toBe(0);
    expect(created[0]?.machine.calls).toEqual(["start"]);
  });

  it("boots a fresh runtime when remounted after the grace delay", () => {
    render(<Progress />).unmount();
    vi.advanceTimersByTime(GRACE);
    render(<Progress />);
    expect(created).toHaveLength(2);
    expect(created[0]?.shutdowns).toBe(1);
  });

  it("evicts a runtime whose boot rejected, so the next mount retries", async () => {
    failNextBoot = true;
    const first = render(<Progress />);
    await act(async () => {});
    expect(screen.getByText("boot failed")).toBeTruthy();
    // A new mount retries at once, even while the failed holder is still mounted.
    render(<Progress />);
    expect(created).toHaveLength(2);
    expect(created[1]?.machine.calls).toEqual(["start"]);
    first.unmount();
    vi.advanceTimersByTime(GRACE);
    expect(created[0]?.shutdowns).toBe(1);
    expect(created[1]?.shutdowns).toBe(0);
  });

  it("shares one runtime between components with the same scope, separate ones per scope", () => {
    const { unmount } = render(
      <>
        <Progress options={{ scope: "a" }} />
        <Progress options={{ scope: "a" }} />
        <Progress options={{ scope: "b" }} />
      </>,
    );
    expect(created).toHaveLength(2);
    expect(created[0]?.machine.calls).toEqual(["start"]);
    unmount();
    vi.advanceTimersByTime(GRACE);
    expect(created.map((r) => r.shutdowns)).toEqual([1, 1]);
  });

  it("keeps the shared runtime while any holder is mounted", () => {
    function Two({ both }: { readonly both: boolean }): React.ReactNode {
      return (
        <>
          <Progress />
          {both ? <Progress /> : null}
        </>
      );
    }
    const { rerender } = render(<Two both />);
    rerender(<Two both={false} />);
    vi.advanceTimersByTime(GRACE * 2);
    expect(created).toHaveLength(1);
    expect(created[0]?.shutdowns).toBe(0);
  });
});

describe("shutdown handoff", () => {
  it("starts a re-acquired scope's boot only after the previous shutdown settles", async () => {
    let finish!: () => void;
    gateNextShutdown = new Promise<void>((resolve) => (finish = resolve));
    render(<Progress />).unmount();
    vi.advanceTimersByTime(GRACE);
    expect(created[0]?.shutdowns).toBe(1);
    gateNextShutdown = undefined;
    render(<Progress />);
    expect(created).toHaveLength(2);
    await act(async () => {});
    expect(created[1]?.machine.calls).toEqual([]);
    finish();
    await act(async () => {});
    expect(created[1]?.machine.calls).toEqual(["start"]);
  });

  it("a second holder acquiring mid-shutdown and a third arriving while its boot waits share one new runtime", async () => {
    let finish!: () => void;
    gateNextShutdown = new Promise<void>((resolve) => (finish = resolve));
    render(<Progress />).unmount();
    vi.advanceTimersByTime(GRACE);
    expect(created[0]?.shutdowns).toBe(1);
    gateNextShutdown = undefined;
    const second = render(<Progress />);
    await act(async () => {});
    const third = render(<Progress />);
    await act(async () => {});
    // Exactly one successor, still waiting on the old shutdown.
    expect(created).toHaveLength(2);
    expect(created[1]?.machine.calls).toEqual([]);
    finish();
    await act(async () => {});
    expect(created[1]?.machine.calls).toEqual(["start"]);
    expect(created).toHaveLength(2);
    expect(created[0]?.machine.calls).toEqual(["start"]);
    // The successor stays alive while either holder remains.
    second.unmount();
    vi.advanceTimersByTime(GRACE * 2);
    expect(created[1]?.shutdowns).toBe(0);
    third.unmount();
    vi.advanceTimersByTime(GRACE);
    expect(created[1]?.shutdowns).toBe(1);
  });

  it("still boots after a shutdown that rejects, and reports the failure", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    gateNextShutdown = Promise.reject(new Error("shutdown boom"));
    render(<Progress />).unmount();
    vi.advanceTimersByTime(GRACE);
    gateNextShutdown = undefined;
    render(<Progress />);
    await act(async () => {});
    expect(created[1]?.machine.calls).toEqual(["start"]);
    expect(report).toHaveBeenCalled();
  });

  it("drops the entry once shutdown settles, so a later mount boots at once", async () => {
    render(<Progress />).unmount();
    vi.advanceTimersByTime(GRACE);
    await act(async () => {});
    render(<Progress />);
    expect(created).toHaveLength(2);
    expect(created[1]?.machine.calls).toEqual(["start"]);
  });
});

describe("option mismatch", () => {
  it("warns once in dev when a scope is acquired with different options; first holder wins", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(
      <>
        <Progress options={{ scope: "w", memory: 1 }} />
        <Progress options={{ scope: "w", memory: 2 }} />
        <Progress options={{ scope: "w", memory: 1 }} />
      </>,
    );
    expect(created).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('"w"');
  });

  it("does not warn when NODE_ENV is production", () => {
    vi.stubEnv("NODE_ENV", "production");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(
      <>
        <Progress options={{ scope: "p", memory: 1 }} />
        <Progress options={{ scope: "p", memory: 2 }} />
      </>,
    );
    expect(created).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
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
    expect(created).toHaveLength(0);
  });

  it("boots its own runtime when given options", () => {
    function Phase(): React.ReactNode {
      return <p>{useMachine().status}</p>;
    }
    render(
      <StrictMode>
        <InbashProvider options={{ storage: "memory" }} fallback={<p>booting</p>}>
          <Phase />
        </InbashProvider>
      </StrictMode>,
    );
    expect(created).toHaveLength(1);
    expect(screen.getByText("running")).toBeTruthy();
  });
});
