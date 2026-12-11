import Link from "next/link";
import { codeToHtml } from "shiki";
import { Ledger } from "@/components/ledger";
import { Mark, Status } from "@/components/mark";
import { inbashDark, inbashLight } from "@/lib/shiki-theme";

const SNIPPET = `import { Inbash, sh } from "@dev-dami/inbash";

const runtime = await Inbash.boot({
  storage: "persistent",
  memory: 128 * 1024 * 1024,
});

await runtime.exec("apk add curl jq sqlite");
const p = runtime.exec(sh\`jq -c \${filter} /data/f.json\`);
// SIGSTOP to the process group
await p.pause();
// SIGCONT
await p.resume();
const { stdout } = await p;

await runtime.cron.register({
  id: "flight-search",
  schedule: "*/5 * * * *",
  command: "node /app/search.js",
  catchUp: true,
});`;

const PRIMITIVES = [
  {
    name: "exec",
    kind: "process",
    href: "/docs/exec",
    body: "Run a command in a real i386 Alpine guest (v86). A plain string, an argv, or an sh`` template whose every hole is quoted. stdout and stderr stream back separately.",
    verbs: ["spawn", "SIGSTOP", "SIGCONT", "SIGTERM→KILL"],
  },
  {
    name: "cron",
    kind: "job",
    href: "/docs/cron",
    body: "Recurring runs with durable state in SQLite. No crond in the guest: the leader tab's scheduler is the only clock, and missed fires follow an explicit catchUp policy.",
    verbs: ["arm", "disarm", "rearm", "retire"],
  },
  {
    name: "store",
    kind: "store",
    href: "/docs/store",
    body: "Namespaced key-value data with TTL and revisions, in SQLite on OPFS (opfs-sahpool) in a dedicated worker. No COOP/COEP headers needed.",
    verbs: ["open", "freeze-writes", "thaw", "close"],
  },
  {
    name: "net",
    kind: "request",
    href: "/docs/net",
    body: "One gateway for app code and guest calls: an allowlist policy, coalesced GETs, a TTL cache. It is page JavaScript, so it cannot bypass CORS.",
    verbs: ["dispatch", "hold", "release", "abort"],
  },
] as const;

const LIMITS = [
  ["Nothing runs after the tab closes.", "A guaranteed schedule needs the server fallback, cron.export()."],
  ["Cold boot 8-11 s; browser reload restore 1.65 s.", "Restore from a raw snapshot of about 73 MB. Node clean restore takes 1.3-1.9 s. [observed, headless Chromium, this dev host]"],
  ["OPFS can be evicted.", "Chrome evicts whole origins; Safari's 7-day rule likely applies. [reported]"],
  ["A slow i386 machine.", "No raw or server sockets, no DHCP. jq and sqlite are baked into the image."],
] as const;

export default async function HomePage() {
  const code = await codeToHtml(SNIPPET, {
    lang: "ts",
    themes: { light: inbashLight, dark: inbashDark },
    defaultColor: false,
  });

  return (
    <div className="ib-home">
      <header className="ib-top">
        <Link href="/" className="ib-top-brand">
          <Mark />
        </Link>
        <nav className="ib-top-nav" aria-label="Primary">
          <Link href="/docs">docs</Link>
          <Link href="/docs/controllers">controllers</Link>
          <Link href="/docs/browser-limits">limits</Link>
        </nav>
      </header>

      <main>
        <section className="ib-hero">
          <div className="ib-hero-copy">
            <p className="ib-eyebrow">inbash · MIT · v0, in development</p>
            <h1>A local-first compute runtime for agentic web applications.</h1>
            <p className="ib-lede">
              Inbash runs a backend inside the user's tab: a real Linux machine, a durable cron, a SQLite store and a
              network gateway with policy. Each running thing is a controller with the same four verbs. Each change is
              one line in one ordered event stream.
            </p>
            <div className="ib-hero-links">
              <Link className="ib-btn" href="/docs/controllers">
                Read the controller contract
              </Link>
              <Link className="ib-link" href="/docs">
                Getting started →
              </Link>
            </div>
          </div>
          <div className="ib-hero-ledger">
            <Ledger title="event stream · job:digest" />
            <p className="ib-note">
              A cron job fires a process, the process is paused, the job is cancelled, and the cancel cascades. Event
              shapes from <code>core/events.ts</code>.
            </p>
            <div className="ib-legend" aria-label="The six statuses">
              <span className="ib-legend-label">status</span>
              {(["idle", "running", "paused", "succeeded", "failed", "cancelled"] as const).map((s) => (
                <Status key={s} s={s} />
              ))}
            </div>
          </div>
        </section>

        <section className="ib-section" aria-labelledby="prims">
          <h2 id="prims" className="ib-h2">
            <span className="ib-h2-num">§1</span> Four primitives, one contract
          </h2>
          <div className="ib-prims">
            {PRIMITIVES.map((p) => (
              <Link key={p.name} href={p.href} className="ib-prim">
                <div className="ib-prim-head">
                  <span className="ib-prim-name">{p.name}</span>
                  <span className="ib-prim-kind">{p.kind}:*</span>
                </div>
                <p>{p.body}</p>
                <dl className="ib-prim-verbs">
                  {(["start", "pause", "resume", "cancel"] as const).map((v, i) => (
                    <div key={v}>
                      <dt>{v}</dt>
                      <dd>{p.verbs[i]}</dd>
                    </div>
                  ))}
                </dl>
              </Link>
            ))}
          </div>
        </section>

        <section className="ib-section ib-split" aria-labelledby="code">
          <div>
            <h2 id="code" className="ib-h2">
              <span className="ib-h2-num">§2</span> Commands are data
            </h2>
            <p>
              A string becomes a script, an <code>sh``</code> template quotes every hole, and quoting happens once,
              right before the guest receives <code>RUN</code>. Every call is an op in a JSON envelope, logged before it
              runs, so the same funnel gives you audit, replay and follower tabs.
            </p>
            <p>
              A <code>Process</code> is thenable: <code>await</code> it for the result, or keep the controller and
              pause it.
            </p>
          </div>
          <div className="ib-code" dangerouslySetInnerHTML={{ __html: code }} />
        </section>

        <section className="ib-limits" aria-labelledby="limits">
          <h2 id="limits" className="ib-h2">
            <span className="ib-h2-num">§3</span> Honest limits
          </h2>
          <ul>
            {LIMITS.map(([head, body]) => (
              <li key={head}>
                <strong>{head}</strong> {body}
              </li>
            ))}
          </ul>
          <Link className="ib-link" href="/docs/browser-limits">
            All browser limits →
          </Link>
        </section>
      </main>

      <footer className="ib-foot">
        <Mark wordmark={false} />
        <span>MIT. These docs are written from ARCHITECTURE.md and the typed contract in packages/inbash/src.</span>
      </footer>
    </div>
  );
}
