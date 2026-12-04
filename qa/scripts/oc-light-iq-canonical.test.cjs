const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const ExcelJS = require("exceljs");

require.extensions[".ts"] = (module, filename) => {
  module._compile(ts.transpileModule(fs.readFileSync(filename,"utf8"),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
  }).outputText,filename);
};
const {prepareOrdenCompraWithPreview,prepareOrdenCompraAttachments} = require("../../src/lib/prepareOrdenCompraAttachment.ts");
const {iqSubtotalRow} = require("../../src/lib/iqCanonicalOcFormat.ts");
const limit=1024*1024;
const long="Servicio de mantenimiento preventivo y correctivo de equipos, revisión de componentes y reemplazo de piezas conforme a las especificaciones técnicas. ".repeat(5);
const amount=cell=>cell.formula?cell.result:cell.value;
const description=i=>i===0?long:"Concepto "+(i+1);
const rows=[1,12,13,30,50,100];

function sourceIq(book,name,count,discrepancy=false){
  const s=book.addWorksheet(name);
  const footer=13+count; // deliberately no spacer; must be safely relocated
  const values={A1:"ORDEN DE COMPRA",A3:"P R O V E E D O R :",A4:"Razón Social",C4:"Proveedor QA",
    A6:"C L I E N T E :",A7:"Razón Social",C7:"Cliente QA",K7:"XAXX010101000",
    M9:"Método de Pago",N9:"PUE",N8:"G03",N10:"03",
    H12:"Concepto",N12:"Cantidad",O12:"Tasa IVA",P12:"Precio Unitario",Q12:"Importe",
    [`A${footer}`]:"OBSERVACIONES",[`A${footer+1}`]:"Conservar observaciones",
    [`N${footer}`]:"Moneda",[`N${footer+1}`]:"MXN",[`O${footer}`]:"Subtotal",
    [`Q${footer}`]:discrepancy?4585.48:count*100,[`O${footer+1}`]:"IVA",
    [`Q${footer+1}`]:discrepancy?733.68:count*16,[`O${footer+2}`]:"Total",
    [`Q${footer+2}`]:discrepancy?5319.15:count*116};
  Object.entries(values).forEach(([address,value])=>{s.getCell(address).value=value;});
  for(let i=0;i<count;i++){
    const r=13+i;
    const fields={A:i+1,B:"E48",D:"72101500",H:description(i),N:discrepancy?2:1,O:0.16,P:discrepancy?2292.738:100,Q:discrepancy?4585.476:100};
    Object.entries(fields).forEach(([col,value])=>{s.getCell(col+r).value=value;});
    for(const [left,right] of [["B","C"],["D","F"],["H","M"]])s.mergeCells(left+r+":"+right+r);
  }
  s.mergeCells(`A${footer}:M${footer}`);
  s.mergeCells(`A${footer+1}:M${footer+2}`);
  s.mergeCells(`N${footer+1}:N${footer+2}`);
  for(let i=0;i<3;i++)s.mergeCells(`O${footer+i}:P${footer+i}`);
  return s;
}
function sourceLegacy(book,name,count){
  const s=book.addWorksheet(name);
  s.addRows([
    ["Proveedor","Proveedor QA"],["Cliente","Cliente QA"],["RFC del cliente","XAXX010101000"],
    ["Método de pago","PUE"],["Moneda","MXN"],
    ["Clave Unidad","Clave Concepto","Concepto","Cantidad","Precio Unitario","Importe"],
    ...Array.from({length:count},(_,i)=>["E48","72101500",description(i),1,100,100]),
    ["Subtotal",count*100],["IVA",count*16],["Total",count*116],
  ]);
  return s;
}
async function check(attachment,count,expectedTotal,discrepancy=false){
  assert.ok(attachment.size<limit,"archivo superior a 1 MB");
  const out=new ExcelJS.Workbook();await out.xlsx.load(await attachment.arrayBuffer());
  assert.equal(out.worksheets.length,1);
  const [s]=out.worksheets;
  const footer=iqSubtotalRow(count),slots=Math.max(12,count);
  assert.equal(s.name,"Orden de Compra");
  assert.equal(s.rowCount,footer+2);
  assert.equal(s.pageSetup.orientation,"landscape");
  assert.equal(s.pageSetup.scale,69);
  assert.equal(s.views[0].showGridLines,false);
  assert.equal(s.getColumn(1).width,4.625);
  assert.equal(s.getColumn(13).width,15.625);
  assert.equal(s.getColumn(17).width,13.625);
  assert.equal(s.getCell("A1").font.name,"Aptos");
  assert.equal(s.getCell("A1").font.size,20);
  assert.equal(s.getCell("A1").fill.fgColor.argb,"FF17324D");
  assert.equal(s.getCell("A3").fill.fgColor.argb,"FF0F6B78");
  assert.equal(s.getCell("H12").fill.fgColor.argb,"FF244A68");
  assert.equal(s.getCell("A13").fill.fgColor.argb,"FFFFFFFF");
  assert.equal(s.getCell("A14").fill.fgColor.argb,"FFF5F7F9");
  assert.equal(s.getCell("A13").border.bottom.color.argb,"FFAAB7C4");
  assert.equal(s.getCell("D9").text.trim(),"Colonia");
  assert.equal(s.getCell("K8").text.trim(),"Núm. int.");
  assert.ok(s.getRow(13).height>35.1,"descripción larga sin expansión de altura");
  assert.equal(s.getRow(footer-1).height,5.1);
  const merges=new Set(s.model.merges);
  assert.equal(merges.size,29+3*slots);
  for(let r=13;r<=footer-2;r++)for(const [left,right] of [["B","C"],["D","F"],["H","M"]]){
    assert.ok(merges.has(left+r+":"+right+r),"falta combinación de concepto "+r);
  }
  assert.ok(merges.has(`A${footer+1}:M${footer+2}`));
  assert.equal(String(s.getCell(`H${12+count}`).value).trimEnd(),description(count-1).trimEnd());
  assert.equal(s.getCell(`O${footer}`).value,"Subtotal");
  assert.equal(s.getCell(`O${footer+1}`).value,"IVA");
  assert.equal(s.getCell(`O${footer+2}`).value,"Total");
  assert.equal(amount(s.getCell(`Q${footer+2}`)),expectedTotal);
  if(discrepancy){
    assert.equal(s.getCell("Q13").value,4585.476,"no redondear silenciosamente el importe original");
    assert.equal(s.getCell(`Q${footer+2}`).formula,undefined,"no crear fórmula que cambie el total");
    assert.equal(s.getCell(`A${footer+1}`).value,"Conservar observaciones");
  }else{
    assert.equal(s.getCell("Q13").result,100);
    assert.equal(s.getCell(`Q${footer}`).result,count*100);
    assert.equal(s.getCell(`Q${footer+2}`).result,expectedTotal);
  }
}
async function main(){
  for(const count of rows)for(const [name,build] of [["iq",sourceIq],["legacy",sourceLegacy]]){
    const book=new ExcelJS.Workbook();build(book,name,count);
    const original=new File([await book.xlsx.writeBuffer()],name+"-"+count+".xlsx");
    const {attachment,parsed}=await prepareOrdenCompraWithPreview(original,limit);
    assert.equal(parsed.total,count*116);
    await check(attachment,count,count*116);
    console.log("PASS",name,count,attachment.size);
  }
  const mixed=new ExcelJS.Workbook();
  sourceIq(mixed,"IQ original",13);sourceLegacy(mixed,"Otro proveedor",30);
  const batch=await prepareOrdenCompraAttachments(new File([await mixed.xlsx.writeBuffer()],"batch.xlsx"),limit);
  assert.deepEqual(batch.map(row=>row.sheetName),["IQ original","Otro proveedor"]);
  for(const [i,count] of [13,30].entries()){
    assert.ok(batch[i].attachment,batch[i].error);
    await check(batch[i].attachment,count,count*116);
  }
  const difference=new ExcelJS.Workbook();sourceIq(difference,"Diferencia de redondeo",1,true);
  const {attachment}=await prepareOrdenCompraWithPreview(new File([await difference.xlsx.writeBuffer()],"diferencia.xlsx"),limit);
  await check(attachment,1,5319.15,true);
  // Optional real-file smoke: never commit operational customer documents.
  if(process.argv[2]){
    const original=new File([fs.readFileSync(process.argv[2])],"orden-real.xlsx");
    const result=await prepareOrdenCompraWithPreview(original,limit);
    const wb=new ExcelJS.Workbook();await wb.xlsx.load(await result.attachment.arrayBuffer());
    assert.equal(wb.worksheets[0].name,"Orden de Compra");
    assert.ok(result.attachment.size<limit);
    console.log("PASS real-file",result.attachment.size,"bytes; total",result.parsed.total);
    if(process.argv[3])fs.writeFileSync(process.argv[3],Buffer.from(await result.attachment.arrayBuffer()));
  }
  console.log("PASS OC Light IQ 2026");
}
main().catch(error=>{console.error(error);process.exitCode=1;});
