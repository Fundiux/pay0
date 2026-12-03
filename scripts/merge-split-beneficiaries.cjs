#!/usr/bin/env node
'use strict';
// One-time repair: one card per person in each client. Default is a dry run (nothing is written).
//   node scripts/merge-split-beneficiaries.cjs                       dry run: counts only
//   PAY0_CONFIRM_MERGE=YES node scripts/merge-split-beneficiaries.cjs --apply   writes, after a local backup
// Production needs the owner's ok. The backup holds full account numbers: it goes to the ignored __untracked_archive/.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const admin = require(path.join(root, 'functions/node_modules/firebase-admin'));
const lib = path.join(root, 'functions/lib/modules/beneficiaries/beneficiaryMerge.js');
const apply = process.argv.includes('--apply');
const projectId = process.env.GCLOUD_PROJECT || 'pay-0-system';
if (apply && process.env.PAY0_CONFIRM_MERGE !== 'YES') { console.error('Falta PAY0_CONFIRM_MERGE=YES'); process.exit(2); }
admin.initializeApp({ projectId });
const db = admin.firestore();
const { loadMergeInputs, planFromInputs, applyMergeGroup } = require(lib);

(async () => {
  const input = await loadMergeInputs(db);
  const plan = planFromInputs(input);
  const toDo = plan.filter(group => !group.review);
  const report = { grupos: plan.length, aRevision: plan.length - toDo.length, metodosAMover: toDo.reduce((n, g) => n + g.moves.length, 0), tarjetasAApagar: toDo.reduce((n, g) => n + g.switchOff.length, 0) };
  console.log(JSON.stringify({ proyecto: projectId, modo: apply ? 'APLICAR' : 'ENSAYO', ...report }));
  for (const group of plan.filter(g => g.review)) console.log(`REVISION ${group.review}: ${group.name}`);
  if (!apply) return;
  const ids = new Set(toDo.flatMap(g => [g.target, ...g.switchOff])), moved = new Set(toDo.flatMap(g => g.moves.map(m => m.methodId)));
  const backup = { at: new Date().toISOString(), projectId, beneficiaries: {}, methods: {} };
  for (const id of ids) backup.beneficiaries[id] = (await db.doc(`clientBeneficiaries/${id}`).get()).data() ?? null;
  for (const id of moved) backup.methods[id] = (await db.doc(`clientBeneficiaryMethods/${id}`).get()).data() ?? null;
  const dir = path.join(root, '__untracked_archive', `unificacion-beneficiarios-${new Date().toISOString().slice(0, 10)}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `respaldo-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(backup, (k, v) => v && typeof v === 'object' && typeof v.toDate === 'function' ? { __ts: v.toDate().toISOString() } : v));
  console.log(`Respaldo: ${file}`);
  const counts = {};
  for (const group of toDo) { const result = await applyMergeGroup(db, group); counts[result] = (counts[result] || 0) + 1; }
  console.log(JSON.stringify({ resultado: counts }));
})().then(() => process.exit(0)).catch(error => { console.error(error.message); process.exit(1); });
