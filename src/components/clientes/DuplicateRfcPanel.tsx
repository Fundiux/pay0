"use client";

import { useCallback, useEffect, useState } from "react";
import { listDuplicateClientGroupsQuery, mergeDuplicateClientMutation, unmergeDuplicateClientMutation, type DuplicateClientGroup, type MergedClientRow } from "@/services/clientMutations";

// A group is the clients of ONE user that share an RFC; the same RFC under two users is never one group.
const keyOf = (group: DuplicateClientGroup) => `${group.rfc}|${group.ownerId}`;

const errorText = (error: unknown) => String((error as any)?.message || "No se pudo completar la fusión.").replace(/^.*?:\s*/, "");

// Superadmin only. Lists the groups of active clients that share a unique RFC and lets the owner merge each group
// into one client. Only new operations move to the canonical client; existing pagos and solicitudes stay where they are.
export default function DuplicateRfcPanel({ onMerged }: { onMerged?: (message: string) => void }) {
  const [groups, setGroups] = useState<DuplicateClientGroup[]>([]);
  const [merged, setMerged] = useState<MergedClientRow[]>([]);
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    try {
      const { groups: next, merged: mergedRows } = await listDuplicateClientGroupsQuery();
      setGroups(next);
      setMerged(mergedRows);
      setChosen((current) => Object.fromEntries(next.map((group) => [keyOf(group), group.clients.some((c) => c.id === current[keyOf(group)]) ? current[keyOf(group)] : group.proposedCanonicalId])));
    } catch (error) {
      console.warn("[clients] duplicate groups:", (error as any)?.code || (error as any)?.message || error);
      setGroups([]);
      setMerged([]);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function unmerge(row: MergedClientRow) {
    setBusy(row.id);
    setMessage("");
    try {
      await unmergeDuplicateClientMutation({ duplicateId: row.id, reason: "Fusión deshecha" });
      setConfirming("");
      onMerged?.(`Fusión de ${row.numero ? `C${row.numero}` : row.name} deshecha.`);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy("");
      await load();
    }
  }

  async function merge(group: DuplicateClientGroup) {
    const canonicalId = chosen[keyOf(group)] || group.proposedCanonicalId;
    setBusy(keyOf(group));
    setMessage("");
    try {
      for (const duplicate of group.clients.filter((client) => client.id !== canonicalId)) {
        await mergeDuplicateClientMutation({ canonicalId, duplicateId: duplicate.id, reason: "RFC duplicado" });
      }
      setConfirming("");
      onMerged?.(`Grupo ${group.rfc} fusionado.`);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy("");
      await load();
    }
  }

  if (!groups.length && !merged.length && !message) return null;

  return (
    <section className="mb-4 rounded-2xl border border-amber-400/30 bg-amber-500/5 p-4" aria-label="RFC duplicados">
      <h2 className="text-sm font-semibold text-amber-200">RFC duplicados</h2>
      <p className="mt-1 text-xs text-slate-400">
        Las operaciones nuevas pasan al cliente vigente. Los pagos y solicitudes que ya existen no se mueven y se pueden terminar en el cliente original.
      </p>
      {message && <div className="mt-3 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-slate-200">{message}</div>}
      {groups.map((group) => {
        const gk = keyOf(group);
        const canonicalId = chosen[gk] || group.proposedCanonicalId;
        const canonical = group.clients.find((client) => client.id === canonicalId);
        return (
          <div key={gk} className="mt-3 rounded-xl border border-white/10 bg-black/20 p-3">
            <div className="text-xs font-semibold text-slate-200">{group.rfc}</div>
            <div className="mt-2 space-y-1">
              {group.clients.map((client) => (
                <label key={client.id} className="flex cursor-pointer flex-wrap items-center gap-2 text-xs text-slate-300">
                  <input
                    type="radio"
                    name={`vigente-${gk}`}
                    checked={canonicalId === client.id}
                    disabled={!!busy}
                    onChange={() => { setChosen((current) => ({ ...current, [gk]: client.id })); setConfirming(""); }}
                  />
                  <span className="font-medium text-white">{client.numero ? `C${client.numero}` : client.id}</span>
                  <span>{client.name}</span>
                  <span className="text-slate-500">
                    {client.solicitudes} solicitudes · {client.pagos} pagos · {client.iqLinked ? `IQ ${client.iqClientId}` : "sin vínculo IQ"}
                  </span>
                  {client.id === group.proposedCanonicalId && <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-300">propuesto</span>}
                </label>
              ))}
            </div>
            {confirming === gk ? (
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-300">
                <span>
                  Fusionar en {canonical?.numero ? `C${canonical.numero}` : canonicalId}: los demás clientes del grupo dejan de recibir operaciones nuevas.
                </span>
                <button type="button" disabled={!!busy} onClick={() => void merge(group)} className="rounded-lg bg-amber-500 px-3 py-1.5 font-semibold text-black disabled:opacity-50">
                  {busy === gk ? "Fusionando..." : "Confirmar fusión"}
                </button>
                <button type="button" disabled={!!busy} onClick={() => setConfirming("")} className="rounded-lg border border-white/10 px-3 py-1.5 text-slate-300 disabled:opacity-50">
                  Cancelar
                </button>
              </div>
            ) : (
              <button type="button" disabled={!!busy} onClick={() => setConfirming(gk)} className="mt-3 rounded-lg border border-amber-400/40 px-3 py-1.5 text-xs font-semibold text-amber-200 disabled:opacity-50">
                Fusionar
              </button>
            )}
          </div>
        );
      })}
      {merged.length > 0 && (
        <div className="mt-4 rounded-xl border border-white/10 bg-black/20 p-3">
          <div className="text-xs font-semibold text-slate-200">Clientes fusionados</div>
          <p className="mt-1 text-xs text-slate-500">Deshacer la fusión solo vuelve a permitir operaciones nuevas en el cliente; el historial no se mueve.</p>
          <div className="mt-2 space-y-2">
            {merged.map((row) => {
              const key = `unmerge-${row.id}`;
              return (
                <div key={row.id} className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
                  <span className="font-medium text-white">{row.numero ? `C${row.numero}` : row.name}</span>
                  <span>{row.name}</span>
                  <span className="text-slate-500">fusionado en {row.mergedIntoNumero ? `C${row.mergedIntoNumero}` : row.mergedIntoName || "otro cliente"}</span>
                  {confirming === key ? (
                    <>
                      <button type="button" disabled={!!busy} onClick={() => void unmerge(row)} className="rounded-lg bg-amber-500 px-3 py-1.5 font-semibold text-black disabled:opacity-50">
                        {busy === row.id ? "Deshaciendo..." : "Confirmar"}
                      </button>
                      <button type="button" disabled={!!busy} onClick={() => setConfirming("")} className="rounded-lg border border-white/10 px-3 py-1.5 text-slate-300 disabled:opacity-50">
                        Cancelar
                      </button>
                    </>
                  ) : (
                    <button type="button" disabled={!!busy} onClick={() => setConfirming(key)} className="rounded-lg border border-amber-400/40 px-3 py-1.5 font-semibold text-amber-200 disabled:opacity-50">
                      Deshacer fusión
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
