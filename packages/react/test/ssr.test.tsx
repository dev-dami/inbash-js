// @vitest-environment node
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

describe("server rendering", () => {
  it("imports with no window and renders the provider fallback with no runtime", async () => {
    expect(typeof globalThis.window).toBe("undefined");
    const { EventLog, InbashProvider, useMachine } = await import("../src/index.ts");
    function Phase(): React.ReactNode {
      return <p>{useMachine().detail.phase}</p>;
    }
    expect(renderToString(<InbashProvider runtime={null} fallback={<p>offline</p>}><Phase /><EventLog /></InbashProvider>)).toBe("<p>offline</p>");
    // Booting provider: the boot effect never runs on the server, so the fallback renders.
    expect(renderToString(<InbashProvider options={{}} fallback={<p>booting</p>}><Phase /></InbashProvider>)).toBe("<p>booting</p>");
  });
});
