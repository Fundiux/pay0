"use client";

import { useEffect, useState } from "react";
import { UserSendRulesEditor } from "./UserSendRulesEditor";
import { listWhatsAppUserSendSwitches, setWhatsAppInternalNoticesEnabled, setWhatsAppUserSendEnabled, type WhatsAppUserSendSwitch } from "@/services/whatsappAutomation";

/** Superadmin only: the server rejects everyone else, and the section stays hidden for them. */
export function UserSendSwitches() {
  const [users, setUsers] = useState<WhatsAppUserSendSwitch[] | null>(null);
  const [saving, setSaving] = useState("");
  const [error, setError] = useState("");
  const [configuring, setConfiguring] = useState("");

  useEffect(() => {
    let alive = true;
    listWhatsAppUserSendSwitches()
      .then((rows) => { if (alive) setUsers(rows); })
      .catch((err) => { if (alive && !String(err?.code || "").includes("permission-denied")) setError("No se pudo cargar el envío por usuario."); });
    return () => { alive = false; };
  }, []);

  async function toggle(user: WhatsAppUserSendSwitch) {
    const next = !user.enabled;
    const pending = user.waiting > 0 ? ` Tiene ${user.waiting} documento(s) en espera; se enviarán los que su configuración permita.` : "";
    if (next && !window.confirm(`¿Activar el envío por WhatsApp de ${user.name}?${pending} Sus documentos podrán llegar a sus clientes.`)) return;
    setSaving(user.userId);
    setError("");
    try {
      setUsers(await setWhatsAppUserSendEnabled(user.userId, next));
    } catch {
      setError("No se pudo guardar el cambio.");
    } finally {
      setSaving("");
    }
  }

  async function toggleNotices(user: WhatsAppUserSendSwitch) {
    setSaving(user.userId);
    setError("");
    try {
      setUsers(await setWhatsAppInternalNoticesEnabled(user.userId, !user.internalNoticesEnabled));
    } catch {
      setError("No se pudo guardar el cambio.");
    } finally {
      setSaving("");
    }
  }

  if (!users && !error) return null;
  return (
    <section className="rounded-xl border border-white/10 bg-white/5 p-4">
      <h2 className="text-lg font-semibold">Envío por usuario</h2>
      <p className="mt-1 text-sm text-slate-400">
        Un envío sale solo si el interruptor general y el del usuario están activados. Lo que un usuario no tiene permitido (usuario bloqueado, tipo de documento o cliente sin elegir) queda en espera y sale al permitirlo; las respuestas en grupos no se guardan y siguen solo el interruptor del usuario.
      </p>
      {error ? <p className="mt-2 text-sm text-rose-300">{error}</p> : null}
      <ul className="mt-3 divide-y divide-white/10">
        {(users || []).map((user) => (
          <li key={user.userId} className="flex flex-wrap items-center justify-between gap-3 py-2">
            <div>
              <div className="font-medium">{user.name}</div>
              <div className="text-xs text-slate-400">
                {user.enabled ? "Envío activado" : "Envío bloqueado"}
                {user.waiting > 0 ? ` · ${user.waiting} en espera` : ""}
                {user.receiptsAlwaysBlocked ? " · Sus comprobantes de dispersión no se envían nunca" : ""}
                {user.hasInternalGroup ? (user.internalNoticesEnabled ? " · Avisos a su grupo interno activos" : " · Avisos a su grupo interno pausados") : ""}
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfiguring(configuring === user.userId ? "" : user.userId)}
              className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-sm text-slate-200"
            >
              {configuring === user.userId ? "Cerrar" : "Configurar"}
            </button>
            {user.hasInternalGroup ? (
              <button
                type="button"
                disabled={saving !== ""}
                onClick={() => toggleNotices(user)}
                className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-sm text-slate-200 disabled:opacity-50"
              >
                {user.internalNoticesEnabled ? "Pausar avisos internos" : "Reactivar avisos internos"}
              </button>
            ) : null}
            <button
              type="button"
              disabled={saving !== ""}
              onClick={() => toggle(user)}
              className={`rounded-lg border px-3 py-1.5 text-sm disabled:opacity-50 ${user.enabled ? "border-rose-400/30 bg-rose-400/10 text-rose-100" : "border-emerald-400/30 bg-emerald-400/10 text-emerald-100"}`}
            >
              {saving === user.userId ? "Guardando..." : user.enabled ? "Bloquear" : "Activar"}
            </button>
            </div>
            {configuring === user.userId ? <UserSendRulesEditor user={user} onSaved={setUsers} /> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
