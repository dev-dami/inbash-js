// The conformance kit against real v86 + inbashd (images/alpine/dist). One boot per
// capability group; suites whose V86_CAPS flag is false are reported as skipped.
import { afterAll, beforeAll, describe, it } from "vitest";
import { v86Adapter } from "../../../src/kernel/v86-adapter.ts";
import { runConformance } from "../../../src/testing/index.ts";
import { distImage, MEMORY } from "../helpers.ts";

runConformance(() => v86Adapter(), {
  test: { describe, it, beforeAll, afterAll, skip: describe.skip },
  boot: () => ({ image: distImage(), memoryBytes: MEMORY, network: { mode: "gateway" } }),
});
