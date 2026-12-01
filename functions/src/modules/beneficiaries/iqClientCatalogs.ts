import type { Firestore } from "firebase-admin/firestore";

import { catalogsForClient, completeClientIqLinks, partnerIdsByName, type ClientCatalogProfile, type CredentialProfileIdentity } from "./iqLinkDomain";

type Directory = { atMs: number; profiles: Map<string, CredentialProfileIdentity>; partners: Map<string, string> };
const CACHE_MS = 5 * 60_000;
const cache = new Map<string, Directory>();

// One new account reaches every client of its user at once, so the directory is read once per instance every few minutes.
async function directory(db: Firestore, rootId: string): Promise<Directory> {
  const cached = cache.get(rootId);
  if (cached && Date.now() - cached.atMs < CACHE_MS) return cached;
  const [profiles, clients] = await Promise.all([
    db.collection("iqCredentialProfiles").where("rootId", "==", rootId).get(),
    db.collection("clients").where("rootId", "==", rootId).select("iqLink", "iqLinksByProfile").get(),
  ]);
  const fresh = { atMs: Date.now(), profiles: new Map(profiles.docs.map(doc => [doc.id, doc.data() as CredentialProfileIdentity])),
    partners: partnerIdsByName(clients.docs.map(doc => doc.data())) };
  cache.set(rootId, fresh);
  return fresh;
}

/** The client's IQ catalogs, completing links that the IQ imports stored without profile alias or associate. */
export async function loadCatalogsForClient(db: Firestore, rootId: string, client: Record<string, unknown> | null | undefined): Promise<ClientCatalogProfile[]> {
  const links = Object.values((client?.iqLinksByProfile ?? {}) as Record<string, any>);
  if (!links.some(link => !link?.profileAlias || !link?.partnerId)) return catalogsForClient(client);
  const { profiles, partners } = await directory(db, rootId);
  return catalogsForClient(completeClientIqLinks(client, profiles, partners));
}
