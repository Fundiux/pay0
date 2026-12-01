"use client";

import { useEffect, useState } from "react";
import { manageClientCommissionAgents, simulateClientCommissions, type CommissionAgent, type CommissionAgentAction, type CommissionBase, type CommissionSimulation } from "@/services/commissionAgents";

const field = "rounded-lg border border-white/10 bg-[#0b1220] px-3 py-1.5 text-sm text-slate-200";
const button = "rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-sm text-slate-200 disabled:opacity-50";

type Run = (input: CommissionAgentAction) => Promise<boolean>;

/** Shown only to who may manage them; the server rejects everyone else and the section stays hidden. */
export function ClientCommissionAgents({ clientId }: { clientId: string }) {
  const [agents, setAgents] = useState<CommissionAgent[] | null>(null);
  const [wantsAgent, setWantsAgent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [newName, setNewName] = useState("");
  const [picked, setPicked] = useState("");

  useEffect(() => {
    let alive = true;
    setAgents(null);
    setError("");
    setWantsAgent(false);
    manageClientCommissionAgents(clientId, { action: "GET" })
      .then((rows) => { if (alive) setAgents(rows); })
      .catch((err) => { if (alive && !String(err?.code || "").includes("permission-denied")) setError("No se pudieron cargar los comisionistas."); });
    return () => { alive = false; };
  }, [clientId]);

  const run: Run = async (input) => {
    setBusy(true);
    setError("");
    try {
      setAgents(await manageClientCommissionAgents(clientId, input));
      return true;
    } catch (err: any) {
      setError(err?.message || "No se pudo guardar el cambio.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!agents && !error) return null;
  const assigned = (agents || []).filter((agent) => agent.assigned);
  const available = (agents || []).filter((agent) => !agent.assigned);
  const hasAgent = assigned.length > 0 || wantsAgent;

  return (
    <section className="rounded-xl border border-white/10 bg-white/5 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Comisionistas</h2>
        <label className="flex items-center gap-2 text-sm text-slate-300">
          ¿Tiene comisionista?
          <select
            className={field}
            value={hasAgent ? "SI" : "NO"}
            disabled={busy || assigned.length > 0}
            onChange={(event) => setWantsAgent(event.target.value === "SI")}
          >
            <option value="NO">No</option>
            <option value="SI">Sí</option>
          </select>
        </label>
      </div>
      <p className="mt-1 text-sm text-slate-400">
        Información interna. Los comprobantes de pagos a las cuentas de un comisionista nunca se envían a los chats de los clientes.
        {assigned.length > 0 ? " Para cambiar a «No», retira primero a los comisionistas; sus cuentas seguirán protegidas." : ""}
      </p>
      {error ? <p className="mt-2 text-sm text-rose-300">{error}</p> : null}

      {hasAgent ? (
        <>
          {assigned.map((agent) => <AgentCard key={agent.agentId} agent={agent} busy={busy} run={run} />)}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {available.length > 0 ? (
              <>
                <select className={field} value={picked} onChange={(event) => setPicked(event.target.value)} aria-label="Comisionista ya registrado">
                  <option value="">Comisionista ya registrado...</option>
                  {available.map((agent) => <option key={agent.agentId} value={agent.agentId}>{agent.name}</option>)}
                </select>
                <span className="text-sm text-slate-500">o</span>
              </>
            ) : null}
            <input className={field} value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="Nombre del comisionista nuevo" />
            <button
              type="button"
              className={button}
              disabled={busy || newName.trim().length < 3}
              onClick={async () => { if (await run({ action: "SAVE_AGENT", name: newName })) setNewName(""); }}
            >
              Registrar
            </button>
          </div>
          {picked && available.some((agent) => agent.agentId === picked) ? (
            <AgentCard agent={available.find((agent) => agent.agentId === picked)!} busy={busy} run={run} />
          ) : null}
          {available.length > 0 && !picked ? <p className="mt-2 text-xs text-slate-500">Elige un comisionista de la lista para asignarlo a este cliente.</p> : null}
          {assigned.length > 0 ? <Simulation clientId={clientId} /> : null}
        </>
      ) : null}
    </section>
  );
}

const money = (value: number) => value.toLocaleString("es-MX", { style: "currency", currency: "MXN" });

/** Phase 1 of automatic commissions: only shows what would have been paid. Nothing is created, reserved or sent. */
function Simulation({ clientId }: { clientId: string }) {
  const [result, setResult] = useState<CommissionSimulation | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try { setResult(await simulateClientCommissions(clientId)); }
    catch (err: any) { setError(err?.message || "No se pudo calcular la simulación."); }
    finally { setLoading(false); }
  }

  return (
    <div className="mt-4 rounded-xl border border-white/10 bg-[#0b1220]/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-medium">Simulación de comisiones</div>
        <button type="button" className={button} disabled={loading} onClick={load}>{loading ? "Calculando..." : "Calcular simulación"}</button>
      </div>
      <p className="mt-1 text-xs text-slate-500">Solo muestra lo que se habría pagado con los pagos ya aplicados de este cliente. No crea dispersiones, no mueve saldos y no envía nada.</p>
      {error ? <p className="mt-2 text-sm text-rose-300">{error}</p> : null}
      {result ? (
        <div className="mt-3 text-sm">
          {result.payments.length === 0 ? <p className="text-slate-400">Este cliente no tiene pagos aplicados para simular.</p> : (
            <>
              <ul className="divide-y divide-white/10">
                {result.totals.map((row) => <li key={row.agentId} className="flex justify-between py-1.5"><span>{row.name} · total simulado</span><span className="font-medium">{money(row.commission)}</span></li>)}
              </ul>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-xs text-slate-300">
                  <thead className="text-slate-500"><tr><th className="py-1 pr-3">Fecha</th><th className="pr-3">Pago</th><th className="pr-3">Comisionista</th><th className="pr-3">Base</th><th className="pr-3">%</th><th>Comisión</th></tr></thead>
                  <tbody>
                    {result.payments.flatMap((payment, index) => payment.lines.map((line) => (
                      <tr key={`${index}-${line.agentId}`} className="border-t border-white/5">
                        <td className="py-1 pr-3">{payment.postedAt ? new Date(payment.postedAt).toLocaleDateString("es-MX") : "—"}</td>
                        <td className="pr-3">{payment.amount === null ? "—" : money(payment.amount)}</td>
                        <td className="pr-3">{line.name}</td>
                        <td className="pr-3">{line.base === "TOTAL" ? "Total" : "Subtotal"}{line.baseAmount !== undefined ? ` ${money(line.baseAmount)}` : ""}</td>
                        <td className="pr-3">{line.percent}</td>
                        <td>{line.commission !== undefined ? money(line.commission) : <span className="text-amber-200">Sin base registrada</span>}</td>
                      </tr>
                    )))}
                  </tbody>
                </table>
              </div>
              {result.truncated ? <p className="mt-2 text-xs text-amber-200">Solo se consideraron los primeros pagos del cliente.</p> : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function AgentCard({ agent, busy, run }: { agent: CommissionAgent; busy: boolean; run: Run }) {
  const [percent, setPercent] = useState(agent.assigned ? String(agent.assigned.percent) : "");
  const [base, setBase] = useState<CommissionBase | "">(agent.assigned?.base || "");
  const [adding, setAdding] = useState(false);
  const [type, setType] = useState<"CLABE" | "CARD">("CLABE");
  const [number, setNumber] = useState("");
  const [bankName, setBankName] = useState("");
  const [bankCode, setBankCode] = useState("");
  const [holder, setHolder] = useState("");

  async function addAccount() {
    const saved = await run({ action: "ADD_ACCOUNT", agentId: agent.agentId, instrumentType: type, instrumentNumber: number, bankName, bankCode: type === "CARD" ? bankCode : undefined, beneficiaryName: holder });
    if (!saved) return;
    setNumber(""); setBankName(""); setBankCode(""); setHolder(""); setAdding(false);
  }

  return (
    <div className="mt-3 rounded-xl border border-white/10 bg-[#0b1220]/60 p-3">
      <div className="font-medium">{agent.name}</div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input className={`${field} w-28`} type="number" min="0.01" max="100" step="0.01" value={percent} onChange={(event) => setPercent(event.target.value)} placeholder="%" aria-label="Porcentaje de comisión" />
        <span className="text-sm text-slate-400">% sobre</span>
        <select className={field} value={base} onChange={(event) => setBase(event.target.value as CommissionBase)} aria-label="Base de la comisión">
          <option value="">Elegir...</option>
          <option value="SUBTOTAL">Subtotal</option>
          <option value="TOTAL">Total</option>
        </select>
        <button type="button" className={button} disabled={busy || !percent || !base} onClick={() => run({ action: "ASSIGN", agentId: agent.agentId, percent: Number(percent), base: base as CommissionBase })}>
          {agent.assigned ? "Guardar acuerdo" : "Asignar a este cliente"}
        </button>
        {agent.assigned ? (
          <button type="button" className={button} disabled={busy} onClick={() => { if (window.confirm(`¿Retirar a ${agent.name} de este cliente? Sus cuentas seguirán protegidas.`)) void run({ action: "UNASSIGN", agentId: agent.agentId }); }}>
            Retirar
          </button>
        ) : null}
      </div>
      <p className="mt-1 text-xs text-slate-500">El porcentaje solo se guarda como referencia; no mueve saldos. Puede ver la simulación de lo que habría ganado abajo.</p>

      <div className="mt-3 text-sm text-slate-300">Cuentas (aplican a este comisionista en todos sus clientes)</div>
      <ul className="mt-1 divide-y divide-white/10">
        {agent.accounts.map((account) => (
          <li key={account.accountKey} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm">
            <span>{account.holder} · {account.bankName} · terminación {account.last4}</span>
            <button type="button" className={button} disabled={busy} onClick={() => { if (window.confirm(`¿Dar de baja la cuenta con terminación ${account.last4}? Si ningún otro comisionista la tiene, sus comprobantes nuevos podrán llegar a los clientes.`)) void run({ action: "REMOVE_ACCOUNT", agentId: agent.agentId, accountKey: account.accountKey }); }}>
              Dar de baja
            </button>
          </li>
        ))}
        {agent.accounts.length === 0 ? <li className="py-1.5 text-sm text-amber-200">Sin cuentas registradas: todavía no hay nada que proteger.</li> : null}
      </ul>

      {adding ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <select className={field} value={type} onChange={(event) => setType(event.target.value as "CLABE" | "CARD")} aria-label="Tipo de cuenta">
            <option value="CLABE">CLABE</option>
            <option value="CARD">Tarjeta</option>
          </select>
          <input className={field} inputMode="numeric" autoComplete="off" value={number} onChange={(event) => setNumber(event.target.value)} placeholder={type === "CLABE" ? "CLABE (18 dígitos)" : "Número de tarjeta"} />
          <input className={field} value={holder} onChange={(event) => setHolder(event.target.value)} placeholder="Titular" />
          <input className={field} value={bankName} onChange={(event) => setBankName(event.target.value)} placeholder="Banco" />
          {type === "CARD" ? <input className={`${field} w-40`} inputMode="numeric" value={bankCode} onChange={(event) => setBankCode(event.target.value)} placeholder="Clave del banco (3)" /> : null}
          <button type="button" className={button} disabled={busy || !number || !holder || !bankName} onClick={addAccount}>Guardar cuenta</button>
          <button type="button" className={button} disabled={busy} onClick={() => setAdding(false)}>Cancelar</button>
        </div>
      ) : (
        <button type="button" className={`${button} mt-2`} disabled={busy} onClick={() => setAdding(true)}>Agregar cuenta</button>
      )}
    </div>
  );
}
