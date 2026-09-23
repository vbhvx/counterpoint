import { useState } from "react";
import { api } from "../api";
import { useAuth, type UserInfo } from "../auth";
import { navigate } from "../nav";
import { Field, SIM_NOTE, useAction, useLoad } from "../ui";

interface CheckItem {
  key: string;
  label: string;
  done: boolean;
  href: string;
}

export function OnboardingPage() {
  const { user, setUser } = useAuth();
  const u = user!;
  const [view, setView] = useState(Math.min(u.onboarding.step, 4));
  const a = useAction();
  const [p, setP] = useState({ name: u.name, organization: u.organization, role: u.role });
  const [pref, setPref] = useState({ theme: u.theme, defaultMarket: u.defaultMarket, notifyOrders: u.notifyOrders, notifyProduct: u.notifyProduct });
  const [w, setW] = useState({ workspaceName: u.workspaceName || "My desk", region: u.region || "eu-west", environment: u.environment || "sandbox" });
  const { data: list } = useLoad(() => api<{ items: CheckItem[] }>("GET", "/v1/user/checklist"), [view]);
  const save = (step: number, body: object) =>
    a.run(async () => {
      const r = await api<{ user: UserInfo }>("POST", `/v1/user/onboarding/${step}`, body);
      setUser(r.user);
      setView(step + 1);
    });
  const reached = u.onboarding.step;
  const finish = () =>
    a.run(async () => {
      const r = await api<{ user: UserInfo }>("POST", "/v1/user/onboarding/finish", {});
      setUser(r.user);
      navigate("/dashboard", true);
    });
  const steps = ["Profile", "Preferences", "Initial setup", "Launch checklist"];
  return (
    <div className="page narrow">
      <h1>Set up your desk</h1>
      <p className="hint">{SIM_NOTE}</p>
      <ol className="steps" aria-label="Onboarding steps">
        {steps.map((s, i) => (
          <li key={s} className={view === i + 1 ? "on" : i + 1 < reached ? "done" : ""}>
            <button type="button" disabled={i + 1 > reached} onClick={() => setView(i + 1)}>
              {i + 1}. {s}
            </button>
          </li>
        ))}
      </ol>
      {view === 1 && (
        <form onSubmit={(e) => (e.preventDefault(), save(1, { ...p, name: p.name.trim() }))}>
          <h2>Profile</h2>
          <Field label="Name">
            <input required value={p.name} maxLength={60} onChange={(e) => setP({ ...p, name: e.target.value })} />
          </Field>
          <Field label="Organization">
            <input value={p.organization} maxLength={80} onChange={(e) => setP({ ...p, organization: e.target.value })} />
          </Field>
          <Field label="Role">
            <input value={p.role} maxLength={60} onChange={(e) => setP({ ...p, role: e.target.value })} placeholder="trader, quant, student…" />
          </Field>
          <button className="go buy" disabled={a.busy}>Continue</button>
        </form>
      )}
      {view === 2 && (
        <form onSubmit={(e) => (e.preventDefault(), save(2, pref))}>
          <h2>Preferences</h2>
          <Field label="Theme">
            <select value={pref.theme} onChange={(e) => setPref({ ...pref, theme: e.target.value as UserInfo["theme"] })}>
              <option value="system">Match my device</option>
              <option value="dark">Dark</option>
              <option value="light">Light</option>
            </select>
          </Field>
          <Field label="Default market">
            <select value={pref.defaultMarket} onChange={(e) => setPref({ ...pref, defaultMarket: e.target.value })}>
              <option>SIM-CRD</option>
              <option>ORB-CRD</option>
            </select>
          </Field>
          <label className="check">
            <input type="checkbox" checked={pref.notifyOrders} onChange={(e) => setPref({ ...pref, notifyOrders: e.target.checked })} /> Notify me about order fills
          </label>
          <label className="check">
            <input type="checkbox" checked={pref.notifyProduct} onChange={(e) => setPref({ ...pref, notifyProduct: e.target.checked })} /> Product news by email (never sent in this build)
          </label>
          <button className="go buy" disabled={a.busy}>Continue</button>
        </form>
      )}
      {view === 3 && (
        <form onSubmit={(e) => (e.preventDefault(), save(3, w))}>
          <h2>Initial setup</h2>
          <p className="hint">This creates your simulated trading account and credits it with 100,000 CRD, 100 SIM and 5,000 ORB. The name cannot be changed afterwards because the account is part of the exchange log.</p>
          <Field label="Desk name" hint="Letters, digits, space, . _ -">
            <input required value={w.workspaceName} maxLength={40} disabled={!!u.accountId} onChange={(e) => setW({ ...w, workspaceName: e.target.value })} />
          </Field>
          <Field label="Region (label only)">
            <select value={w.region} onChange={(e) => setW({ ...w, region: e.target.value })}>
              <option value="eu-west">eu-west</option>
              <option value="us-east">us-east</option>
              <option value="ap-south">ap-south</option>
            </select>
          </Field>
          <Field label="Environment">
            <select value={w.environment} onChange={(e) => setW({ ...w, environment: e.target.value })}>
              <option value="sandbox">sandbox</option>
              <option value="paper-contest">paper contest</option>
            </select>
          </Field>
          <button className="go buy" disabled={a.busy}>{u.accountId ? "Continue" : "Create my desk"}</button>
        </form>
      )}
      {view === 4 && (
        <div>
          <h2>Launch checklist</h2>
          <p className="hint">The pages unlock when you finish. You can complete the open items from the dashboard.</p>
          <ul className="checklist">
            {(list?.items ?? []).map((i) => (
              <li key={i.key} className={i.done ? "done" : ""}>
                <span aria-hidden="true">{i.done ? "✓" : "○"}</span> {i.label}
              </li>
            ))}
          </ul>
          <button className="go buy" onClick={finish} disabled={a.busy}>Finish onboarding</button>
        </div>
      )}
      {a.note}
    </div>
  );
}
