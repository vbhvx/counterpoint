import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api";

interface Frame {
  seq: number;
  ts: number;
  command: string;
  bids: Array<[string, string]>;
  asks: Array<[string, string]>;
  trades: Array<{ id: string; price: string; quantity: string; takerSide: string }>;
}
interface Verify {
  seq: number;
  liveHash: string;
  fullReplayHash: string;
  snapshotReplayHash: string;
  snapshotSeq: number;
  equal: boolean;
  fullReplayMs: number;
  snapshotReplayMs: number;
  invariantViolations: number;
}

export function ReplayPage() {
  const [range, setRange] = useState<{ minSeq: number; maxSeq: number } | null>(null);
  const [symbol, setSymbol] = useState("SIM-CRD");
  const [from, setFrom] = useState(1);
  const [to, setTo] = useState(1);
  const [frames, setFrames] = useState<Frame[]>([]);
  const [i, setI] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [verify, setVerify] = useState<Verify | null>(null);
  const [verifying, setVerifying] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    api<{ minSeq: number; maxSeq: number }>("GET", "/v1/replay/range").then((r) => {
      setRange(r);
      setTo(r.maxSeq);
      setFrom(Math.max(1, r.maxSeq - 2000));
    });
  }, []);
  useEffect(() => {
    if (!playing) return;
    timer.current = window.setInterval(() => setI((x) => (x + 1 < frames.length ? x + 1 : (setPlaying(false), x))), 120);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [playing, frames.length]);

  const load = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      const r = await api<{ frames: Frame[] }>("GET", `/v1/replay/frames?symbol=${symbol}&fromSeq=${from}&toSeq=${to}&depth=10&maxFrames=2000`);
      setFrames(r.frames);
      setI(0);
    } catch (e2) {
      setErr(e2 instanceof ApiError ? `${e2.code}: ${e2.message}` : "failed");
    }
  };
  const runVerify = async () => {
    setVerifying(true);
    try {
      setVerify(await api<Verify>("POST", "/v1/replay/verify"));
    } catch (e2) {
      setErr(e2 instanceof ApiError ? `${e2.code}: ${e2.message}` : "failed");
    } finally {
      setVerifying(false);
    }
  };
  const f = frames[i];
  return (
    <div className="page">
      <h1>Session replay</h1>
      <p className="hint">
        The ordered command log is the source of truth. Pick a window of the log: the server rebuilds the exchange just before it (snapshot + replay), then steps through
        each command. Log holds seq {range ? `${range.minSeq} to ${range.maxSeq}` : "…"}.
      </p>
      <form className="replay-form" onSubmit={load}>
        <label>
          Market
          <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
            <option>SIM-CRD</option>
            <option>ORB-CRD</option>
          </select>
        </label>
        <label>
          From seq
          <input type="number" min={1} value={from} onChange={(e) => setFrom(Number(e.target.value))} />
        </label>
        <label>
          To seq
          <input type="number" min={1} value={to} onChange={(e) => setTo(Number(e.target.value))} />
        </label>
        <button className="go">Load session</button>
      </form>
      {err && <p className="err">{err}</p>}
      {frames.length > 0 && f && (
        <div className="replay">
          <div className="row">
            <button type="button" className="go" onClick={() => setPlaying((p) => !p)}>
              {playing ? "Pause" : "Play"}
            </button>
            <label className="grow">
              <span className="sr">Frame</span>
              <input type="range" min={0} max={frames.length - 1} value={i} onChange={(e) => setI(Number(e.target.value))} />
            </label>
            <span>
              frame {i + 1}/{frames.length} · seq {f.seq} · {f.command} · {new Date(f.ts).toLocaleTimeString()}
            </span>
          </div>
          <div className="replay-grid">
            <table className="num">
              <thead>
                <tr>
                  <th>Bid</th>
                  <th>Qty</th>
                </tr>
              </thead>
              <tbody>
                {f.bids.map(([p, q]) => (
                  <tr key={p} className="buy">
                    <td>{p}</td>
                    <td>{q}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <table className="num">
              <thead>
                <tr>
                  <th>Ask</th>
                  <th>Qty</th>
                </tr>
              </thead>
              <tbody>
                {f.asks.map(([p, q]) => (
                  <tr key={p} className="sell">
                    <td>{p}</td>
                    <td>{q}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div>
              <h2>Trades in this step</h2>
              {f.trades.length ? (
                f.trades.map((t) => (
                  <p key={t.id} className={t.takerSide}>
                    #{t.id} {t.quantity} @ {t.price}
                  </p>
                ))
              ) : (
                <p className="empty">none</p>
              )}
            </div>
          </div>
        </div>
      )}
      <h2>Determinism check</h2>
      <p className="hint">Rebuild the whole exchange from seq 0 and from the latest snapshot, and compare both state hashes with the live engine (INV-7).</p>
      <button type="button" className="go" onClick={runVerify} disabled={verifying}>
        {verifying ? "Replaying…" : "Verify replay hash"}
      </button>
      {verify && (
        <dl className="kv">
          <dt>Seq</dt>
          <dd>{verify.seq}</dd>
          <dt>Live hash</dt>
          <dd>
            <code>{verify.liveHash}</code>
          </dd>
          <dt>Full replay</dt>
          <dd>
            <code>{verify.fullReplayHash}</code> ({verify.fullReplayMs} ms)
          </dd>
          <dt>Snapshot {verify.snapshotSeq} + tail</dt>
          <dd>
            <code>{verify.snapshotReplayHash}</code> ({verify.snapshotReplayMs} ms)
          </dd>
          <dt>Result</dt>
          <dd className={verify.equal ? "ok" : "err"}>{verify.equal ? `identical · ${verify.invariantViolations} invariant violations` : "MISMATCH"}</dd>
        </dl>
      )}
    </div>
  );
}
