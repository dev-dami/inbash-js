import { act, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import { EventLog, InbashProvider, ProcessOutput, useEvents } from "../src/index.ts";
import { fakeController, FakeRuntime, processDetail } from "./fake.ts";

const seqs = (): string[] => screen.getAllByRole("listitem").map((li) => li.getAttribute("data-seq") ?? "");

describe("useEvents", () => {
  it("replays events after `since`, then delivers live ones in order, once each (StrictMode)", () => {
    const runtime = new FakeRuntime();
    for (let i = 0; i < 3; i++) runtime.events.emit("process:1", "process.spawned", { pid: i });
    const seen: number[][] = [];
    function Probe(): React.ReactNode {
      const events = useEvents({ since: 1 });
      seen.push(events.map((e) => e.seq));
      return <EventLog since={1} />;
    }
    render(
      <StrictMode>
        <InbashProvider runtime={runtime}>
          <Probe />
        </InbashProvider>
      </StrictMode>,
    );
    expect(seqs()).toEqual(["2", "3"]);
    act(() => runtime.events.emit("job:a", "job.missed", { count: 2, firstAt: 0, lastAt: 1, ran: 0 }));
    act(() => runtime.events.emit("process:1", "process.signalled", { signal: "STOP" }));
    expect(seqs()).toEqual(["2", "3", "4", "5"]);
    expect(seen.at(-1)).toEqual([2, 3, 4, 5]);
    expect(screen.getAllByRole("listitem")[2]?.getAttribute("data-type")).toBe("job.missed");
  });

  it("applies the filter and stops listening on unmount", () => {
    const runtime = new FakeRuntime();
    const { unmount } = render(
      <InbashProvider runtime={runtime}>
        <EventLog filter={{ kind: "job" }} />
      </InbashProvider>,
    );
    act(() => {
      runtime.events.emit("process:1", "process.spawned", { pid: 1 });
      runtime.events.emit("job:a", "job.missed", { count: 1, firstAt: 0, lastAt: 0, ran: 1 });
    });
    expect(seqs()).toEqual(["2"]);
    unmount();
    expect(runtime.events.subscriberCount).toBe(0);
  });

  it("keeps only the newest `limit` events", () => {
    const runtime = new FakeRuntime();
    for (let i = 0; i < 5; i++) runtime.events.emit("process:1", "process.spawned", { pid: i });
    render(
      <InbashProvider runtime={runtime}>
        <EventLog limit={2} />
      </InbashProvider>,
    );
    expect(seqs()).toEqual(["4", "5"]);
    act(() => runtime.events.emit("process:1", "process.signalled", { signal: "STOP" }));
    expect(seqs()).toEqual(["5", "6"]);
  });

  it("resubscribes when the filter changes by value, not on a new object with the same value", () => {
    const runtime = new FakeRuntime();
    runtime.events.emit("process:1", "process.spawned", { pid: 1 });
    runtime.events.emit("job:a", "job.missed", { count: 1, firstAt: 0, lastAt: 0, ran: 1 });
    const subscribe = vi.spyOn(runtime.events, "subscribe");
    const { rerender } = render(
      <InbashProvider runtime={runtime}>
        <EventLog filter={{ kind: "job" }} />
      </InbashProvider>,
    );
    expect(seqs()).toEqual(["2"]);
    const afterMount = subscribe.mock.calls.length;
    rerender(
      <InbashProvider runtime={runtime}>
        <EventLog filter={{ kind: "job" }} />
      </InbashProvider>,
    );
    expect(subscribe.mock.calls.length).toBe(afterMount);
    rerender(
      <InbashProvider runtime={runtime}>
        <EventLog filter={{ kind: "process" }} />
      </InbashProvider>,
    );
    expect(subscribe.mock.calls.length).toBe(afterMount + 1);
    expect(runtime.events.subscriberCount).toBe(1);
    expect(seqs()).toEqual(["1"]);
    act(() => {
      runtime.events.emit("job:a", "job.missed", { count: 1, firstAt: 0, lastAt: 0, ran: 1 });
      runtime.events.emit("process:1", "process.signalled", { signal: "STOP" });
    });
    expect(seqs()).toEqual(["1", "4"]);
  });
});

describe("<ProcessOutput>", () => {
  it("streams one process's output with stderr marked", () => {
    const runtime = new FakeRuntime();
    const proc = fakeController("process", processDetail, { name: "7", status: "running" });
    render(
      <InbashProvider runtime={runtime}>
        <ProcessOutput exec={proc} />
      </InbashProvider>,
    );
    act(() => {
      runtime.events.emit("process:7", "process.output", { stream: "stdout", text: "hi\n", offset: 0 });
      runtime.events.emit("process:8", "process.output", { stream: "stdout", text: "other\n", offset: 0 });
      runtime.events.emit("process:7", "process.output", { stream: "stderr", text: "oops\n", offset: 0 });
    });
    const pre = screen.getByLabelText("process:7");
    expect(pre.getAttribute("data-status")).toBe("running");
    expect(pre.textContent).toBe("hi\noops\n");
    expect([...pre.querySelectorAll("span")].map((s) => s.getAttribute("data-stream"))).toEqual(["stdout", "stderr"]);
  });
});
