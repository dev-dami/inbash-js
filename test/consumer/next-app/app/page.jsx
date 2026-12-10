"use client";
// Consumer smoke for Next (`pnpm smoke:next`): the bundler must follow `inbash`'s
// `new Worker(new URL("./v86.worker.js", import.meta.url))` and bundle the worker
// without circular chunks or Node built-ins. Nothing boots at build time.
import { useState } from "react";
import { Inbash } from "inbash";

export default function Page() {
  const [status, setStatus] = useState("idle");
  const start = async () => {
    setStatus("booting");
    try {
      await Inbash.boot();
      setStatus("ready");
    } catch (error) {
      setStatus(`failed: ${String(error)}`);
    }
  };
  return (
    <main>
      <button type="button" onClick={start}>
        boot
      </button>
      <p>{status}</p>
    </main>
  );
}
