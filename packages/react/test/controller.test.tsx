import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ControllerVerbs, useController } from "../src/index.ts";
import { fakeController, processDetail } from "./fake.ts";

describe("useController", () => {
  it("re-renders only when the snapshot rev changes", () => {
    const proc = fakeController("process", processDetail);
    let renders = 0;
    function Probe(): React.ReactNode {
      renders += 1;
      const snapshot = useController(proc);
      return <span data-testid="status">{`${snapshot.status}@${snapshot.rev}`}</span>;
    }
    render(<Probe />);
    expect(screen.getByTestId("status").textContent).toBe("idle@1");
    const afterMount = renders;

    act(() => proc.notifyUnchanged());
    act(() => proc.notifyUnchanged());
    expect(renders).toBe(afterMount);

    act(() => proc.commit({ status: "running" }));
    expect(renders).toBe(afterMount + 1);
    expect(screen.getByTestId("status").textContent).toBe("running@2");
  });

  it("unsubscribes on unmount", () => {
    const proc = fakeController("process", processDetail);
    function Probe(): React.ReactNode {
      return useController(proc).status;
    }
    const { unmount } = render(<Probe />);
    expect(proc.listenerCount).toBe(1);
    unmount();
    expect(proc.listenerCount).toBe(0);
  });
});

describe("<ControllerVerbs>", () => {
  function buttons(): Record<string, boolean> {
    return Object.fromEntries(
      screen.getAllByRole("button").map((b) => [b.getAttribute("data-verb") ?? "", b.getAttribute("aria-disabled") !== "true"]),
    );
  }

  it("enables exactly the verbs that caps allow and TRANSITIONS permit now", () => {
    const job = fakeController("job", {
      schedule: "*/5 * * * *",
      nextRun: null,
      lastRun: null,
      retries: 0,
      catchUp: false,
      activeRun: null,
      missed: 0,
      skipped: 0,
    }, { status: "running", caps: { pause: false } });
    render(<ControllerVerbs controller={job} />);
    // pause is unsupported (caps false): not rendered. running permits pause and cancel.
    expect(buttons()).toEqual({ start: false, resume: false, cancel: true });
    const group = screen.getByRole("group");
    expect(group.getAttribute("data-kind")).toBe("job");
    expect(group.getAttribute("data-status")).toBe("running");
  });

  it("calls the verb on click and follows the new status", async () => {
    const proc = fakeController("process", processDetail);
    render(<ControllerVerbs controller={proc} />);
    expect(buttons()).toEqual({ start: true, pause: false, resume: false, cancel: true });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start" }));
    });
    expect(buttons()).toEqual({ start: false, pause: true, resume: false, cancel: true });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    });
    expect(screen.getByRole("group").getAttribute("data-status")).toBe("paused");
    expect(buttons()).toEqual({ start: false, pause: false, resume: true, cancel: true });
  });

  it("names buttons by verb, puts the kind's semantics in the description", () => {
    const proc = fakeController("process", processDetail, { status: "running" });
    render(<ControllerVerbs controller={proc} />);
    const pause = screen.getByRole("button", { name: "Pause" });
    expect(pause.getAttribute("title")).toBe("SIGSTOP");
  });

  it("keeps keyboard focus on a button its verb just made unavailable, and ignores clicks on it", async () => {
    const proc = fakeController("process", processDetail, { status: "running" });
    render(<ControllerVerbs controller={proc} />);
    const pause = screen.getByRole("button", { name: "Pause" });
    pause.focus();
    await act(async () => {
      fireEvent.click(pause);
    });
    expect(pause.getAttribute("aria-disabled")).toBe("true");
    expect(pause.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(pause);

    await act(async () => {
      fireEvent.click(pause);
    });
    expect(proc.calls).toEqual(["pause"]);
  });

  describe("verb errors", () => {
    // Node's process, typed locally: this package has no @types/node.
    const process = (globalThis as unknown as { process: { on(e: "unhandledRejection", f: (r: unknown) => void): void; off(e: "unhandledRejection", f: (r: unknown) => void): void } }).process;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    afterEach(() => {
      process.off("unhandledRejection", onUnhandled);
      unhandled.length = 0;
      vi.unstubAllGlobals();
    });

    async function raceToInvalid(proc: ReturnType<typeof fakeController<"process">>): Promise<void> {
      // Stands in for a race: the controller moved between render and click, so the verb rejects.
      proc.rejectNext = true;
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Start" }));
        await Promise.resolve();
      });
    }

    it("hands a rejected verb to onError", async () => {
      process.on("unhandledRejection", onUnhandled);
      const proc = fakeController("process", processDetail);
      const onError = vi.fn();
      render(<ControllerVerbs controller={proc} onError={onError} />);
      await raceToInvalid(proc);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: "invalid-transition" });
      expect(unhandled).toEqual([]);
    });

    it("reports a rejected verb through reportError when there is no onError", async () => {
      process.on("unhandledRejection", onUnhandled);
      const reportError = vi.fn();
      vi.stubGlobal("reportError", reportError);
      const proc = fakeController("process", processDetail);
      render(<ControllerVerbs controller={proc} />);
      await raceToInvalid(proc);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(reportError).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    });
  });
});
