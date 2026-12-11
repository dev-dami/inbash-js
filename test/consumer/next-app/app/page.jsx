"use client";
// Consumer smoke for Next (`pnpm smoke:next`): the bundler must follow `inbash`'s
// `new Worker(new URL("./v86.worker.js", import.meta.url))` and bundle the worker
// without circular chunks or Node built-ins, and the bundled worker must RUN
// (`next start` + Chromium). `probe` spawns the two prebuilt workers the way app
// code does (the same files, compiled by the same bundler) and reports in <p id="probe">:
// v86.worker answers a `halt` call with a "not booted" reply (so v86 loaded and its
// handler is live, no "window is not defined"), db.worker raises no error.
import { useEffect, useState } from "react";
import { Inbash } from "@dev-dami/inbash";

function probeV86() {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("../../../../packages/inbash/dist/v86.worker.js", import.meta.url), { type: "module" });
    const timer = setTimeout(() => reject(new Error("v86.worker: no reply in 20 s")), 20_000);
    w.onerror = (e) => reject(new Error(`v86.worker error: ${e.message}`));
    w.onmessage = (e) => {
      clearTimeout(timer);
      w.terminate();
      e.data?.t === "reply" ? resolve(`v86.worker reply ok=${e.data.ok}`) : reject(new Error(`v86.worker unexpected ${JSON.stringify(e.data)}`));
    };
    w.postMessage({ t: "call", id: 1, method: "halt" });
  });
}

function probeDb() {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("../../../../packages/inbash/dist/db.worker.js", import.meta.url), { type: "module" });
    w.onerror = (e) => reject(new Error(`db.worker error: ${e.message}`));
    setTimeout(() => {
      w.terminate();
      resolve("db.worker quiet");
    }, 2_000);
  });
}

export default function Page() {
  const [status, setStatus] = useState("idle");
  const [probe, setProbe] = useState("probing");
  useEffect(() => {
    Promise.all([probeV86(), probeDb()]).then(
      (r) => setProbe(`READY ${r.join("; ")}`),
      (e) => setProbe(`FAILED ${String(e)}`),
    );
  }, []);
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
      <p id="probe">{probe}</p>
    </main>
  );
}
