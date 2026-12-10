"use client";
import type { FlyauxRuntime } from "@/lib/runtime.ts";

/** "On this device": the Inbash side of Flyaux, styled as the docs' ledger. */
export function DevicePanel({ rt }: { rt: FlyauxRuntime }) {
  const machine = rt.boot.machine;
  return (
    <section className="device" aria-labelledby="device-h">
      <header className="device-head">
        <h2 id="device-h">On this device</h2>
        <span className="chip chip-idle">
          <i aria-hidden /> {machine ? machine.status : "not booted"}
        </span>
      </header>
      <p className="device-note">
        <b>Pending card {rt.card}.</b> {rt.reason}
      </p>

      <h3>§1 machine</h3>
      <dl className="kv">
        <dt>runtime</dt>
        <dd>{rt.boot.runtime ? "acquired" : "not requested · useBoot(null)"}</dd>
        <dt>phase</dt>
        <dd>{machine ? machine.detail.phase : "—"}</dd>
        <dt>image</dt>
        <dd>alpine i386 · sh, jq, sqlite3</dd>
      </dl>

      <h3>§2 cron</h3>
      <table className="ledger">
        <thead>
          <tr>
            <th>id</th>
            <th>schedule</th>
            <th>state</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>{rt.job.id}</td>
            <td>{rt.job.schedule}</td>
            <td>
              <span className="st-idle">{rt.jobState}</span>
            </td>
          </tr>
        </tbody>
      </table>
      <p className="mono-small">
        command <code>{rt.job.command}</code> · catchUp {String(rt.job.catchUp)} · not registered
      </p>

      <h3>§3 ledger</h3>
      <table className="ledger">
        <thead>
          <tr>
            <th>seq</th>
            <th>source</th>
            <th>type</th>
            <th>data</th>
          </tr>
        </thead>
        <tbody>
          {rt.events.length === 0 ? (
            <tr>
              <td colSpan={4} className="empty">
                0 events. The ledger fills when the machine boots.
              </td>
            </tr>
          ) : (
            rt.events.map((e) => (
              <tr key={e.seq}>
                <td>{String(e.seq).padStart(4, "0")}</td>
                <td>{e.source}</td>
                <td>{e.type}</td>
                <td>{JSON.stringify(e.data).slice(0, 48)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>

      <h3>§4 store · {`"flyaux"`}</h3>
      <table className="ledger">
        <thead>
          <tr>
            <th>key</th>
            <th>writer</th>
            <th>value</th>
          </tr>
        </thead>
        <tbody>
          {rt.keys.map((k) => (
            <tr key={k.key}>
              <td className="wrap">{k.key}</td>
              <td>{k.writer}</td>
              <td className="st-idle">not written</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
