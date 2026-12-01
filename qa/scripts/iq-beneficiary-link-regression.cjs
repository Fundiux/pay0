const assert = require("node:assert/strict");
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "") || !String(process.env.GCLOUD_PROJECT || "").startsWith("demo-")) throw new Error("LOCAL_EMULATOR_REQUIRED");
const admin = require("../../functions/node_modules/firebase-admin");
admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
global.fetch = async () => { throw new Error("EXTERNAL_NETWORK_FORBIDDEN"); };
const { catalogsForClient, evaluateCreateGate, createReservationId } = require("../../functions/lib/modules/beneficiaries/iqLinkDomain.js");
const { iqAccountKey } = require("../../functions/lib/modules/beneficiaries/iqCatalogDomain.js");
const { linkOrCreateMethod } = require("../../functions/lib/modules/beneficiaries/iqLinkService.js");
const { redriveCatalog } = require("../../functions/lib/modules/beneficiaries/iqLinkRedrive.js");
const { linkMethodsToCatalog } = require("../../functions/lib/modules/beneficiaries/iqCatalogSync.js");

const run = `lnk${Date.now()}`;
const rootId = `${run}-root`;
const catalog = "iq-group-rr";
let checks = 0, seq = 100;
const eq = (a, b, label) => { assert.deepEqual(a, b, label); checks++; };
const ok = (v, label) => { assert.ok(v, label); checks++; };
const newClabe = () => `0121800${String(++seq).padStart(3, "0")}${String(Date.now()).slice(-8)}`;

const calls = { lookup: 0, create: 0, find: 0 };
let lookupResults = [], createResult = null, findResult = { found: false };
const ports = {
  liveLookup: async () => { calls.lookup++; return lookupResults.length > 1 ? lookupResults.shift() : lookupResults[0] ?? { found: false }; },
  create: async () => { calls.create++; if (createResult instanceof Error) throw createResult; return createResult; },
  findExisting: async () => { calls.find++; return findResult; },
};
const reset = () => { calls.lookup = 0; calls.create = 0; calls.find = 0; lookupResults = [{ found: false }]; createResult = { outcome: "OUTCOME_UNKNOWN" }; findResult = { found: false }; };
// The catalog proves absence only when the client's associate (partnerId 1) was read whole recently.
const setCatalogFresh = hoursAgo => db.doc(`iqBeneficiaryCatalogState/${rootId}_${catalog}`).set({ partnerSyncedAt: { "1": admin.firestore.Timestamp.fromMillis(Date.now() - hoursAgo * 3_600_000) } }, { merge: true });

async function setup(name, { clabe = newClabe(), beneficiaryRoot = rootId, linked = true, benName = "Juan Perez" } = {}) {
  const clientId = `${run}-${name}-c`, benId = `${run}-${name}-b`, methodId = `${run}-${name}-m`;
  await db.doc(`clients/${clientId}`).set({ rootId, iqLinksByProfile: linked ? { "p-rr": { status: "LINKED", clientId: "77", profileId: "p-rr", profileAlias: "RR", partnerName: "RR", partnerId: "1", active: true } } : {} });
  await db.doc(`clientBeneficiaries/${benId}`).set({ rootId: beneficiaryRoot, clientId, nombre: benName });
  await db.doc(`clientBeneficiaryMethods/${methodId}`).set({ rootId, clientId, beneficiaryId: benId, clabe, destinationKind: "CLABE", active: true });
  return { clientId, benId, methodId, clabe };
}
const catalogRow = (clabe, accountId, beneficiaryId, name, status = "Conciliado", partnerId = 1) => db.doc(`iqBeneficiaryCatalog/${rootId}_${catalog}_${accountId}`).set({ rootId, catalog, key: iqAccountKey(clabe), last4: clabe.slice(-4), partnerId, beneficiaryId, beneficiaryName: name, accountId, conciliationStatus: status });
const entry = async methodId => (await db.doc(`clientBeneficiaryMethods/${methodId}`).get()).get("iqLinksByCatalog")?.[catalog];
const activities = async (methodId) => (await db.collection("pay0ActivityLog").where("referenceId", "==", methodId).get()).docs.map(d => d.get("event"));
const setMaster = enabled => db.doc(`iqIntegrationConfigs/${rootId}`).set({ enabled });
const setCreate = cfg => db.doc(`iqBeneficiaryCreateConfig/${rootId}`).set(cfg);
let clock = Date.now();
const { SafetyRuntime } = require("../../functions/lib/modules/automationSafety/runtime.js");
// A moving clock keeps the runtime's 1 s admission spacing out of the way, except where a test freezes it.
const safety = new SafetyRuntime(db, () => (clock += 5000));
const link = async (methodId, nowMs) => (await linkOrCreateMethod({ methodId, ports, safety, nowMs }))[0];

(async () => {
  // Domain
  eq(catalogsForClient({ iqLinksByProfile: { b: { status: "LINKED", clientId: "1", profileAlias: "BETELL 1", active: true }, a: { status: "LINKED", clientId: "2", profileAlias: "RR", active: true }, z: { status: "LINKED", clientId: "3", profileAlias: "PAY0", active: true }, x: { status: "LINKED", clientId: "4", profileAlias: "OTRO", active: true }, w: { status: "PENDING", clientId: "5", profileAlias: "RR", active: true } } }).map(p => [p.catalog, p.clientIqId]), [["iq-group-rr", "2"], ["iq-group-pay0", "3"]], "RR y BETELL son un solo catálogo; perfil desconocido o sin vincular se ignora");
  eq(evaluateCreateGate({ masterEnabled: false, config: { enabled: true, contractVerified: true }, createdToday: 0 }).reason, "IQ_MASTER_OFF", "sin interruptor maestro");
  eq(evaluateCreateGate({ masterEnabled: true, config: { enabled: false, contractVerified: true }, createdToday: 0 }).reason, "CREATE_DISABLED", "creación apagada");
  eq(evaluateCreateGate({ masterEnabled: true, config: { enabled: true }, createdToday: 0 }).reason, "CREATE_CONTRACT_UNVERIFIED", "contrato sin verificar");
  eq(evaluateCreateGate({ masterEnabled: true, config: { enabled: true, contractVerified: true }, createdToday: 100_000 }).allowed, true, "sin límite configurado no hay tope diario (dueño 2026-11-24)");
  eq(evaluateCreateGate({ masterEnabled: true, config: { enabled: true, contractVerified: true, dailyLimit: 100 }, createdToday: 100 }).reason, "DAILY_LIMIT_REACHED", "límite explícito 100: el 101.º no");
  eq(evaluateCreateGate({ masterEnabled: true, config: { enabled: true, contractVerified: true, dailyLimit: 10 }, createdToday: 3 }).allowed, true, "el límite se lee de la configuración");
  eq(createReservationId("r", "c", "k"), createReservationId("r", "c", "k"), "la reserva es determinista");

  await setCatalogFresh(1);
  // 1. in the catalog: linked with no IQ contact at all
  reset();
  const a = await setup("a");
  await catalogRow(a.clabe, 5001, 900, "Juan Perez");
  const outA = await link(a.methodId);
  eq([outA.status, calls.lookup, calls.create], ["LINKED", 0, 0], "catálogo: vincula sin tocar IQ");
  const eA = await entry(a.methodId);
  eq([eA.status, eA.iqBeneficiaryId, eA.iqAccountId, eA.source, eA.key], ["LINKED", 900, 5001, "CATALOG", iqAccountKey(a.clabe)], "guarda ids y huella de la cuenta");
  ok((await activities(a.methodId)).includes("IQ_BENEFICIARIO_VINCULADO"), "evento de auditoría de vínculo");
  eq((await link(a.methodId)).skipped, "UNCHANGED", "misma cuenta y mismo estado: no se repite");

  // 2. several candidates: review, never a guess
  reset();
  const b = await setup("b", { benName: "Nombre Distinto" });
  await catalogRow(b.clabe, 5002, 901, "Otro Uno"); await catalogRow(b.clabe, 5003, 902, "Otro Dos");
  const outB = await link(b.methodId);
  eq([outB.status, calls.lookup], ["REVIEW_REQUIRED", 0], "varios candidatos van a revisión");
  eq((await entry(b.methodId)).candidates, [901, 902], "guarda los candidatos");
  ok((await activities(b.methodId)).includes("IQ_BENEFICIARIO_REVISION_REQUERIDA"), "auditoría de revisión");

  // 3. not in the catalog and IQ master off: no IQ contact
  reset();
  const c = await setup("c");
  const outC = await link(c.methodId);
  eq([outC.status, outC.createState, calls.lookup, calls.create], ["PENDING_RETRY", "IQ_MASTER_OFF", 0, 0], "interruptor maestro apagado: no se consulta IQ");

  // 4. catalog stale: the live lookup finds it, nothing is created
  await setMaster(true); reset();
  lookupResults = [{ found: true, iqBeneficiaryId: 777, iqAccountId: 8888, iqBeneficiaryName: "Juan Perez" }];
  const d = await setup("d");
  const outD = await link(d.methodId);
  eq([outD.status, calls.lookup, calls.create], ["LINKED", 1, 0], "consulta en vivo encuentra la cuenta: se vincula sin crear");
  eq((await entry(d.methodId)).source, "LIVE_LOOKUP", "origen consulta en vivo");

  // 5-6. not found anywhere: create stays closed until switch and verified contract
  reset();
  const e = await setup("e");
  eq((await link(e.methodId)).createState, "CREATE_DISABLED", "sin configuración no se crea");
  eq(calls.create, 0, "no se llamó a crear");
  await setCreate({ enabled: true, contractVerified: false, dailyLimit: 5 });
  const e2 = await setup("e2");
  eq((await link(e2.methodId)).createState, "CREATE_CONTRACT_UNVERIFIED", "contrato sin verificar no crea");
  eq(calls.create, 0, "tampoco se llamó a crear");
  eq((await db.collection("iqBeneficiaryCreateReservations").where("rootId", "==", rootId).get()).size, 0, "sin reserva si no se puede crear");

  // 7. create allowed: once, then the second method with the same account reuses the reservation
  await setCreate({ enabled: true, contractVerified: true, dailyLimit: 2 }); reset();
  createResult = { outcome: "CREATED", iqBeneficiaryId: 4000, iqAccountId: 9000, iqBeneficiaryName: "Juan Perez", conciliated: true };
  const f = await setup("f");
  const outF = await link(f.methodId);
  eq([outF.status, calls.create], ["LINKED", 1], "se crea y se vincula");
  eq((await entry(f.methodId)).source, "CREATED_IN_IQ", "origen creado en IQ");
  const reservation = (await db.doc(`iqBeneficiaryCreateReservations/${createReservationId(rootId, catalog, iqAccountKey(f.clabe))}`).get()).data();
  eq([reservation.status, reservation.iqBeneficiaryId, reservation.iqAccountId], ["CREATED", 4000, 9000], "reserva cerrada con los ids");
  ok((await activities(f.methodId)).includes("IQ_BENEFICIARIO_CREADO"), "auditoría de creación");
  const f2Id = `${run}-f2-m`;
  await db.doc(`clientBeneficiaryMethods/${f2Id}`).set({ rootId, clientId: f.clientId, beneficiaryId: f.benId, clabe: f.clabe, destinationKind: "CLABE", active: true });
  const outF2 = await link(f2Id);
  eq([outF2.status, calls.create], ["LINKED", 1], "una segunda alta de la misma cuenta no crea otra vez");
  eq((await db.doc(`iqBeneficiaryCreateCounters/${rootId}_${new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(new Date())}`).get()).get("count"), 1, "el contador diario solo cuenta la creación real");

  // 8. daily limit
  reset(); createResult = { outcome: "CREATED", iqBeneficiaryId: 4001, iqAccountId: 9001, iqBeneficiaryName: "Ana", conciliated: true };
  const g = await setup("g");
  eq((await link(g.methodId)).status, "LINKED", "segunda creación del día cabe en el límite de 2");
  reset(); createResult = { outcome: "CREATED", iqBeneficiaryId: 4002, iqAccountId: 9002, iqBeneficiaryName: "Luis", conciliated: true };
  const h = await setup("h");
  const outH = await link(h.methodId);
  eq([outH.status, outH.createState, calls.create], ["PENDING_RETRY", "DAILY_LIMIT_REACHED", 0], "el límite diario detiene la creación sin tocar IQ");
  await setCreate({ enabled: true, contractVerified: true, dailyLimit: 50 });

  // 9. "ya existe" is a link
  reset(); findResult = { found: true, iqBeneficiaryId: 4100, iqAccountId: 9100, iqBeneficiaryName: "Rosa", conciliated: true }; createResult = { outcome: "EXISTS" };
  const i = await setup("i");
  const outI = await link(i.methodId);
  eq([outI.status, (await entry(i.methodId)).iqAccountId, calls.create, calls.find], ["LINKED", 9100, 1, 1], "'ya existe' termina vinculando con una lectura por cuenta, sin bucle de error");
  eq((await db.doc(`iqBeneficiaryCreateReservations/${createReservationId(rootId, catalog, iqAccountKey(i.clabe))}`).get()).get("status"), "CREATED", "la reserva queda cerrada");

  // 10. unknown outcome is never retried
  reset(); createResult = { outcome: "OUTCOME_UNKNOWN" };
  const j = await setup("j");
  const outJ = await link(j.methodId);
  eq([outJ.status, outJ.createState, calls.create], ["PENDING_RETRY", "CREATE_OUTCOME_UNKNOWN", 1], "resultado incierto: solo se vuelve a leer, más tarde");
  ok((await activities(j.methodId)).includes("IQ_BENEFICIARIO_CREACION_INCIERTA"), "auditoría de resultado incierto");
  await db.doc(`clientBeneficiaryMethods/${j.methodId}`).update({ iqLinksByCatalog: admin.firestore.FieldValue.delete() });
  const outJ2 = await link(j.methodId, Date.now() + 20 * 60_000);
  eq([outJ2.createState, calls.create], ["CREATE_OUTCOME_UNKNOWN", 1], "una reserva incierta bloquea un segundo POST");

  // 11. an error thrown while creating is treated as unknown: it is not retried on its own
  reset(); createResult = new Error("IQ_BENEFICIARY_CREATE_CONTRACT_UNVERIFIED");
  const k = await setup("k");
  const outK = await link(k.methodId);
  eq([outK.status, outK.createState, calls.create], ["PENDING_RETRY", "CREATE_OUTCOME_UNKNOWN", 1], "un error de creación no deja la cuenta vinculada ni se reenvía");
  eq((await db.doc(`iqBeneficiaryCreateReservations/${createReservationId(rootId, catalog, iqAccountKey(k.clabe))}`).get()).get("status"), "OUTCOME_UNKNOWN", "reserva incierta");

  // 11b. "not now" from the safety runtime writes nothing and gives the slot back
  reset();
  const frozen = new SafetyRuntime(db, ((at) => () => at)(clock + 1));
  const early = await setup("early");
  const before = (await db.doc(`iqBeneficiaryCreateCounters/${rootId}_${new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(new Date())}`).get()).get("count");
  await linkOrCreateMethod({ methodId: early.methodId, ports, safety: frozen });
  const late = await setup("late");
  const outLate = (await linkOrCreateMethod({ methodId: late.methodId, ports, safety: frozen }))[0];
  eq(outLate.status, "DEFERRED", "dos operaciones en el mismo instante: la segunda se difiere");
  eq(await entry(late.methodId), undefined, "un diferimiento no escribe ningún estado");
  eq((await db.doc(`iqBeneficiaryCreateCounters/${rootId}_${new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(new Date())}`).get()).get("count"), before, "una creación diferida devuelve su lugar del día");

  // 12. kill switch
  await db.doc("automationSafetyControls/master").set({ paused: true });
  reset();
  const l = await setup("l");
  const outL = await link(l.methodId);
  eq([outL.createState, calls.lookup, calls.create], ["SAFETY_KILL_SWITCH", 0, 0], "con el interruptor de emergencia no se toca IQ");
  await db.doc("automationSafetyControls/master").delete();

  // 13. ownership and missing client link
  reset();
  const m = await setup("m", { linked: false });
  eq((await link(m.methodId)).skipped, "NO_IQ_CLIENT_LINK", "cliente sin vínculo IQ: no se hace nada");
  const n = await setup("n", { beneficiaryRoot: "otro-root" });
  eq((await link(n.methodId)).skipped, "OWNERSHIP_MISMATCH", "beneficiario de otro root: no se vincula");
  eq((await entry(n.methodId)), undefined, "sin escritura");


  // ---- second review ----
  const rawEntry = async methodId => (await db.doc(`clientBeneficiaryMethods/${methodId}`).get()).get("iqLinksByCatalog")?.[catalog];
  const entryField = (methodId, field, value) => db.doc(`clientBeneficiaryMethods/${methodId}`).update(new admin.firestore.FieldPath("iqLinksByCatalog", catalog, field), value);
  const redrive = nowMs => redriveCatalog({ catalog, ports, nowMs, safety, spacingMs: 0, limit: 100 });
  const hours = n => Date.now() + n * 3_600_000;

  // The earlier cases opened the runtime circuit on purpose (unknown outcomes); start the new ones from a clean scope.
  for (const name of ["automationSafetyScopes", "automationSafetyEvents"]) for (const doc of (await db.collection(name).get()).docs) await db.recursiveDelete(doc.ref);

  // R1. a temporary stop is not a permanent NOT_FOUND: the master switch comes on and the re-drive links it
  await setMaster(false); reset();
  const r1 = await setup("r1");
  const outR1 = await link(r1.methodId);
  eq([outR1.status, outR1.createState], ["PENDING_RETRY", "IQ_MASTER_OFF"], "interruptor maestro apagado: reintentable");
  eq((await rawEntry(r1.methodId)).attempts, 1, "primer intento");
  await redrive(hours(2));
  eq([calls.lookup, (await rawEntry(r1.methodId)).status], [0, "PENDING_RETRY"], "con el interruptor aún apagado el barrido espera sin tocar IQ");
  await setMaster(true); reset();
  lookupResults = [{ found: true, iqBeneficiaryId: 612, iqAccountId: 6120, iqBeneficiaryName: "Juan Perez" }];
    await redrive(hours(8));
  eq([(await rawEntry(r1.methodId)).status, (await rawEntry(r1.methodId)).iqAccountId], ["LINKED", 6120], "al encender el interruptor, el barrido vincula lo que quedó pendiente");

  // R2. a bulk import behind a kill switch is not lost
  await db.doc("automationSafetyControls/master").set({ paused: true }); reset();
  const bulk = [];
  for (let n = 0; n < 4; n++) bulk.push(await setup(`bulk${n}`));
  for (const item of bulk) eq((await link(item.methodId)).createState, "SAFETY_KILL_SWITCH", "pausa de emergencia: queda pendiente");
  await db.doc("automationSafetyControls/master").delete(); reset();
  lookupResults = [{ found: true, iqBeneficiaryId: 620, iqAccountId: 6200, iqBeneficiaryName: "Juan Perez" }];
  await redrive(hours(8));
  eq(await Promise.all(bulk.map(async item => (await rawEntry(item.methodId)).status)), ["LINKED", "LINKED", "LINKED", "LINKED"], "los 4 se vinculan al reanudar");

  // R3. failed lookups retry up to a cap; waiting for a switch never counts
  const realLookup = ports.liveLookup;
  ports.liveLookup = async () => { calls.lookup++; throw new Error("IQ_UNREACHABLE"); };
  reset();
  const r3 = await setup("r3");
  eq((await link(r3.methodId)).createState, "LOOKUP_FAILED", "consulta fallida: reintentable");
  await entryField(r3.methodId, "attempts", 20);
  const exhausted = await link(r3.methodId, Date.now() + 40 * 60_000);
  eq([exhausted.status, exhausted.createState], ["NOT_FOUND", "RETRY_EXHAUSTED"], "tras el tope deja de reintentar");
  ports.liveLookup = realLookup;
  await setMaster(false);
  const r3b = await setup("r3b");
  await link(r3b.methodId);
  await entryField(r3b.methodId, "attempts", 30);
  const waiting = await link(r3b.methodId, Date.now() + 2 * 3_600_000);
  eq([waiting.status, (await rawEntry(r3b.methodId)).attempts], ["PENDING_RETRY", 1], "esperar un interruptor no consume intentos");
  await setMaster(true); reset();

  // R4. a stale catalog does not make a new beneficiary wait: IQ is read for the account now
  await setCatalogFresh(130);
  reset(); createResult = { outcome: "CREATED", iqBeneficiaryId: 1, iqAccountId: 1, iqBeneficiaryName: "x", conciliated: true };
  const r4 = await setup("r4");
  const outR4 = await link(r4.methodId);
  eq([outR4.status, calls.find, calls.create], ["LINKED", 1, 1], "catálogo viejo: se lee IQ en el momento y se crea");
  reset(); findResult = { found: true, iqBeneficiaryId: 4200, iqAccountId: 9200, iqBeneficiaryName: "Ana", conciliated: true };
  const r4b = await setup("r4b");
  const outR4b = await link(r4b.methodId);
  eq([outR4b.status, (await entry(r4b.methodId)).source, calls.find, calls.create], ["LINKED", "LIVE_LOOKUP", 1, 0], "catálogo viejo y la cuenta ya existe en IQ: se vincula sin crear");
  reset(); findResult = { found: "AMBIGUOUS", candidates: [1, 2] };
  const r4c = await setup("r4c");
  for (const name of ["automationSafetyScopes", "automationSafetyEvents"]) for (const doc of (await db.collection(name).get()).docs) await db.recursiveDelete(doc.ref);
  const outR4c = await link(r4c.methodId);
  eq([outR4c.status, calls.create], ["REVIEW_REQUIRED", 0], "catálogo viejo y varias coincidencias: lo revisa una persona, no se crea");
  await setCatalogFresh(1);

  // R5. the same CLABE under another IQ associate is neither a link nor a review
  await setMaster(false); reset();
  const r5 = await setup("r5");
  await catalogRow(r5.clabe, 7001, 701, "Juan Perez", "Conciliado", 2);
  eq((await link(r5.methodId)).createState, "IQ_MASTER_OFF", "solo hay filas de otro asociado: no hay vínculo");
  const r5b = await setup("r5b");
  await catalogRow(r5b.clabe, 7002, 702, "Juan Perez", "Conciliado", 2);
  await catalogRow(r5b.clabe, 7003, 703, "Juan Perez", "Conciliado", 1);
  const outR5b = await link(r5b.methodId);
  eq([outR5b.status, (await rawEntry(r5b.methodId)).iqBeneficiaryId], ["LINKED", 703], "se vincula con la fila de su asociado, sin revisión falsa");
  await setMaster(true);

  // R6. the nightly sweep does not erase what the trigger found
  const r6 = await setup("r6");
  await db.doc(`clientBeneficiaryMethods/${r6.methodId}`).set({ iqLinksByCatalog: { [catalog]: { status: "LINKED", key: iqAccountKey(r6.clabe), last4: r6.clabe.slice(-4), iqBeneficiaryId: 800, iqAccountId: 8000, source: "LIVE_LOOKUP", nameDiffers: false } } }, { merge: true });
  const r6b = await setup("r6b");
  await db.doc(`clientBeneficiaryMethods/${r6b.methodId}`).set({ iqLinksByCatalog: { [catalog]: { status: "PENDING_RETRY", reason: "IQ_MASTER_OFF", attempts: 1, key: iqAccountKey(r6b.clabe), last4: r6b.clabe.slice(-4), source: "CATALOG" } } }, { merge: true });
  const r6c = await setup("r6c");
  await catalogRow(r6c.clabe, 8100, 810, "Juan Perez", "Conciliado", 1);
  await db.doc(`iqBeneficiaryCatalogState/${rootId}_${catalog}`).set({ methodCursor: null }, { merge: true });
  await linkMethodsToCatalog({ rootId, catalog, limit: 500 });
  const e6 = await rawEntry(r6.methodId);
  eq([e6.status, e6.source, e6.iqAccountId], ["LINKED", "LIVE_LOOKUP", 8000], "el barrido no pisa un vínculo hallado en vivo");
  eq((await rawEntry(r6b.methodId)).status, "PENDING_RETRY", "ni un reintento pendiente");
  const e6c = await rawEntry(r6c.methodId);
  eq([e6c.status, e6c.source], ["LINKED", "CATALOG"], "lo que sí trae el catálogo, el barrido lo vincula");

  // R7. ownership: the beneficiary must belong to the method's client; clients without an IQ link need no beneficiary read
  const r7 = await setup("r7");
  await db.doc(`clientBeneficiaries/${r7.benId}`).update({ clientId: "otro-cliente" });
  eq((await link(r7.methodId)).skipped, "OWNERSHIP_MISMATCH", "beneficiario de otro cliente");
  const r7b = await setup("r7b", { linked: false });
  await db.doc(`clientBeneficiaries/${r7b.benId}`).delete();
  eq((await link(r7b.methodId)).skipped, "NO_IQ_CLIENT_LINK", "cliente sin vínculo IQ: ni se lee el beneficiario");

  // R8. owner 2026-12-01: an account IQ lists only as cancelled is final: not created, not linked, not a review, blocked for dispersions
  const r8 = await setup("r8");
  await catalogRow(r8.clabe, 9100, 910, "Juan Perez", "Cancelado", 1);
  reset();
  const o8 = await link(r8.methodId);
  eq(o8.status, "CANCELLED_IN_IQ", "cuenta cancelada en IQ: estado final");
  eq([calls.create, calls.lookup, calls.find], [0, 0, 0], "no se da de alta ni se consulta IQ");
  const e8 = await rawEntry(r8.methodId);
  eq([e8.status, e8.iqAccountId, e8.createState], ["CANCELLED_IN_IQ", undefined, undefined], "sin ids ni estado de revisión");
  eq((await db.collection("iqBeneficiaryCreateReservations").where("rootId", "==", rootId).get()).docs.filter(d => d.get("last4") === r8.clabe.slice(-4)).length, 0, "ninguna reserva de alta");
  eq((await link(r8.methodId)).skipped, "UNCHANGED", "no se vuelve a evaluar");
  // An older review for the same account is turned into the final state by the normal pass
  const r8b = await setup("r8b");
  await catalogRow(r8b.clabe, 9101, 911, "Juan Perez", "Cancelado", 1);
  await db.doc(`clientBeneficiaryMethods/${r8b.methodId}`).set({ iqLinksByCatalog: { [catalog]: { status: "REVIEW_REQUIRED", candidates: [], key: iqAccountKey(r8b.clabe), last4: r8b.clabe.slice(-4), source: "CREATED_IN_IQ", createState: "ACCOUNT_IN_CATALOG" } } }, { merge: true });
  // A link already made for another account of the same catalog is not touched by the sweep
  const r8c = await setup("r8c");
  await catalogRow(r8c.clabe, 9102, 912, "Juan Perez", "Cancelado", 1);
  await db.doc(`clientBeneficiaryMethods/${r8c.methodId}`).set({ iqLinksByCatalog: { [catalog]: { status: "LINKED", key: iqAccountKey(r8c.clabe), last4: r8c.clabe.slice(-4), iqBeneficiaryId: 912, iqAccountId: 9102, source: "LIVE_LOOKUP" } } }, { merge: true });
  await db.doc(`iqBeneficiaryCatalogState/${rootId}_${catalog}`).set({ methodCursor: null }, { merge: true });
  await linkMethodsToCatalog({ rootId, catalog, limit: 500 });
  const e8b = await rawEntry(r8b.methodId);
  eq([e8b.status, e8b.source, e8b.createState], ["CANCELLED_IN_IQ", "CATALOG", undefined], "la revisión previa pasa a cancelada con la pasada normal");
  eq((await rawEntry(r8c.methodId)).status, "LINKED", "un vínculo hecho en vivo no se baja por un catálogo atrasado");
  // Blocking rule (server): the sending profile's catalog, or any catalog when none is given and nothing is LINKED
  const { isCancelledInIq, CANCELLED_IN_IQ_MESSAGE } = require("../../functions/lib/modules/beneficiaries/iqLinkDomain.js");
  const m8 = { ...(await db.doc(`clientBeneficiaryMethods/${r8.methodId}`).get()).data() };
  ok(isCancelledInIq(m8), "bloqueada en la creación de PAY0");
  ok(isCancelledInIq(m8, catalog), "bloqueada para el perfil que la cancela");
  eq(isCancelledInIq(m8, "iq-group-pay0"), false, "otro catálogo sin respuesta no la bloquea");
  const withOther = { ...m8, iqLinksByCatalog: { ...m8.iqLinksByCatalog, "iq-group-pay0": { status: "LINKED", key: m8.iqLinksByCatalog[catalog].key } } };
  eq(isCancelledInIq(withOther), false, "con otra lista ligada sigue disponible");
  eq(isCancelledInIq(withOther, catalog), true, "pero no por el perfil que la cancela");
  eq(isCancelledInIq({ ...m8, clabe: newClabe() }), false, "un cambio de CLABE quita el bloqueo");
  ok(/cancelada en IQ/.test(CANCELLED_IN_IQ_MESSAGE) && /otra cuenta/.test(CANCELLED_IN_IQ_MESSAGE), "mensaje en español");
  // The three new-dispersion paths ask the rule; the reverse sync of imported dispersions never does
  const fs = require("node:fs"), src = p => fs.readFileSync(require("node:path").resolve(__dirname, "../../functions/src/modules", p), "utf8");
  ok(src("financing/callables.ts").includes("isCancelledInIq(method)"), "creación en PAY0");
  ok(src("iq/dispersionCreationCallables.ts").includes("isCancelledInIq(method, iqCatalogForAlias"), "envío a IQ");
  for (const p of fs.readdirSync(require("node:path").resolve(__dirname, "../../functions/src/modules/iqHistoricalImport"), { recursive: true }).filter(n => String(n).endsWith(".ts"))) {
    ok(!/isCancelledInIq/.test(src("iqHistoricalImport/" + p)), "la sincronización inversa no bloquea: " + p);
  }

  console.log(`PASS vinculación de beneficiarios IQ: ${checks} verificaciones en emulador.`);
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
