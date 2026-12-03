import React, { useEffect, useRef, useState } from "react";

/**
 * The hero's picture of the product: one client's agent sessions as the
 * board shows them. Example data; the clocks tick in the browser (two
 * timers run at once, so agent time grows twice as fast as billed time,
 * which is the point). The server renders the starting values, so the page
 * looks the same before and after hydration.
 */
type Session = {
  repo: string;
  branch: string;
  agent: string;
  /** Seconds tracked when the page loads. */
  seconds: number;
  running: boolean;
  note: string;
};

const SESSIONS: Session[] = [
  { repo: "acme/web", branch: "feature/checkout", agent: "Claude Code", seconds: 4363, running: true, note: "running" },
  { repo: "acme/api", branch: "fix/rate-limit", agent: "Codex", seconds: 2829, running: true, note: "running" },
  { repo: "acme/web", branch: "chore/deps", agent: "Claude Code", seconds: 1915, running: false, note: "paused at last activity" },
];
/** Wall-clock time covered by at least one of them: what's billed. */
const BILLED_SECONDS = 5050;
const RATE = 150;

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (s: number) => `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
const money = (n: number) => `$${n.toFixed(2)}`;

const HeroDemo: React.FC = () => {
  const [elapsed, setElapsed] = useState(0);
  // False on the server and with reduced motion: nothing moves then.
  const [moving, setMoving] = useState(false);
  const [paused, setPaused] = useState(false);
  const figure = useRef<HTMLElement>(null);
  const pausedRef = useRef(false);
  const sync = useRef<() => void>(() => undefined);

  // The clocks tick only while the card is on screen, the tab is in front,
  // the visitor hasn't paused them and doesn't ask for reduced motion (read
  // live: turning it on mid-visit holds them), and pick up where they left
  // off: a tab opened in the background shows them ticking when it's looked at.
  useEffect(() => {
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    let onScreen = true;
    // performance.now(): a system clock change can't make the clocks jump back.
    let total = 0;
    let since: number | null = null;
    const update = () => {
      const tick = onScreen && document.visibilityState === "visible" && !pausedRef.current && !still?.matches;
      if (tick && since === null) since = performance.now();
      if (!tick && since !== null) {
        total += performance.now() - since;
        since = null;
      }
      setElapsed(Math.max(0, Math.floor((total + (since === null ? 0 : performance.now() - since)) / 1000)));
    };
    sync.current = update;
    const io =
      typeof IntersectionObserver === "function" && figure.current
        ? new IntersectionObserver((entries) => {
            // The newest entry: a quick leave-and-return arrives as one batch.
            onScreen = entries[entries.length - 1].isIntersecting;
            update();
          })
        : null;
    if (io && figure.current) io.observe(figure.current);
    const onMotion = () => {
      setMoving(!still?.matches);
      update();
    };
    document.addEventListener("visibilitychange", update);
    still?.addEventListener?.("change", onMotion);
    onMotion();
    const id = window.setInterval(update, 1000);
    return () => {
      window.clearInterval(id);
      io?.disconnect();
      document.removeEventListener("visibilitychange", update);
      still?.removeEventListener?.("change", onMotion);
    };
  }, []);

  const togglePause = () => {
    pausedRef.current = !pausedRef.current;
    setPaused(pausedRef.current);
    sync.current();
  };

  const running = SESSIONS.filter((s) => s.running).length;
  const agentSeconds = SESSIONS.reduce((sum, s) => sum + s.seconds, 0) + running * elapsed;
  // The running timers overlap, so the client pays for each second once.
  const billedSeconds = BILLED_SECONDS + elapsed;

  return (
    <div className="w-full max-w-xl">
      <figure
        ref={figure}
        role="img"
        aria-label="Example: three agent sessions for one client, two running at once and one paused at its last activity. Agent time grows twice as fast as billed time, because overlapping time is billed once."
        className="w-full rounded-lg border border-neon-purple/50 bg-black/60 shadow-neon font-mono text-sm backdrop-blur-sm"
      >
        <div className="flex items-center justify-between gap-4 border-b border-neon-purple/30 px-4 py-2 text-xs text-gray-400">
          <span>Acme Inc. · today</span>
          <span className="flex items-center gap-2 text-neon-green">
            <span
              className={`h-2 w-2 rounded-full bg-neon-green ${moving && !paused ? "motion-safe:animate-pulse" : ""}`}
              aria-hidden="true"
            />
            {running} running
          </span>
        </div>

        <ul className="divide-y divide-neon-purple/20">
          {SESSIONS.map((s) => (
            <li key={`${s.repo}:${s.branch}`} className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-gray-100">
                  {s.repo} <span className="text-gray-400">· {s.branch}</span>
                </p>
                <p className="mt-0.5 text-xs">
                  <span className="text-purple-400">{s.agent}</span>{" "}
                  <span className={s.running ? "text-neon-green" : "text-amber-300"}>· {s.note}</span>
                </p>
              </div>
              <span className={`shrink-0 tabular-nums text-base ${s.running ? "text-gray-100" : "text-gray-400"}`}>
                {clock(s.seconds + (s.running ? elapsed : 0))}
              </span>
            </li>
          ))}
        </ul>

        <dl className="grid grid-cols-3 gap-2 border-t border-neon-purple/30 px-4 py-3 text-xs">
          <div>
            <dt className="text-gray-400">Agent time</dt>
            <dd className="mt-1 tabular-nums text-base text-gray-100">{clock(agentSeconds)}</dd>
          </div>
          <div>
            <dt className="text-gray-400">Billed</dt>
            <dd className="mt-1 tabular-nums text-base text-neon-green">{clock(billedSeconds)}</dd>
          </div>
          <div className="text-right">
            <dt className="text-gray-400">At ${RATE}/h</dt>
            <dd className="mt-1 tabular-nums text-base text-gray-100">{money((billedSeconds / 3600) * RATE)}</dd>
          </div>
        </dl>
        <p className="px-4 pb-3 text-xs text-gray-400">Overlapping time is billed once, and the timesheet says so.</p>
      </figure>
      {/* Outside the figure (an image to screen readers), and only where
          the clocks move. */}
      <button
        type="button"
        onClick={togglePause}
        className={`mt-2 text-xs text-gray-400 underline underline-offset-4 hover:text-white ${moving ? "" : "invisible"}`}
      >
        {paused ? "Play the demo" : "Pause the demo"}
      </button>
    </div>
  );
};

export default HeroDemo;
