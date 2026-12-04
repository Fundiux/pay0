const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const ExcelJS = require("exceljs");

require.extensions[".ts"] = (module, filename) => {
  module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
};
const { recognizeOcFromRows, OC_BLOCKING_ISSUES } = require("../../functions/src/modules/solicitudDocuments/ocRecognition.ts");
const { prepareOrdenCompraWithPreview } = require("../../src/lib/prepareOrdenCompraAttachment.ts");

const amount = 42000, iva = 6720, total = 48720;
function fixture(rowOffset = 0, colOffset = 0, invalid = false) {
  const rows = [];
  const put = (r, c, v) => {
    const row = rows[r - 1 + rowOffset] ??= [];
    row[c - 1 + colOffset] = String(v);
  };
  for (const [r, c, v] of [
    [2,2,"Orden de Compra"], [4,2,"PROVEEDOR:"], [4,4,"Proveedor QA"],
    [6,7,"FECHA:"],[6,8,"2026-12-04"], [8,2,"Razon Social:"],[8,4,"Cliente QA"],
    [9,2,"RFC:"],[9,4,"XAXX010101000"],[17,2,"Metodo de Pago:"],[17,4,"PPD - Pago en parcialidades o diferido"],
    [18,2,"Moneda"],[18,4,"MXN - Pesos Mexicanos"],
    [22,2,"Cantidad"],[22,3,"Clave Unidad"],[22,4,"Clave Concepto"],[22,5,"Concepto"],[22,8,"PRECIO UNITARIO"],[22,9,"Importe"],
    [23,2,1],[23,3,"E48"],[23,4,"72141003"],[23,5,"Servicio de mantenimiento"],[23,8,amount],[23,9,amount],
    [24,8,0],[24,9,invalid?100:0],[25,8,0],[25,9,0],[26,9,0],[27,9,0],[28,9,0],
    [29,2,"Nota:"],[29,8,"Subtotal:"],[29,9,amount],[30,8,"TASA"],[30,9,0.16],
    [31,8,"IVA:"],[31,9,iva],[32,8,"TOTAL:"],[32,9,total],
    [45,25,"Dia"],[45,26,"Mes"],[45,27,"Año"],[45,29,"Metodo de pago"],[45,30,"Forma de Pago"],[45,32,"Proveedor"],
    [46,25,1],[46,26,"Enero"],[46,27,2017],[47,29,"PUE - Pago en una sola exhibicion"],
  ]) put(r,c,v);
  return rows;
}
function check(rows) {
  const result=recognizeOcFromRows(rows,"XLSX",{}, {preserveGridValues:true});
  assert.deepEqual(result.issues.filter(x=>OC_BLOCKING_ISSUES.has(x)),[]);
  assert.equal(result.candidate.items.length,1);
  assert.equal(result.candidate.items[0].amount,amount);
  assert.equal(result.candidate.total,total);
}
async function main() {
  for(const [r,c] of [[0,0],[3,0],[0,4],[7,3]]) check(fixture(r,c));
  const splitCurrency = fixture();
  splitCurrency[21][9] = splitCurrency[21][8]; delete splitCurrency[21][8];
  splitCurrency[22][9] = splitCurrency[22][8];
  splitCurrency[22][8] = splitCurrency[22][7];
  splitCurrency[22][7] = "$";
  check(splitCurrency);
  const bad=recognizeOcFromRows(fixture(0,0,true),"XLSX",{}, {preserveGridValues:true});
  assert.ok(bad.issues.some(x=>OC_BLOCKING_ISSUES.has(x)),"no ocultar importes reales incompletos");
  for(const [r,c] of [[0,0],[3,4]]) {
    const wb=new ExcelJS.Workbook(), sheet=wb.addWorksheet("OC");
    fixture(r,c).forEach((row,i)=>row.forEach((value,j)=> {
      sheet.getCell(i+1,j+1).value = /^\d+(?:\.\d+)?$/.test(value) && j!==3+c ? Number(value):value;
    }));
    sheet.getCell(23+r,9+c).value={formula:sheet.getCell(23+r,2+c).address+"*"+sheet.getCell(23+r,8+c).address,result:amount};
    for(let n=24;n<=28;n++)sheet.getCell(n+r,9+c).value={formula:"0",result:0};
    const file=new File([await wb.xlsx.writeBuffer()],"regression.xlsx");
    const {attachment,parsed}=await prepareOrdenCompraWithPreview(file,1024*1024);
    assert.equal(parsed.total,total);
    assert.ok(attachment.size<1024*1024);
    const out=new ExcelJS.Workbook();await out.xlsx.load(await attachment.arrayBuffer());
    assert.equal(out.worksheets[0].name,"Orden de Compra");
    assert.equal(out.worksheets[0].getCell("H13").text,"Servicio de mantenimiento");
  }
  // Supply the original operational files locally; no real customer files are committed.
  for(const path of process.argv.slice(2)){
    const file=new File([fs.readFileSync(path)],path.split(/[\\/]/).pop());
    const {attachment,parsed}=await prepareOrdenCompraWithPreview(file,1024*1024);
    assert.equal(parsed.total,total);
    assert.ok(attachment.size<1024*1024);
    console.log("PASS real OC",file.name);
  }
  console.log("PASS zero rows, shifted grids, invalid amounts and XLSX output");
}
main().catch(error=>{console.error(error);process.exitCode=1;});
