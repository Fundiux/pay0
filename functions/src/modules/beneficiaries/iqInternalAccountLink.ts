/**
 * A user's own account has one copy per client, but it is one account in IQ (owner decision 2026-12-01): it is looked up
 * or created there once, and every copy takes that link from what PAY0 already knows, without asking IQ again. Only an IQ
 * catalog where nothing is known about it goes to IQ, through a single copy that claims it.
 */
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { createHash } from "node:crypto";

import { db } from "../sharedCallables/helpers";
import { methodAccountRef, resolveIqLink, rowsOfPartner, type IqCatalogRow } from "./iqCatalogDomain";
import { loadCatalogsForClient } from "./iqClientCatalogs";
import { buildLinkEntry } from "./iqLinkDomain";
import type { IqLinkPorts } from "./iqLinkService";
import { linkOrCreateMethod, type LinkOutcome } from "./iqLinkService";
import type { SafetyRuntime } from "../automationSafety/runtime";

const text = (value: unknown) => String(value ?? "").trim();
const CATALOGS = ["iq-group-rr", "iq-group-pay0"];
// Answers that came from IQ itself: the other copies cannot read them from the catalog yet.
const FROM_IQ = new Set(["LIVE_LOOKUP", "CREATED_IN_IQ"]);

const claimRef = (rootId: string, catalog: string, key: string) =>
  db.doc(`iqInternalAccountLinks/${createHash("sha256").update(JSON.stringify([rootId, catalog, key])).digest("hex").slice(0, 48)}`);

/** The links this copy got from IQ itself. A change here is what has to reach the other copies. */
export function iqAnswersToShare(method: Record<string, any> | null | undefined): string {
  return Object.entries((method?.iqLinksByCatalog ?? {}) as Record<string, any>)
    .filter(([, entry]) => entry?.status === "LINKED" && FROM_IQ.has(entry.source))
    .map(([catalog, entry]) => `${catalog}:${entry.key}:${entry.iqBeneficiaryId}:${entry.iqAccountId}`).sort().join("|");
}

const copyOf = (entry: Record<string, any>) => ({ status: "LINKED", iqBeneficiaryId: entry.iqBeneficiaryId, iqAccountId: entry.iqAccountId,
  nameDiffers: entry.nameDiffers === true, key: entry.key, last4: entry.last4, source: "PROPAGATED", checkedAt: FieldValue.serverTimestamp() });

const writeCopy = (ref: FirebaseFirestore.DocumentReference, catalog: string, entry: Record<string, unknown>) =>
  ref.set({ iqLinksByCatalog: { [catalog]: entry } }, { mergeFields: [new FieldPath("iqLinksByCatalog", catalog)] });

/** Hands the link one copy got from IQ to every other copy of the account. No IQ requests. */
async function share(rootId: string, internalAccountId: string, source: Record<string, any>, key: string) {
  const answers = Object.entries((source.iqLinksByCatalog ?? {}) as Record<string, any>)
    .filter(([, entry]) => entry?.status === "LINKED" && entry.key === key && FROM_IQ.has(entry.source));
  if (!answers.length) return;
  for (const [catalog, entry] of answers) await claimRef(rootId, catalog, key).set({ rootId, catalog, key, internalAccountId, link: copyOf(entry) }, { merge: true });
  const copies = await db.collection("clientBeneficiaryMethods").where("internalAccountId", "==", internalAccountId).get();
  for (const copy of copies.docs) {
    const data = copy.data();
    if (data.rootId !== rootId || methodAccountRef(data)?.key !== key) continue;
    for (const [catalog, entry] of answers) {
      const own = data.iqLinksByCatalog?.[catalog];
      if (own?.status === "LINKED" && own.key === key) continue;
      await writeCopy(copy.ref, catalog, copyOf(entry));
    }
  }
}

/** The first copy to ask for a catalog is the only one that may go to IQ for it, for as long as it stays active. */
async function claim(rootId: string, catalog: string, key: string, methodId: string, internalAccountId: string): Promise<boolean> {
  const ref = claimRef(rootId, catalog, key);
  return db.runTransaction(async tx => {
    const current = (await tx.get(ref)).data();
    const holder = text(current?.methodId);
    if (holder && holder !== methodId) {
      const other = (await tx.get(db.doc(`clientBeneficiaryMethods/${holder}`))).data();
      if (other && other.active !== false && methodAccountRef(other)?.key === key) return false;
    }
    tx.set(ref, { rootId, catalog, key, internalAccountId, methodId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return true;
  });
}

export async function linkInternalMethod(input: { methodId: string; ports: IqLinkPorts; nowMs?: number; safety?: SafetyRuntime }): Promise<LinkOutcome[]> {
  const ref = db.doc(`clientBeneficiaryMethods/${input.methodId}`);
  const method = (await ref.get()).data();
  const account = method ? methodAccountRef(method) : null;
  const rootId = text(method?.rootId), internalAccountId = text(method?.internalAccountId);
  if (!method || !account || !rootId || !internalAccountId || method.active === false) return [];
  if (iqAnswersToShare(method)) await share(rootId, internalAccountId, method, account.key);

  const [client, beneficiary, rows] = await Promise.all([
    db.doc(`clients/${text(method.clientId || method.clienteId)}`).get(),
    db.doc(`clientBeneficiaries/${text(method.beneficiaryId)}`).get(),
    db.collection("iqBeneficiaryCatalog").where("rootId", "==", rootId).where("key", "==", account.key).get(),
  ]);
  const profiles = client.data()?.rootId === rootId ? await loadCatalogsForClient(db, rootId, client.data()) : [];
  const outcomes: LinkOutcome[] = [], unknown: string[] = [];
  // Every catalog, whether or not this client is linked in it: the dispersion uses the one of the profile that sends it.
  for (const catalog of CATALOGS) {
    const own = method.iqLinksByCatalog?.[catalog];
    const profile = profiles.find(item => item.catalog === catalog);
    if (own?.status === "LINKED" && own.key === account.key) { outcomes.push({ methodId: input.methodId, catalog, status: "LINKED", skipped: "UNCHANGED" }); continue; }
    let entry: Record<string, unknown> | null = null;
    const inCatalog = rows.docs.map(doc => doc.data() as IqCatalogRow & { catalog: string }).filter(row => row.catalog === catalog);
    const ofPartner = rowsOfPartner(inCatalog, profile?.partnerId);
    const decision = resolveIqLink(beneficiary.data()?.nombre, ofPartner.length ? ofPartner : inCatalog);
    if (decision.status === "LINKED") {
      const { iqBeneficiaryName: _name, ...link } = decision;
      entry = buildLinkEntry({ decision: link as any, key: account.key, last4: account.last4, source: "CATALOG" }, FieldValue.serverTimestamp());
    } else {
      const shared = (await claimRef(rootId, catalog, account.key).get()).data()?.link;
      if (shared?.key === account.key) entry = { ...shared, checkedAt: FieldValue.serverTimestamp() };
    }
    if (entry) {
      await writeCopy(ref, catalog, entry);
      outcomes.push({ methodId: input.methodId, catalog, status: "LINKED" });
    } else if (profile) unknown.push(catalog);
  }
  const mine: string[] = [];
  for (const catalog of unknown) {
    if (await claim(rootId, catalog, account.key, input.methodId, internalAccountId)) mine.push(catalog);
    else outcomes.push({ methodId: input.methodId, catalog, status: "WAITING_SHARED_LINK", skipped: "OTHER_COPY" });
  }
  if (!mine.length) return outcomes;
  const asked = await linkOrCreateMethod({ methodId: input.methodId, ports: input.ports, nowMs: input.nowMs, safety: input.safety, onlyCatalogs: mine });
  const after = (await ref.get()).data();
  if (after && iqAnswersToShare(after)) await share(rootId, internalAccountId, after, account.key);
  return [...outcomes, ...asked];
}
