// Commission agents of a client. One callable, always scoped by a client the actor may manage: the agents offered are the
// ones of that client's creator, so one user never sees another's. Full account numbers never leave the server.
import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { logActivityTx } from "../../utils/logActivity";
import { commissionAccountActor } from "../commissionDistributions/userDestinations";
import { encryptCommissionInstrument } from "../commissionDistributions/instrumentEncryption";
import { normalizePersonalCommissionAccount } from "../commissionDistributions/personalAccounts";
import { isMergedClient } from "../clients/mergeDomain";
import {
  ACCOUNT_BLOCKS, AGENT_ACCOUNTS, AGENTS, canManageClientAgents, CLIENT_AGENTS,
  MAX_ACCOUNTS_PER_AGENT, MAX_AGENTS_PER_CLIENT, normalizeAgentName, normalizeCommissionTerms,
} from "./domain";
import { accountBlockId, accountKeyOf } from "./accountBlock";
import { simulateAgentCommission } from "./simulation";
import { isPostedCommissionPayment } from "../commissionDistributions/domain";

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();
const ACCOUNT_KEY = defineSecret("COMMISSION_ACCOUNT_ENCRYPTION_KEY");
const text = (value: unknown) => String(value ?? "").trim();

function docId(value: unknown, field: string): string {
  const id = text(value);
  if (!id || id.length > 200 || id.includes("/")) throw new HttpsError("invalid-argument", `${field} requerido.`);
  return id;
}

function valid<T>(build: () => T): T {
  try { return build(); } catch (error: any) { throw new HttpsError("invalid-argument", String(error?.message || "Datos no válidos.")); }
}

type Scope = { actor: { uid: string; rootId: string; role: string }; clientId: string; clientName: string; ownerUid: string };

async function scopeOf(request: any): Promise<Scope> {
  const actor = await commissionAccountActor(request);
  const clientId = docId(request.data?.clientId, "Cliente");
  const client = (await db.doc(`clients/${clientId}`).get()).data();
  const creatorUid = text(client?.createdBy);
  const creator = creatorUid && !creatorUid.includes("/") ? (await db.doc(`users/${creatorUid}`).get()).data() : undefined;
  if (!canManageClientAgents({ actorUid: actor.uid, actorRole: actor.role, actorRootId: actor.rootId, client, creator })) {
    throw new HttpsError("permission-denied", "Solo quien creó al cliente, el usuario del que depende o el superadministrador pueden administrar sus comisionistas.");
  }
  if (!creatorUid) throw new HttpsError("failed-precondition", "Al cliente le falta el usuario que lo creó.");
  if (isMergedClient(client as any)) throw new HttpsError("failed-precondition", "Este cliente se unió a otro; administra el cliente principal.");
  return { actor, clientId, clientName: text(client?.name || client?.nombre || client?.razonSocial) || "cliente", ownerUid: creatorUid };
}

const assignmentRef = (scope: Scope) => db.doc(`${CLIENT_AGENTS}/${scope.actor.rootId}__${scope.clientId}`);

/** The agent must belong to this root and to the creator of this client. */
async function agentInScope(tx: FirebaseFirestore.Transaction, scope: Scope, agentId: string) {
  const ref = db.doc(`${AGENTS}/${agentId}`);
  const data = (await tx.get(ref)).data();
  if (!data || data.rootId !== scope.actor.rootId || data.ownerUid !== scope.ownerUid) throw new HttpsError("not-found", "Comisionista no encontrado.");
  return { ref, data };
}

function audit(tx: FirebaseFirestore.Transaction, scope: Scope, event: string, agentId: string, description: string) {
  logActivityTx(tx, db, {
    event, rootId: scope.actor.rootId, adminId: scope.ownerUid, actorUid: scope.actor.uid, actorRole: scope.actor.role,
    entityType: "CLIENT", entityId: scope.clientId, referenceId: agentId, referenceType: "commissionAgent", description, createdBy: scope.actor.uid,
  });
}

async function view(scope: Scope) {
  const [assignment, agents, accounts] = await Promise.all([
    assignmentRef(scope).get(),
    db.collection(AGENTS).where("rootId", "==", scope.actor.rootId).where("ownerUid", "==", scope.ownerUid).limit(300).get(),
    db.collection(AGENT_ACCOUNTS).where("rootId", "==", scope.actor.rootId).where("ownerUid", "==", scope.ownerUid).limit(1000).get(),
  ]);
  const assigned: Record<string, any> = assignment.get("agents") || {};
  return {
    ok: true,
    agents: agents.docs.map((doc) => ({
      agentId: doc.id,
      name: text(doc.get("name")),
      assigned: assigned[doc.id] ? { percent: assigned[doc.id].percentBps / 100, base: assigned[doc.id].base } : null,
      accounts: accounts.docs
        .filter((row) => row.get("agentId") === doc.id && row.get("active") === true)
        .map((row) => ({ accountKey: text(row.get("accountKey")), last4: text(row.get("last4")), bankName: text(row.get("bankName")), holder: text(row.get("beneficiaryName")) })),
    })).sort((a, b) => a.name.localeCompare(b.name, "es")),
  };
}

async function saveAgent(scope: Scope, data: any) {
  const name = valid(() => normalizeAgentName(data?.name));
  const editing = text(data?.agentId);
  const ref = editing ? db.doc(`${AGENTS}/${docId(editing, "Comisionista")}`) : db.collection(AGENTS).doc();
  await db.runTransaction(async (tx) => {
    if (editing) await agentInScope(tx, scope, ref.id);
    tx.set(ref, { rootId: scope.actor.rootId, ownerUid: scope.ownerUid, name, updatedBy: scope.actor.uid, updatedAt: FieldValue.serverTimestamp(),
      ...(editing ? {} : { createdBy: scope.actor.uid, createdAt: FieldValue.serverTimestamp() }) }, { merge: true });
    audit(tx, scope, editing ? "COMISIONISTA_EDITADO" : "COMISIONISTA_CREADO", ref.id, `Comisionista ${name} ${editing ? "actualizado" : "dado de alta"}.`);
  });
}

async function assign(scope: Scope, data: any, remove: boolean) {
  const agentId = docId(data?.agentId, "Comisionista");
  const terms = remove ? null : valid(() => normalizeCommissionTerms(data?.percent, data?.base));
  await db.runTransaction(async (tx) => {
    const agent = await agentInScope(tx, scope, agentId);
    const ref = assignmentRef(scope);
    const current: Record<string, any> = (await tx.get(ref)).get("agents") || {};
    const next = { ...current };
    if (terms) next[agentId] = terms; else delete next[agentId];
    if (Object.keys(next).length > MAX_AGENTS_PER_CLIENT) throw new HttpsError("resource-exhausted", `Máximo ${MAX_AGENTS_PER_CLIENT} comisionistas por cliente.`);
    tx.set(ref, { rootId: scope.actor.rootId, clientId: scope.clientId, ownerUid: scope.ownerUid, agents: next, agentIds: Object.keys(next), updatedBy: scope.actor.uid, updatedAt: FieldValue.serverTimestamp() });
    // The percentage is kept out of the description: the activity log is read by more people than this screen.
    audit(tx, scope, terms ? "COMISIONISTA_ASIGNADO" : "COMISIONISTA_RETIRADO", agentId, `Comisionista ${agent.data.name} ${terms ? "asignado o actualizado" : "retirado"} en ${scope.clientName}.`);
  });
}

async function addAccount(scope: Scope, data: any, keyBase64: string) {
  const agentId = docId(data?.agentId, "Comisionista");
  const account = valid(() => normalizePersonalCommissionAccount({
    ownerUid: agentId, rootId: scope.actor.rootId, bankName: data?.bankName, bankCode: data?.bankCode,
    beneficiaryName: data?.beneficiaryName, instrumentType: data?.instrumentType, instrumentNumber: data?.instrumentNumber,
  }));
  if (!keyBase64) throw new HttpsError("failed-precondition", "Cifrado de cuentas no configurado.");
  const accountKey = accountKeyOf(account.instrumentNumber), last4 = account.instrumentNumber.slice(-4);
  const accountId = `${scope.actor.rootId}__${agentId}__${accountKey}`;
  const encryptedInstrument = valid(() => encryptCommissionInstrument({ number: account.instrumentNumber, rootId: scope.actor.rootId, ownerUid: agentId, accountId, keyBase64, keyVersion: "v1" }));
  await db.runTransaction(async (tx) => {
    const agent = await agentInScope(tx, scope, agentId);
    const existing = await tx.get(db.collection(AGENT_ACCOUNTS).where("rootId", "==", scope.actor.rootId).where("agentId", "==", agentId).limit(MAX_ACCOUNTS_PER_AGENT + 1));
    if (!existing.docs.some((doc) => doc.id === accountId) && existing.size >= MAX_ACCOUNTS_PER_AGENT) throw new HttpsError("resource-exhausted", `Máximo ${MAX_ACCOUNTS_PER_AGENT} cuentas por comisionista.`);
    tx.set(db.doc(`${AGENT_ACCOUNTS}/${accountId}`), { rootId: scope.actor.rootId, ownerUid: scope.ownerUid, agentId, accountKey, last4, bankName: account.bankName, bankCode: account.bankCode,
      beneficiaryName: account.beneficiaryName, instrumentType: account.instrumentType, encryptedInstrument, active: true, updatedBy: scope.actor.uid, updatedAt: FieldValue.serverTimestamp() });
    // The block lives while at least one agent holds the number.
    tx.set(db.doc(`${ACCOUNT_BLOCKS}/${accountBlockId(scope.actor.rootId, accountKey)}`), { rootId: scope.actor.rootId, holders: { [agentId]: true } }, { merge: true });
    audit(tx, scope, "COMISIONISTA_CUENTA_AGREGADA", agentId, `Cuenta con terminación ${last4} agregada al comisionista ${agent.data.name}: sus comprobantes no se envían a clientes.`);
  });
}

async function removeAccount(scope: Scope, data: any) {
  const agentId = docId(data?.agentId, "Comisionista");
  const accountKey = text(data?.accountKey);
  if (!/^[a-f0-9]{64}$/.test(accountKey)) throw new HttpsError("invalid-argument", "Cuenta requerida.");
  await db.runTransaction(async (tx) => {
    const agent = await agentInScope(tx, scope, agentId);
    const ref = db.doc(`${AGENT_ACCOUNTS}/${scope.actor.rootId}__${agentId}__${accountKey}`);
    const blockRef = db.doc(`${ACCOUNT_BLOCKS}/${accountBlockId(scope.actor.rootId, accountKey)}`);
    const [account, block] = await Promise.all([tx.get(ref), tx.get(blockRef)]);
    if (account.get("active") !== true) throw new HttpsError("not-found", "Cuenta no encontrada.");
    const holders = { ...(block.get("holders") || {}) };
    delete holders[agentId];
    tx.update(ref, { active: false, updatedBy: scope.actor.uid, updatedAt: FieldValue.serverTimestamp() });
    if (Object.keys(holders).length) tx.set(blockRef, { rootId: scope.actor.rootId, holders });
    else tx.delete(blockRef);
    audit(tx, scope, "COMISIONISTA_CUENTA_QUITADA", agentId, `Cuenta con terminación ${account.get("last4")} dada de baja del comisionista ${agent.data.name}.`);
  });
}

const SIMULATION_PAYMENTS = 200;

/** Read-only: what each assigned agent would have earned on the client's posted payments. Writes nothing. */
async function simulate(scope: Scope) {
  const [assignment, agents, payments] = await Promise.all([
    assignmentRef(scope).get(),
    db.collection(AGENTS).where("rootId", "==", scope.actor.rootId).where("ownerUid", "==", scope.ownerUid).limit(300).get(),
    db.collection("pagos").where("rootId", "==", scope.actor.rootId).where("clienteId", "==", scope.clientId).limit(SIMULATION_PAYMENTS).get(),
  ]);
  const terms: Record<string, any> = assignment.get("agents") || {};
  const names = new Map(agents.docs.map((doc) => [doc.id, text(doc.get("name"))]));
  const posted = payments.docs.filter((doc) => isPostedCommissionPayment(doc.data()));
  const snapshots = await Promise.all(posted.map((doc) => {
    const snapshotId = text(doc.get("financialSnapshotId"));
    return snapshotId && !snapshotId.includes("/") ? db.doc(`paymentFinancialSnapshots/${snapshotId}`).get() : Promise.resolve(null);
  }));
  const rows: any[] = [];
  const totals: Record<string, number> = {};
  posted.forEach((doc, index) => {
    const snapshot = snapshots[index]?.data();
    if (!snapshot || snapshot.rootId !== scope.actor.rootId || snapshot.pagoId !== doc.id || snapshot.clienteId !== scope.clientId) return;
    const postedAt = snapshot.createdAt?.toMillis?.() || 0;
    const lines = Object.entries(terms).map(([agentId, term]) => {
      const result = simulateAgentCommission(snapshot, term.base, term.percentBps);
      if (result.status === "OK") totals[agentId] = (totals[agentId] || 0) + result.commissionMinor;
      return { agentId, name: names.get(agentId) || "Comisionista", percent: term.percentBps / 100, base: term.base, ...(result.status === "OK" ? { baseAmount: result.baseMinor / 100, commission: result.commissionMinor / 100 } : { withoutBase: true }) };
    });
    rows.push({ postedAt, amount: typeof snapshot.grossAmount === "number" ? snapshot.grossAmount : null, lines });
  });
  rows.sort((a, b) => b.postedAt - a.postedAt);
  return {
    ok: true, simulation: true, truncated: payments.size >= SIMULATION_PAYMENTS, payments: rows,
    totals: Object.entries(totals).map(([agentId, minor]) => ({ agentId, name: names.get(agentId) || "Comisionista", commission: minor / 100 })),
  };
}

export const manageClientCommissionAgents = onCall({ cors: true, secrets: [ACCOUNT_KEY], timeoutSeconds: 60, memory: "256MiB" }, async (request) => {
  const scope = await scopeOf(request);
  const action = text(request.data?.action).toUpperCase() || "GET";
  if (action === "SIMULATE") return simulate(scope);
  if (action === "SAVE_AGENT") await saveAgent(scope, request.data);
  else if (action === "ASSIGN") await assign(scope, request.data, false);
  else if (action === "UNASSIGN") await assign(scope, request.data, true);
  else if (action === "ADD_ACCOUNT") await addAccount(scope, request.data, ACCOUNT_KEY.value());
  else if (action === "REMOVE_ACCOUNT") await removeAccount(scope, request.data);
  else if (action !== "GET") throw new HttpsError("invalid-argument", "Acción no válida.");
  return view(scope);
});
