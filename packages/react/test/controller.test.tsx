import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ControllerVerbs, useController } from "../src/index.ts";
import { fakeController, processDetail } from "./fake.ts";

describe("useController", () => {
  it("re-renders only when the snapshot rev changes", () => {
    const proc = fakeController("process", processDetail);
    proc.freshObjects = true; // a sloppy controller: new object per inspect, same rev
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
      screen.getAllByRole("button").map((b) => [b.getAttribute("data-verb") ?? "", !(b as HTMLButtonElement).disabled]),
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
      fireEvent.click(screen.getByRole("button", { name: /spawn/i }));
    });
    expect(buttons()).toEqual({ start: false, pause: true, resume: false, cancel: true });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /SIGSTOP/ }));
    });
    expect(screen.getByRole("group").getAttribute("data-status")).toBe("paused");
    expect(buttons()).toEqual({ start: false, pause: false, resume: true, cancel: true });
  });
});
