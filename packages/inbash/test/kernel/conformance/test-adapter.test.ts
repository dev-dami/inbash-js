// The conformance kit against testAdapter with every capability true. Checks the kit's
// plumbing and the KernelAdapter contract on the double; real behaviour is v86.test.ts.
import { afterAll, beforeAll, describe, it } from "vitest";
import { conformanceScripts, FULL_CAPS, runConformance, testAdapter, TEST_BOOT } from "../../../src/testing/index.ts";

runConformance(
  () => {
    const adapter = testAdapter(FULL_CAPS);
    for (const { command, response } of conformanceScripts()) adapter.script(command, response);
    return adapter;
  },
  { test: { describe, it, beforeAll, afterAll, skip: describe.skip }, boot: () => TEST_BOOT },
);
