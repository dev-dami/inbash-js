/**
 * inbash: local-first compute runtime for agentic web applications.
 * Four primitives (exec, cron, store, net), one controller contract, one
 * runtime state, one ordered event stream, commands and ops as data.
 */
export { Inbash } from "./sdk/inbash.ts";
export { boot, create } from "./runtime/boot.ts";
export type { BootOptions, Runtime } from "./runtime/boot.ts";

export { sh, script, argv, toCommand, render, quote, canonical, describe, isCommand, withOptions, CommandError } from "./core/command.ts";
export type { Argv, Command, CommandInput, Env, Script, ScriptArg, ShArg } from "./core/command.ts";

export { TRANSITIONS, availableVerbs, isTerminal, ControllerError } from "./core/controller.ts";
export type {
  AnyController,
  AnySnapshot,
  CacheOutcome,
  Caps,
  CatchUp,
  Controller,
  ControllerId,
  DetailOf,
  JobDetail,
  Kind,
  Listener,
  MachineDetail,
  MachinePhase,
  ProcessDetail,
  RequestDetail,
  Semantics,
  SerializedError,
  Signal,
  Snapshot,
  Status,
  StoreDetail,
  TerminalStatus,
  Unsubscribe,
  Verb,
} from "./core/controller.ts";

export { matches } from "./core/events.ts";
export type { EventFilter, EventMap, EventStream, EventType, RuntimeEvent, RuntimeEventOf } from "./core/events.ts";
export type { RuntimeSnapshot, RuntimeState } from "./core/state.ts";
export { isOp, isEnvelope } from "./core/ops.ts";
export type { ExecSpec, JobSpec, Json, Op, OpEnvelope, OpName, OpResult, Origin, RequestSpec } from "./core/ops.ts";

export { ExecError } from "./runtime/process.ts";
export type { ExecController, ExecOptions, ExecResult, Process } from "./runtime/process.ts";
export { nextFires, catchUpCount, ScheduleError } from "./runtime/cron.ts";
export type { CronController, Job, JobInput, JobRow, ReportOptions, RunRow } from "./runtime/cron.ts";
export type { OutboxRow } from "./runtime/db/types.ts";
export { StoreError } from "./runtime/storage.ts";
export type { Entry, SetOptions, Store, StoreController } from "./runtime/storage.ts";
export { NetError } from "./runtime/network.ts";
export type { NetController, NetPolicy, NetResponse, NetResponseData, Request } from "./runtime/network.ts";

export { FsError } from "./runtime/fs.ts";
export type { FsApi, FsData, FsStat, FsWatchEvent } from "./runtime/fs.ts";

export { v86Driver, KernelError } from "./kernel/driver.ts";
export type { GuestNetwork, KernelDriver, KernelDriverFactory } from "./kernel/driver.ts";
export type { Guest } from "./kernel/guest.ts";
export { oneShotGuest } from "./kernel/adapter.ts";
export type { Capabilities, KernelAdapter } from "./kernel/adapter.ts";
export type { KernelAdapterFactory, KernelSource } from "./runtime/assemble/kernel.ts";
export type { ImageManifest, ImageSource } from "./rootfs/image.ts";
export type { SnapshotMode } from "./rootfs/snapshot.ts";
