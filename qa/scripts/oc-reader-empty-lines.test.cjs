const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
require.extensions[".ts"] = (mod, filename) => {
  mod._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
};
const { recognizeOcFromRows, OC_BLOCKING_ISSUES } = require("../../functions/src/modules/solicitudDocuments/ocRecognition.ts");

function fixture(dr=0, dc=0, invalid=false) {
  const rows=[];
  const put=(r,c,v)=>{ (rows[r-1+dr] ??= [])[c-1+dc]=String(v); };
  for(const [r,c,v] of [
    [2,2,"Orden de Compra"],[4,2,"PROVEEDOR:"],[4,4,"Proveedor QA"],
    [8,2,"Razon Social:"],[8,4,"Cliente QA"],[9,2,"RFC:"],[9,4,"XAXX010101000"],
    [17,2,"Metodo de Pago:"],[17,4,"PPD - Pago en parcialidades o diferido"],
    [18,2,"Moneda"],[18,4,"MXN - Pesos Mexicanos"],
    [22,2,"Cantidad"],[22,3,"Clave Unidad"],[22,4,"Clave Concepto"],[22,5,"Concepto"],
    [22,8,"PRECIO UNITARIO"],[22,9,"Importe"],
    [23,2,1],[23,3,"E48"],[23,4,"72141003"],[23,5,"Servicio QA"],[23,8,42000],[23,9,42000],
    [24,8,0],[24,9,invalid?100:0],[25,8,0],[25,9,0],[26,9,0],[27,9,0],[28,9,0],
    [29,2,"Nota:"],[29,8,"Subtotal:"],[29,9,42000],[30,8,"TASA"],[30,9,0.16],
    [31,8,"IVA:"],[31,9,6720],[32,8,"TOTAL:"],[32,9,48720],
    [45,25,"Dia"],[45,26,"Mes"],[46,25,1],[46,26,"Enero"],
  ]) put(r,c,v);
  return rows;
}
for (const [dr,dc] of [[0,0],[3,0],[0,4],[7,3]]) {
  const result=recognizeOcFromRows(fixture(dr,dc),"XLSX",{}, {preserveGridValues:true});
  assert.deepEqual(result.issues.filter(x=>OC_BLOCKING_ISSUES.has(x)),[]);
  assert.equal(result.candidate.items.length,1);
  assert.equal(result.candidate.items[0].amount,42000);
  assert.equal(result.candidate.total,48720);
}
const bad=recognizeOcFromRows(fixture(0,0,true),"XLSX",{}, {preserveGridValues:true});
assert.ok(bad.issues.some(x=>OC_BLOCKING_ISSUES.has(x)));
console.log("PASS: blank zero rows, displaced cells, genuine invalid row");
