import type { LedgerLine } from "@/components/ledger";

/**
 * The ledger each docs page shows: in the right rail at 1280px and up, and
 * inline (via <PageLedger page="..." />) below that where the page places one.
 * Event types and payload fields follow core/events.ts.
 */
export interface PageLedgerSpec {
  title: string;
  lines?: LedgerLine[];
}

export const PAGE_LEDGERS: Record<string, PageLedgerSpec> = {
  "": {
    title: "ledger · first boot",
    lines: [
      { seq: 1, source: "machine:main", type: "controller.registered", data: "kind=machine parent=null" },
      { seq: 2, source: "machine:main", type: "controller.transition", data: "start  idle→running", to: "running" },
      { seq: 3, source: "machine:main", type: "machine.phase", data: "phase=fetching-image" },
      { seq: 4, source: "machine:main", type: "machine.phase", data: "phase=booting" },
      { seq: 5, source: "machine:main", type: "machine.phase", data: "phase=ready" },
      { seq: 6, source: "process:1", type: "process.spawned", data: "pid=201" },
      { seq: 7, source: "process:1", type: "process.exited", data: "exitCode=0 signal=null" },
    ],
  },
  exec: {
    title: "ledger · one process",
    lines: [
      { seq: 20, source: "process:7", type: "controller.registered", data: "kind=process parent=machine:main" },
      { seq: 21, source: "process:7", type: "controller.transition", data: "start  idle→running", to: "running" },
      { seq: 22, source: "process:7", type: "process.spawned", data: "pid=212" },
      { seq: 23, source: "process:7", type: "controller.transition", data: "pause  running→paused", to: "paused" },
      { seq: 24, source: "process:7", type: "controller.transition", data: "resume paused→running", to: "running" },
      { seq: 25, source: "process:7", type: "process.output", data: "stream=stdout offset=0" },
      { seq: 26, source: "process:7", type: "process.exited", data: "exitCode=0 signal=null" },
      { seq: 27, source: "process:7", type: "controller.transition", data: "exit   running→succeeded", to: "succeeded" },
    ],
  },
  cron: {
    title: "ledger · disarm, rearm",
    lines: [
      { seq: 80, source: "job:flight-search", type: "controller.transition", data: "pause  running→paused", to: "paused" },
      { seq: 81, source: "process:12", type: "controller.transition", data: "exit   running→succeeded", to: "succeeded" },
      { seq: 82, source: "job:flight-search", type: "job.skipped", data: "scheduledFor=09:05" },
      { seq: 83, source: "job:flight-search", type: "job.skipped", data: "scheduledFor=09:10" },
      { seq: 84, source: "job:flight-search", type: "controller.transition", data: "resume paused→running", to: "running" },
      { seq: 85, source: "job:flight-search", type: "job.fired", data: "run=process:13 reason=schedule" },
    ],
  },
  store: {
    title: "ledger · one namespace",
    lines: [
      { seq: 30, source: "store:flights", type: "controller.registered", data: "kind=store parent=machine:main" },
      { seq: 31, source: "store:flights", type: "store.opened", data: "ns=flights keys=0 bytes=0" },
      { seq: 32, source: "store:flights", type: "store.written", data: "key=LOS-LHR op=set rev=1" },
      { seq: 33, source: "store:flights", type: "store.written", data: "key=LOS-LHR op=set rev=2" },
      { seq: 34, source: "store:flights", type: "controller.transition", data: "pause  running→paused", to: "paused" },
      { seq: 35, source: "store:flights", type: "controller.transition", data: "resume paused→running", to: "running" },
      { seq: 36, source: "store:flights", type: "store.written", data: "key=LOS-LHR op=expire rev=3" },
    ],
  },
  fs: {
    title: "ledger · one write",
    lines: [
      { seq: 40, source: "fs", type: "fs.write", data: "path=/data/in.json size=1048576 sha256=9f2c…e41a" },
    ],
  },
  net: {
    title: "ledger · one request",
    lines: [
      { seq: 50, source: "request:r19", type: "controller.registered", data: "kind=request parent=machine:main" },
      { seq: 51, source: "request:r19", type: "controller.transition", data: "start  idle→running", to: "running" },
      { seq: 52, source: "request:r19", type: "request.sent", data: "GET api.example.com/fares" },
      { seq: 53, source: "request:r19", type: "request.progress", data: "phase=body bytes=48211" },
      { seq: 54, source: "request:r19", type: "request.response", data: "httpStatus=200 cache=miss" },
      { seq: 55, source: "request:r19", type: "controller.transition", data: "exit   running→succeeded", to: "succeeded" },
      { seq: 56, source: "request:r20", type: "request.blocked", data: "rule=allow: evil.example is not listed" },
    ],
  },
  controllers: { title: "ledger · cancel cascade" },
  "durable-cron": {
    title: "ledger · crash, reopen",
    lines: [
      { seq: 1, source: "job:flight-search", type: "job.recovered", data: "scheduledFor=08:55 outcome=retry" },
      { seq: 2, source: "job:flight-search", type: "job.fired", data: "run=process:1 attempt=2 reason=retry" },
      { seq: 3, source: "job:flight-search", type: "job.missed", data: "count=24 ran=1" },
      { seq: 4, source: "job:flight-search", type: "job.fired", data: "run=process:2 attempt=1 reason=catch-up" },
      { seq: 5, source: "job:nightly-export", type: "job.missed", data: "count=1 ran=0" },
      { seq: 6, source: "job:digest", type: "job.skipped", data: "scheduledFor=09:00" },
    ],
  },
  "browser-limits": {
    title: "ledger · a tab's storage",
    lines: [
      { seq: 1, source: "machine:main", type: "machine.phase", data: "phase=ready" },
      { seq: 2, source: "machine:main", type: "machine.storage", data: "persisted=false" },
      { seq: 3, source: "machine:main", type: "machine.storage", data: "persisted=true" },
      { seq: 4, source: "job:flight-search", type: "job.missed", data: "count=12 ran=1" },
      { seq: 5, source: "job:flight-search", type: "job.fired", data: "run=process:9 reason=catch-up" },
    ],
  },
};
