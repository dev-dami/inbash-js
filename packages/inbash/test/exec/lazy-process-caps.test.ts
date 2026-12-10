import { describe, expect, it } from "vitest";
import { lazyProcessCaps, V86_CAPS, type Capabilities } from "../../src/kernel/adapter.ts";

describe("lazyProcessCaps", () => {
  it("is most restrictive until the machine reports caps, then follows them at read time", () => {
    let current: Capabilities | null = null;
    const caps = lazyProcessCaps(() => current);
    expect(caps.pause).toBe(false);
    expect(caps.resume).toBe(false);
    expect(caps.cancel).toBe("SIGTERM-then-SIGKILL");
    current = V86_CAPS;
    expect(caps.pause).toBe("SIGSTOP");
    expect(caps.resume).toBe("SIGCONT");
    current = { ...V86_CAPS, signals: false };
    expect(caps.pause).toBe(false);
  });
});
