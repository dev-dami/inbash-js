// Agent runs start in their private $TMPDIR, not the shared /tmp. The guest agent decides
// (images/alpine/inbashd); the real-guest behaviour needs an image built from it, so this
// pins the launch line. An explicit `cwd` still wins: render() puts `cd` first in cmd.sh.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { render, sh, withOptions } from "../../src/core/command.ts";

const inbashd = readFileSync(new URL("../../../../images/alpine/inbashd", import.meta.url), "utf8");

describe("agent run default cwd", () => {
  it("the agent launch line cds into the run's private TMPDIR, after exporting it", () => {
    const line = inbashd.split("\n").find((l) => l.includes("exec su -s /bin/sh")) ?? "";
    expect(line).not.toContain("cd /tmp");
    expect(line.indexOf("export TMPDIR=")).toBeGreaterThan(-1);
    expect(line.indexOf('cd \\"\\$TMPDIR\\"')).toBeGreaterThan(line.indexOf("export TMPDIR="));
  });

  it("an explicit cwd is the first line of the rendered command, so it overrides the default", () => {
    expect(render(withOptions(sh`pwd`, { cwd: "/data" })).split("\n")[0]).toBe("cd -- '/data' || exit");
  });
});
