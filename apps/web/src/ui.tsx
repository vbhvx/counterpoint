import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ApiError } from "./api";
import { navigate } from "./nav";

export const errMsg = (e: unknown): string => (e instanceof ApiError ? e.message : "Could not reach the server.");
export const fmtDate = (s: string | Date): string => new Date(s).toLocaleString();

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label>
      {label}
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  return (
    <a
      href={to}
      className={className}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        navigate(to);
      }}
    >
      {children}
    </a>
  );
}

/** Load data once and on demand. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []): { data: T | null; err: string | null; reload: () => void; loading: boolean } {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    setLoading(true);
    fn()
      .then((d) => live && (setData(d), setErr(null)))
      .catch((e) => live && setErr(errMsg(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n, ...deps]);
  return { data, err, loading, reload: useCallback(() => setN((x) => x + 1), []) };
}

/** Run an action with busy and message state. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (fn: () => Promise<string | void>) => {
    setBusy(true);
    setMsg(null);
    try {
      const t = await fn();
      if (t) setMsg({ ok: true, text: t });
      return true;
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };
  const note = msg && (
    <p className={msg.ok ? "ok" : "err"} role={msg.ok ? "status" : "alert"}>
      {msg.text}
    </p>
  );
  return { busy, run, note, setMsg };
}

export function Meter({ label, used, limit }: { label: string; used: number; limit: number }) {
  const pct = Math.min(100, Math.round((used / Math.max(1, limit)) * 100));
  return (
    <div className="meter">
      <div>
        <span>{label}</span>
        <b>
          {used} / {limit}
        </b>
      </div>
      <div className="track" role="progressbar" aria-valuenow={used} aria-valuemin={0} aria-valuemax={limit} aria-label={label}>
        <i style={{ width: `${pct}%` }} className={pct >= 100 ? "full" : ""} />
      </div>
    </div>
  );
}

export const SIM_NOTE = "Simulation only: balances, orders, and billing here are invented. No real money, custody, or trading.";
