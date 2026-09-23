import { useEffect, useState } from "react";
import { api } from "../api";
import type { Session } from "../main";
import { SignInPanel } from "./Account";

interface Tx {
  id: string;
  kind: string;
  ref: string;
  seq: number;
  ts: number;
  balanced: boolean;
  entries: Array<{ account: string; bucket: string | null; asset: string; amount: string }>;
}

export function LedgerPage({ session }: { session: Session }) {
  const [txs, setTxs] = useState<Tx[]>([]);
  const [before, setBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = async (cursor: string | null) => {
    setLoading(true);
    const r = await api<{ transactions: Tx[] }>("GET", `/v1/ledger?limit=40${cursor ? `&before=${cursor}` : ""}`).catch(() => ({ transactions: [] }));
    setTxs((p) => (cursor ? [...p, ...r.transactions] : r.transactions));
    setBefore(r.transactions.length === 40 ? r.transactions[r.transactions.length - 1]!.id : null);
    setLoading(false);
  };
  useEffect(() => {
    if (session.key) void load(null);
  }, [session.key]);
  if (!session.key) return <div className="page narrow"><SignInPanel session={session} /></div>;
  return (
    <div className="page">
      <h1>Ledger</h1>
      <p className="hint">
        Every balance change is a double-entry transaction. Each one sums to zero per asset: reserve moves funds from <em>available</em> to <em>reserved</em>, a trade
        moves reserved funds to the counterparty, a release returns them. Counterparties are masked.
      </p>
      <table className="num ledger">
        <thead>
          <tr>
            <th>Tx</th>
            <th>Kind</th>
            <th>Ref</th>
            <th>Account</th>
            <th>Bucket</th>
            <th>Asset</th>
            <th>Amount</th>
            <th>Sum</th>
          </tr>
        </thead>
        <tbody>
          {txs.map((t) =>
            t.entries.map((e, i) => (
              <tr key={`${t.id}-${i}`} className={i === 0 ? "first" : ""}>
                {i === 0 && (
                  <>
                    <td rowSpan={t.entries.length}>#{t.id}</td>
                    <td rowSpan={t.entries.length}>{t.kind}</td>
                    <td rowSpan={t.entries.length}>{t.ref}</td>
                  </>
                )}
                <td className={e.account === "you" ? "you" : ""}>{e.account}</td>
                <td>{e.bucket ?? "–"}</td>
                <td>{e.asset}</td>
                <td className={e.amount.startsWith("-") ? "sell" : "buy"}>{e.amount}</td>
                {i === 0 && <td rowSpan={t.entries.length}>{t.balanced ? "0 ✓" : "UNBALANCED"}</td>}
              </tr>
            )),
          )}
        </tbody>
      </table>
      {txs.length === 0 && !loading && <p className="empty">No ledger entries yet.</p>}
      {before && (
        <button type="button" className="go" onClick={() => load(before)} disabled={loading}>
          Load older transactions
        </button>
      )}
    </div>
  );
}
