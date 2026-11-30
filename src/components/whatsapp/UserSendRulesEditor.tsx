"use client";

import { useEffect, useState } from "react";
import { listWhatsAppUserClients, setWhatsAppUserSendRules, type WhatsAppSendType, type WhatsAppUserClient, type WhatsAppUserSendSwitch } from "@/services/whatsappAutomation";

const TYPES: Array<[WhatsAppSendType, string]> = [
  ["FACTURA", "Factura PDF y XML"],
  ["COMPROBANTE", "Comprobantes de dispersión"],
  ["COTIZACION", "Cotización"],
  ["CONSTANCIA_LINK", "Link para firma de constancia"],
];

export function UserSendRulesEditor({ user, onSaved }: { user: WhatsAppUserSendSwitch; onSaved: (users: WhatsAppUserSendSwitch[]) => void }) {
  const saved = user.rules || { types: "ALL" as const, clients: "ALL" as const };
  const [allTypes, setAllTypes] = useState(saved.types === "ALL");
  const [types, setTypes] = useState<WhatsAppSendType[]>(saved.types === "ALL" ? TYPES.map(([key]) => key) : saved.types);
  const [allClients, setAllClients] = useState(saved.clients === "ALL");
  const [selected, setSelected] = useState<string[]>(saved.clients === "ALL" ? [] : saved.clients);
  const [clients, setClients] = useState<WhatsAppUserClient[] | null>(null);
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (allClients || clients) return;
    let alive = true;
    listWhatsAppUserClients(user.userId)
      .then((rows) => { if (alive) setClients(rows); })
      .catch(() => { if (alive) { setFailed(true); setMessage("No se pudieron cargar los clientes."); } });
    return () => { alive = false; };
  }, [allClients, clients, user.userId]);

  const flip = <T,>(list: T[], value: T) => (list.includes(value) ? list.filter((item) => item !== value) : [...list, value]);
  const needle = search.trim().toLowerCase();
  const visible = (clients || []).filter((client) => `${client.number} ${client.name}`.toLowerCase().includes(needle));

  async function save() {
    if (user.enabled && user.waiting > 0 && !window.confirm(`${user.name} tiene ${user.waiting} documento(s) en espera. Los que esta configuración permita se enviarán a sus clientes. ¿Guardar?`)) return;
    setSaving(true);
    setMessage("");
    setFailed(false);
    try {
      // Clients that are no longer in the user's list are left out of what is saved.
      const kept = clients ? selected.filter((id) => clients.some((client) => client.clientId === id)) : selected;
      const result = await setWhatsAppUserSendRules(user.userId, { types: allTypes ? "ALL" : types, clients: allClients ? "ALL" : kept });
      onSaved(result.users);
      setMessage(result.released > 0 ? `Guardado. ${result.released} documento(s) volvieron a la cola.` : "Guardado.");
    } catch {
      setFailed(true);
      setMessage("No se pudo guardar la configuración.");
    } finally {
      setSaving(false);
    }
  }

  const check = "flex items-center gap-2 text-sm text-slate-200";
  return (
    <div className="mt-2 grid w-full gap-4 rounded-lg border border-white/10 bg-black/20 p-3 md:grid-cols-2">
      <fieldset className="space-y-1">
        <legend className="mb-1 text-sm font-semibold">Qué se envía</legend>
        <label className={check}>
          <input type="checkbox" checked={allTypes} onChange={() => { setAllTypes(!allTypes); if (!allTypes) setTypes(TYPES.map(([key]) => key)); }} />
          Todo
        </label>
        {TYPES.map(([key, label]) => (
          <label key={key} className={`${check} pl-5`}>
            <input type="checkbox" checked={allTypes || types.includes(key)} onChange={() => { setTypes(flip(allTypes ? TYPES.map(([item]) => item) : types, key)); setAllTypes(false); }} />
            {label}
          </label>
        ))}
        <p className="text-xs text-slate-400">Complementos de pago, constancias firmadas y acuses de cancelación salen solo con «Todo».</p>
        {user.receiptsAlwaysBlocked ? <p className="text-xs text-amber-200">Sus comprobantes de dispersión no se envían nunca.</p> : null}
      </fieldset>
      <fieldset className="space-y-1">
        <legend className="mb-1 text-sm font-semibold">A qué clientes</legend>
        <label className={check}><input type="radio" checked={allClients} onChange={() => setAllClients(true)} /> Todos los clientes</label>
        <label className={check}><input type="radio" checked={!allClients} onChange={() => setAllClients(false)} /> Solo los que elija</label>
        {!allClients ? (
          <div className="space-y-1">
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar por nombre o número" className="w-full rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-sm" />
            <div className="max-h-56 space-y-1 overflow-y-auto">
              {!clients ? <p className="text-xs text-slate-400">Cargando clientes...</p> : null}
              {visible.map((client) => (
                <label key={client.clientId} className={check}>
                  <input type="checkbox" checked={selected.includes(client.clientId)} onChange={() => setSelected(flip(selected, client.clientId))} />
                  {client.number ? `${client.number} · ` : ""}{client.name}
                </label>
              ))}
            </div>
            <p className="text-xs text-slate-400">{selected.length} elegido(s). Un cliente nuevo queda en espera hasta que lo elija.</p>
          </div>
        ) : null}
      </fieldset>
      <div className="flex items-center gap-3 md:col-span-2">
        <button type="button" onClick={save} disabled={saving || (!allClients && !clients)} className="rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-3 py-1.5 text-sm text-emerald-100 disabled:opacity-50">
          {saving ? "Guardando..." : "Guardar configuración"}
        </button>
        {message ? <span className={`text-sm ${failed ? "text-rose-300" : "text-slate-300"}`}>{message}</span> : null}
      </div>
    </div>
  );
}
