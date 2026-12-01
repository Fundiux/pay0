"use client";
import { useEffect, useState } from "react";
import { httpsCallable } from "firebase/functions";
import { functions } from "@/lib/firebaseClient";
import UiSelect from "@/components/UiSelect";
import { BANK_OPTIONS, findBankByCode } from "@/constants/banks";

type Account = { id: string; bankName: string; beneficiaryName: string; instrumentType: "CLABE" | "CARD"; instrumentNumber: string; active: boolean };
type MethodTipo = "" | "DEBITO" | "TDC" | "AMEX";
type DestinationKind = "" | "CLABE" | "TARJETA";
type Enablement = { totalClients?: number; enabledClients?: number; pendingClients?: number };
const inputStyle = "w-full rounded-xl border border-white/10 bg-[#0b1220] px-3 py-2 text-[13px] text-white outline-none transition placeholder:text-slate-500 hover:bg-white/5 focus:border-sky-500/40 disabled:cursor-not-allowed disabled:opacity-50";
const AMEX_CODE = "103";
const sortedBanks = [...BANK_OPTIONS].sort((a, b) => a.name.localeCompare(b.name, "es"));

export default function PersonalCommissionAccounts() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [beneficiaryName, setBeneficiaryName] = useState("");
  const [tipo, setTipo] = useState<MethodTipo>("");
  const [bankCode, setBankCode] = useState("");
  const [destinationKind, setDestinationKind] = useState<DestinationKind>("");
  const [instrumentNumber, setInstrumentNumber] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const isAmex = tipo === "AMEX";
  const finalBankCode = isAmex ? AMEX_CODE : bankCode;
  const finalKind: DestinationKind = isAmex ? "TARJETA" : destinationKind;
  const length = finalKind === "CLABE" ? 18 : isAmex ? 15 : 16;
  const clabeBankMismatch = finalKind === "CLABE" && instrumentNumber.length === 18 && !!finalBankCode && instrumentNumber.slice(0, 3) !== finalBankCode;
  const canSave = /\p{L}/u.test(beneficiaryName) && !!tipo && !!finalBankCode && !!finalKind && instrumentNumber.length === length && !clabeBankMismatch;

  async function refresh() {
    const result = await httpsCallable<{}, { accounts: Account[] }>(functions, "listPersonalCommissionAccounts")({});
    const listed = result.data.accounts || [];
    if (!listed.length) { setAccounts([]); return; }
    try {
      const response = await httpsCallable<{ accountIds: string[] },
        { accounts: Array<{ accountId: string; instrumentNumber: string }> }>(
        functions, "revealPersonalCommissionAccountNumber",
      )({ accountIds: listed.map(account => account.id) });
      const full = new Map(response.data.accounts.map(account => [account.accountId, account.instrumentNumber]));
      setAccounts(listed.map(account => ({ ...account, instrumentNumber: full.get(account.id) || account.instrumentNumber })));
    } catch {
      setAccounts(listed);
      setMessage("No se pueden mostrar los números completos. Verifica la clave de cifrado configurada en el servidor.");
    }
  }
  useEffect(() => { void refresh().catch(() => setMessage("No fue posible consultar tus cuentas.")); }, []);

  function resetForm() { setBeneficiaryName(""); setTipo(""); setBankCode(""); setDestinationKind(""); setInstrumentNumber(""); }

  async function addAccount() {
    if (busy || !canSave) return;
    setBusy(true); setMessage("");
    try {
      const response = await httpsCallable<Record<string, string>, Enablement>(functions, "createPersonalCommissionAccount", { timeout: 300000 })({
        beneficiaryName, methodTipo: tipo, bankCode: finalBankCode,
        bankName: isAmex ? "AMERICAN EXPRESS" : findBankByCode(finalBankCode)?.name || "",
        instrumentType: finalKind === "CLABE" ? "CLABE" : "CARD", instrumentNumber,
      });
      const { totalClients = 0, enabledClients = 0, pendingClients = 0 } = response.data;
      resetForm();
      setMessage(!totalClients ? "Beneficiario guardado. Se habilitará en tus clientes cuando tengas alguno asignado."
        : `Beneficiario habilitado en ${enabledClients} de ${totalClients} clientes.${pendingClients ? ` ${pendingClients} quedaron pendientes; captura la misma cuenta para reintentar.` : ""}`);
      await refresh();
    } catch (error: any) { setMessage(error?.message || "No se pudo guardar el beneficiario."); }
    finally { setBusy(false); }
  }
  async function deactivate(accountId: string) {
    if (busy) return;
    setBusy(true); setMessage("");
    try {
      await httpsCallable(functions, "deactivatePersonalCommissionAccount")({ accountId });
      await refresh();
      setMessage("Beneficiario desactivado. El historial se conserva.");
    } catch (error: any) { setMessage(error?.message || "No se pudo desactivar el beneficiario."); }
    finally { setBusy(false); }
  }

  return <section className="space-y-4 rounded-2xl border border-white/10 bg-[#161d2b] p-5">
    <h2 className="text-lg font-semibold">Beneficiarios</h2>
    <p className="text-sm text-slate-400">Tus cuentas quedan habilitadas en todos tus clientes y se dan de alta en IQ igual que cualquier beneficiario. Sus comprobantes de dispersión no se envían a los clientes.</p>
    <div className="grid gap-2">
      <input className={inputStyle} placeholder="Nombre del beneficiario" aria-label="Nombre del beneficiario" maxLength={160} disabled={busy} value={beneficiaryName} onChange={e => setBeneficiaryName(e.target.value.toUpperCase())} />
      <UiSelect value={tipo} disabled={busy} placeholder="Tipo" options={["DEBITO", "TDC", "AMEX"].map(value => ({ value, label: value }))}
        onChange={next => { setTipo(next as MethodTipo); setBankCode(""); setDestinationKind(""); setInstrumentNumber(""); }} />
      {isAmex ? <div className={inputStyle}>AMERICAN EXPRESS</div>
        : <UiSelect value={bankCode} disabled={busy || !tipo} placeholder="Banco" options={sortedBanks.map(bank => ({ value: bank.code, label: bank.name }))} onChange={setBankCode} />}
      {isAmex ? <div className={inputStyle}>TARJETA</div>
        : <UiSelect value={destinationKind} disabled={busy || !tipo} placeholder="Destino" options={["CLABE", "TARJETA"].map(value => ({ value, label: value }))}
          onChange={next => { setDestinationKind(next as DestinationKind); setInstrumentNumber(""); }} />}
      <input className={inputStyle} inputMode="numeric" autoComplete="off" disabled={busy || !tipo || !finalKind} value={instrumentNumber}
        aria-label="Número de cuenta" placeholder={!tipo ? "Tipo" : !finalKind ? "Destino" : `${finalKind === "CLABE" ? "CLABE" : "Tarjeta"} - ${length} digitos`}
        onChange={e => setInstrumentNumber(e.target.value.replace(/\D/g, "").slice(0, length))} />
      {clabeBankMismatch && <p className="text-xs text-rose-300">La CLABE no coincide con el banco seleccionado.</p>}
      <button type="button" disabled={busy || !canSave} onClick={() => void addAccount()}
        className={canSave ? "w-full rounded-xl border border-[#0063C4]/40 bg-[#0063C4]/25 px-4 py-2 text-[13px] text-sky-100 transition hover:bg-[#0063C4]/35 disabled:opacity-50"
          : "w-full rounded-xl border border-amber-400/40 bg-amber-400/10 px-4 py-2 text-[13px] text-amber-200 disabled:cursor-not-allowed disabled:opacity-80"}>
        {busy ? "Guardando..." : canSave ? "Crear beneficiario" : "CAMPOS INCOMPLETOS"}
      </button>
    </div>
    {message && <p role="status" className="text-sm text-amber-200">{message}</p>}
    {!!accounts.length && <div className="overflow-x-auto"><table className="w-full min-w-[550px] text-sm"><thead><tr className="text-left"><th className="p-2">Beneficiario</th><th className="p-2">Banco</th><th className="p-2">CLABE o tarjeta</th><th className="p-2">Estado</th><th className="p-2">Acción</th></tr></thead>
      <tbody>{accounts.map(account => <tr key={account.id} className="border-t border-white/10"><td className="p-2">{account.beneficiaryName}</td><td className="p-2">{account.bankName}</td><td className="p-2 font-mono">{account.instrumentNumber}</td><td className="p-2">{account.active ? "Activo" : "Inactivo"}</td><td className="p-2">{account.active && <button type="button" disabled={busy} className="text-rose-300 disabled:opacity-40" onClick={() => void deactivate(account.id)}>Desactivar</button>}</td></tr>)}</tbody></table></div>}
  </section>;
}
