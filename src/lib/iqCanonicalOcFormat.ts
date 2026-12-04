import type { Alignment, Borders, CellValue, Font, Style, Worksheet } from "exceljs";

// Visual specification transcribed from FORMATO OFICIAL OC 2026.xlsx,
// SHA-256 3ee6b862400083afc9cc205970f616c0fa1539689a03913c83d016e2af2201f9.
// No sample customer, catalogue, or financial data is embedded.
export const IQ_CANONICAL_SHEET = "Orden de Compra";
export const IQ_FIRST_ITEM = 13;
export const IQ_MIN_ITEMS = 12;
export const iqSubtotalRow = (count: number) => IQ_FIRST_ITEM + Math.max(IQ_MIN_ITEMS, count) + 1;

type Spec = [number, number, number, number, string];
const specs: Record<number, Spec> = {
  1:[3,0,0,0,""], 4:[9,6,5,0,"c"], 5:[9,3,5,0,"c"], 6:[5,5,5,0,"lm"], 7:[7,7,12,0,"cw"], 8:[4,7,13,0,"cw"], 9:[7,7,11,0,"cw"], 10:[4,7,11,0,"cw"], 11:[11,5,8,0,"c"], 12:[4,7,14,0,"cw"], 13:[5,8,5,49,"lmiu"], 14:[13,0,17,0,"u"], 15:[9,6,5,4,"cu"], 16:[9,6,5,9,"csu"], 17:[9,6,5,0,"u"], 18:[9,3,5,0,"lwu"], 19:[9,3,5,4,"cu"], 20:[9,3,5,9,"csu"], 21:[9,3,5,0,"u"], 22:[9,6,5,164,"h"], 23:[9,3,5,164,"h"], 24:[3,0,0,0,"h"], 25:[12,0,5,164,"h"], 26:[1,2,5,164,"h"], 27:[11,6,5,14,"cmuh"], 28:[11,5,5,0,"cm"],
  35:[5,8,8,49,"lmiu"], 36:[10,8,10,49,"lmiu"], 37:[10,8,9,49,"lmiu"], 38:[9,3,8,0,"lwu"], 39:[9,3,9,0,"lwu"], 40:[9,6,8,0,"lwu"], 41:[9,6,9,0,"lwu"], 42:[2,2,19,0,"cm"], 43:[2,2,20,0,"cm"], 44:[2,2,21,0,"cm"], 45:[1,4,8,0,"li"], 46:[1,4,10,0,"li"], 47:[1,4,9,0,"li"], 48:[10,8,8,0,"lmih"], 49:[10,8,10,0,"lmih"], 50:[10,8,9,0,"lmih"], 51:[5,6,8,14,"lmiu"], 52:[5,6,10,14,"lmiu"], 53:[5,6,9,14,"lmiu"], 54:[5,6,8,0,"lmiu"], 55:[5,6,10,0,"lmiu"], 56:[5,6,9,0,"lmiu"], 57:[11,8,8,49,"lmiu"], 58:[11,8,10,49,"lmiu"], 59:[11,8,9,49,"lmiu"], 60:[5,5,5,0,"lm"], 61:[10,5,5,0,"lm"], 62:[5,5,8,0,"lm"], 63:[10,5,9,0,"lm"], 64:[5,8,8,0,"cmu"], 65:[10,8,9,0,"cmu"], 66:[1,2,17,164,"cmu"], 67:[1,2,18,164,"cmu"], 68:[9,6,10,0,"lwu"], 69:[9,3,10,0,"lwu"], 70:[3,6,3,0,"ltwiu"], 71:[3,6,1,0,"ltwiu"], 72:[3,6,6,0,"ltwiu"], 73:[3,6,4,0,"ltwiu"], 74:[3,6,2,0,"ltwiu"], 75:[3,6,7,0,"ltwiu"], 76:[9,3,8,0,"lwsu"], 77:[9,3,10,0,"lwsu"], 78:[9,3,9,0,"lwsu"], 79:[5,5,8,0,"lmw"], 80:[10,5,9,0,"lmw"], 81:[5,8,10,49,"lmiu"], 82:[5,8,9,49,"lmiu"], 83:[10,8,8,0,"lmiu"], 84:[10,8,10,0,"lmiu"], 85:[10,8,9,0,"lmiu"], 86:[7,7,11,0,"cw"], 87:[7,7,14,0,"cw"], 88:[7,7,15,0,"cw"], 89:[7,7,16,0,"cw"], 90:[4,7,14,0,"cw"], 91:[4,7,15,0,"cw"], 92:[4,7,16,0,"cw"], 93:[5,8,8,0,"lmih"], 94:[5,8,10,0,"lmih"], 95:[5,8,9,0,"lmih"], 96:[1,2,5,0,"c"], 97:[11,5,5,0,"c"], 98:[11,5,8,0,"c"], 99:[11,5,9,0,"c"],
};
const repeat = (n: number, value: number) => Array<number>(n).fill(value);
const rowStyles: Record<number, number[]> = {
  1:[42,...repeat(15,43),44], 2:[], 3:[45,...repeat(15,46),47],
  4:[60,61,57,...repeat(11,58),59,28,27], 5:[], 6:[45,...repeat(15,46),47],
  7:[62,63,35,36,36,36,36,36,37,6,64,65,6,51,52,52,53],
  8:[62,63,35,81,81,81,81,82,6,13,6,13,6,51,52,52,53],
  9:[62,63,13,6,83,84,84,85,6,93,94,95,6,54,55,55,56],
  10:[79,80,48,49,49,49,49,50,6,48,49,50,6,54,55,55,56],
  11:repeat(17,1), 12:[7,86,86,90,91,92,12,87,88,88,88,88,89,10,10,9,8],
  13:[4,40,41,40,68,41,14,68,68,68,68,68,41,15,16,17,22],
  14:[5,38,39,76,77,78,18,69,69,69,69,69,39,19,20,21,23],
  25:[...repeat(16,1),24],
  26:[45,...repeat(11,46),47,11,98,99,25],
  27:[70,...repeat(11,71),72,66,97,97,25],
  28:[73,...repeat(11,74),75,67,96,96,26],
};
const fontSpecs: Record<number,[number,string,boolean?]> = {
  1:[11,"FFFFFFFF",true],2:[20,"FFFFFFFF",true],3:[10,"FF000000"],
  4:[10,"FFFFFFFF",true],5:[10,"FF263746",true],7:[10,"FFFFFFFF",true],
  9:[10,"FF263746"],10:[10,"FF263746",true],11:[11,"FF263746",true],
  12:[11,"FF000000",true],13:[10,"FF44506A"],
};
// Theme 3 dark-2 tint 0.89999084444715716 resolved against the official
// theme's 0E2841 (not against ExcelJS's default Office theme).
const fills: Record<number,string> = {2:"FF17324D",3:"FFF5F7F9",4:"FF0F6B78",5:"FFE8EEF3",6:"FFFFFFFF",7:"FF244A68",8:"FFDCEAF7"};
const borderSpecs: Record<number,string[]> = {
  0:[],1:["t"],2:["b"],3:["l","t"],4:["l","b"],5:["l","r","t","b"],
  6:["r","t"],7:["r","b"],8:["l","t","b"],9:["r","t","b"],10:["t","b"],
  11:["lW","rW","tD","b"],12:["lD","tD"],13:["rD","tD"],14:["lW","tD","b"],
  15:["tD","b"],16:["rW","tD","b"],17:["l","r","t"],18:["l","r","b"],
  19:["lN","tN","bN"],20:["tN","bN"],21:["rN","tN","bN"],
};
const borderSides = { l:"left",r:"right",t:"top",b:"bottom" } as const;
const borderColors: Record<string,string> = {W:"FFFFFFFF",D:"FF17324D",N:"FF002060"};
const formats: Record<number,string> = {0:"General",4:"#,##0.00",9:"0%",14:"mm-dd-yy",49:"@",164:'_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)'};
function makeStyle(id: number): Partial<Style> {
  const [fontId, fillId, borderId, format, flags] = specs[id];
  const [size, argb, bold] = fontSpecs[fontId];
  const font: Partial<Font> = {name:"Aptos", family:2, size, color:{argb}, ...(bold ? {bold:true} : {})};
  const border: Partial<Borders> = {};
  for (const part of borderSpecs[borderId]) {
    const side = borderSides[part[0] as keyof typeof borderSides];
    border[side] = {style:"thin",color:{argb:borderColors[part[1]] || "FFAAB7C4"}};
  }
  const alignment: Partial<Alignment> = {};
  if (flags.includes("l")) alignment.horizontal="left";
  if (flags.includes("c")) alignment.horizontal="center";
  if (flags.includes("m")) alignment.vertical="middle";
  if (flags.includes("t")) alignment.vertical="top";
  if (flags.includes("w")) alignment.wrapText=true;
  if (flags.includes("s")) alignment.shrinkToFit=true;
  if (flags.includes("i")) alignment.indent=1;
  return {
    font, border, alignment, numFmt:formats[format],
    ...(fillId ? {fill:{type:"pattern" as const,pattern:"solid" as const,fgColor:{argb:fills[fillId]}}} : {fill:{type:"pattern" as const,pattern:"none" as const}}),
    ...(flags.includes("u") || flags.includes("h") ? {protection:{locked:!flags.includes("u"),hidden:flags.includes("h")}} : {}),
  };
}

const headerMerges = ["A1:Q1","A3:Q3","A4:B4","C4:O4","A6:Q6","A7:B7","C7:I7","K7:L7","N7:Q7",
  "A8:B8","C8:H8","N8:Q8","A9:B9","E9:H9","J9:L9","N9:Q9","A10:B10","C10:H10","J10:L10","N10:Q10","B12:C12","D12:F12","H12:M12"];
const labels: Record<string,string> = {
  A1:"ORDEN DE COMPRA",A3:"P R O V E E D O R :",A4:" Razón Social",P4:"Fecha",A6:"C L I E N T E :",
  A7:" Razón Social",J7:" R.F.C.",M7:" Régimen Fiscal",A8:" Calle",I8:" Núm. Ext.",K8:" Núm. int.",M8:" Uso del CFDI",
  A9:" Código postal",D9:" Colonia",I9:" Municipio",M9:" Método de Pago",A10:" Localidad",I10:" Estado",M10:" Forma de Pago",
  A12:"No.",B12:"Unidad de Medida",D12:"Clave Productos y Servicios",G12:"No. de Identificación",H12:"Concepto",N12:"Cantidad",O12:"Tasa IVA",P12:"Precio Unitario",Q12:"Importe",
};
const widths = [4.625,9.625,10.625,10.625,10.625,10.625,11.625,10.625,10.625,10.625,10.625,10.625,15.625,11.625,6,8.625,13.625];
const heights: Record<number,number> = {1:35.1,2:5.1,3:15,4:24.95,5:5.1,6:15,7:20.1,8:20.1,9:20.1,10:20.1,11:5.1,12:27.95,13:35.1,14:35.1,25:5.1,26:20.1,27:20.1,28:20.1};
const normalized = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toUpperCase().replace(/[^A-Z0-9]/g,"");

function rangeCoordinates(range: string) {
  const m = /^([A-Q])(\d+):([A-Q])(\d+)$/.exec(range);
  if (!m) throw new Error("La OC contiene una combinación fuera del formato oficial: "+range);
  return {left:m[1].charCodeAt(0)-64,top:Number(m[2]),right:m[3].charCodeAt(0)-64,bottom:Number(m[4])};
}
function addMerge(sheet: Worksheet, range: string, existing: Set<string>) {
  if (existing.has(range)) return;
  const {left,top,right,bottom} = rangeCoordinates(range);
  for (let r=top;r<=bottom;r++) for (let c=left;c<=right;c++) {
    if (r===top && c===left) continue;
    const cell=sheet.getCell(r,c);
    if (cell.value != null && cell.value !== "") throw new Error("No se puede combinar "+range+" sin perder datos en "+cell.address);
  }
  sheet.mergeCells(range);
  existing.add(range);
}
function putLabel(sheet: Worksheet, address: string, value: string) {
  const cell=sheet.getCell(address);
  if (cell.value != null && cell.text.trim() && normalized(cell.text)!==normalized(value)) {
    throw new Error("El encabezado de la OC no coincide con el formato oficial: "+address);
  }
  cell.value=value;
}
function footerMerges(row: number) {
  return [`A${row}:M${row}`,`A${row+1}:M${row+2}`,`N${row+1}:N${row+2}`,
    ...[row,row+1,row+2].map(r=>`O${r}:P${r}`)];
}
function lineMerges(row:number) {
  return [`B${row}:C${row}`,`D${row}:F${row}`,`H${row}:M${row}`];
}
function shiftFooter(sheet: Worksheet, from: number, to: number) {
  if (from===to) return;
  const saved: {offset:number,column:number,value:CellValue,note:ReturnType<Worksheet["getCell"]>["note"]}[]=[];
  // Do not relocate a footer if a formula elsewhere still depends on its old address.
  sheet.eachRow((row,number)=>{
    if(number>=from && number<=from+2)return;
    row.eachCell(cell=>{
      if(cell.master!==cell || !cell.formula)return;
      const references=cell.formula.matchAll(/\$?[A-Z]{1,3}\$?(\d+)/gi);
      for(const reference of references){
        const r=Number(reference[1]);
        if(r>=from && r<=from+2)throw new Error("La fórmula "+cell.address+" depende de los totales que necesitan desplazarse.");
      }
    });
  });
  for (let r=from;r<=from+2;r++) for (let c=1;c<=17;c++) {
    const cell=sheet.getCell(r,c);
    if (cell.master!==cell || cell.value==null) continue;
    // References to moved footer rows must never retain stale coordinates.
    // Keep the original cached values; exact arithmetic formulas are restored below.
    const value=cell.formula ? cell.result : cell.value;
    if (value==null) throw new Error("Falta el resultado de "+cell.address);
    saved.push({offset:r-from,column:c,value:value as CellValue,note:cell.note});
  }
  for (let r=from+3;r<=to+2;r++) for(let c=1;c<=17;c++) {
    if(sheet.getCell(r,c).value!=null) throw new Error("La OC contiene datos después del bloque de totales.");
  }
  for(const range of [...sheet.model.merges]) {
    const {top,bottom}=rangeCoordinates(range);
    if(bottom<from || top>from+2) continue;
    if(top<from || bottom>from+2) throw new Error("Combinación incompatible con el bloque de totales: "+range);
    sheet.unMergeCells(range);
  }
  for(let r=from;r<=from+2;r++) for(let c=1;c<=17;c++) {
    const cell=sheet.getCell(r,c);
    cell.value=null;
    if(cell.note)cell.note=undefined as unknown as typeof cell.note;
  }
  for(const {offset,column,value,note} of saved) {
    const cell=sheet.getCell(to+offset,column);
    cell.value=value;
    if(note)cell.note=note;
  }
}
const cents = (n:number) => Math.round(Number((n*100).toPrecision(12)))/100;
const numeric = (v:unknown):number|null => typeof v==="number" && Number.isFinite(v) ? v : null;
function result(sheet: Worksheet,address:string) {
  const cell=sheet.getCell(address);
  return numeric(cell.formula ? cell.result : cell.value);
}
function exact(a:number,b:number) {return Math.abs(a-b)<1e-9;}
function restoreArithmetic(sheet:Worksheet,subtotal:number) {
  const last=subtotal-2;
  let sum=0, vat=0, valid=true, vatValid=true;
  const vatTerms:string[]=[];
  for(let r=13;r<=last;r++){
    const description=sheet.getCell(`H${r}`).text.trim();
    const q=sheet.getCell(`Q${r}`);
    if(!description) {
      if(q.value==null) q.value={formula:`IF(OR(N${r}="",P${r}=""),0,ROUND(N${r}*P${r},2))`,result:0};
      const emptyAmount=result(sheet,`Q${r}`);
      if(emptyAmount!==null && !exact(emptyAmount,0)) valid=false;
      continue;
    }
    const quantity=result(sheet,`N${r}`),price=result(sheet,`P${r}`),amount=result(sheet,`Q${r}`);
    if(amount===null){valid=false;vatValid=false;continue;}
    sum+=amount;
    if(!q.formula && quantity!==null && price!==null && exact(amount,cents(quantity*price))) {
      q.value={formula:`IF(OR(N${r}="",P${r}=""),0,ROUND(N${r}*P${r},2))`,result:amount};
    }
    const rateCell=sheet.getCell(`O${r}`);
    // A percent is converted only when explicitly represented as a numeric percent.
    if(typeof rateCell.value==="string" && /^\s*\d+(?:\.\d+)?%\s*$/.test(rateCell.value)) {
      rateCell.value=Number.parseFloat(rateCell.value)/100;
    } else if(typeof rateCell.value==="string" && /^\s*(?:0(?:\.\d+)?|1(?:\.0+)?)\s*$/.test(rateCell.value)) {
      rateCell.value=Number(rateCell.value);
    }
    const rate=result(sheet,`O${r}`);
    if(rate===null || rate<0 || rate>1){vatValid=false;continue;}
    vat+=cents(amount*rate);
    vatTerms.push(`IF(ISNUMBER(O${r}),ROUND(Q${r}*O${r},2),0)`);
  }
  const sub=result(sheet,`Q${subtotal}`),iva=result(sheet,`Q${subtotal+1}`),total=result(sheet,`Q${subtotal+2}`);
  const set=(row:number,formula:string,value:number)=>{const cell=sheet.getCell(`Q${row}`); if(!cell.formula)cell.value={formula,result:value};};
  // Never silently correct a source amount or create a formula that recalculates
  // to a different amount, even when the source differs by one cent.
  if(valid && sub!==null && exact(sum,sub))set(subtotal,`SUM(Q13:Q${last})`,sub);
  if(vatValid && vatTerms.length && iva!==null && exact(vat,iva)){
    const formula=vatTerms.join("+");
    if(formula.length<=8192)set(subtotal+1,formula,iva);
  }
  if(sub!==null && iva!==null && total!==null && exact(cents(sub+iva),total))set(subtotal+2,`Q${subtotal}+Q${subtotal+1}`,total);
}
function wrappedLines(text:string,characters:number) {
  return text.split(/\r?\n/).reduce((sum,line)=>sum+Math.max(1,Math.ceil(line.length/characters)),0);
}

/** Apply the official visual grid to an already validated IQ-layout worksheet.
 * Recreate only missing merges; never overwrite an unrelated populated cell.
 * The source's financial values are not changed.
 */
export function applyCanonicalIqFormat(sheet:Worksheet,sourceSubtotal:number,lastItem:number) {
  if(sourceSubtotal<14 || lastItem>=sourceSubtotal)throw new Error("La tabla de partidas de la OC invade los totales.");
  const subtotal=Math.max(iqSubtotalRow(Math.max(0,lastItem-12)),sourceSubtotal);
  shiftFooter(sheet,sourceSubtotal,subtotal);
  const existing=new Set(sheet.model.merges);
  const expected=[...headerMerges,...footerMerges(subtotal)];
  for(let r=13;r<=subtotal-2;r++)expected.push(...lineMerges(r));
  const expectedSet=new Set(expected);
  if([...existing].some(range=>!expectedSet.has(range)))throw new Error("La OC contiene combinaciones incompatibles con el formato oficial.");
  for(const range of expected)addMerge(sheet,range,existing);
  for(const [address,value] of Object.entries(labels))putLabel(sheet,address,value);
  for(const [address,value] of Object.entries({[`A${subtotal}`]:"OBSERVACIONES",[`N${subtotal}`]:"Moneda",[`O${subtotal}`]:"Subtotal",[`O${subtotal+1}`]:"IVA",[`O${subtotal+2}`]:"Total"}))putLabel(sheet,address,value);
  widths.forEach((width,index)=>{sheet.getColumn(index+1).width=width;});
  sheet.views=[{state:"normal",showGridLines:false,zoomScale:80,zoomScaleNormal:80}];
  sheet.pageSetup={...sheet.pageSetup,orientation:"landscape",fitToPage:false,scale:69,horizontalCentered:true,
    margins:{left:0.39370078740157483,right:0.39370078740157483,top:0.78740157480314965,bottom:0.39370078740157483,header:0.31496062992125984,footer:0.31496062992125984},
    printArea:`A1:Q${subtotal+2}`};
  for(let r=1;r<=subtotal+2;r++){
    const source=r<=12?r:r<=subtotal-2?(r%2===1?13:14):r===subtotal-1?25:26+r-subtotal;
    sheet.getRow(r).height=heights[source];
    rowStyles[source].forEach((style,index)=>{sheet.getCell(r,index+1).style=makeStyle(style);});
  }
  for(let r=13;r<=subtotal-2;r++){
    const index=sheet.getCell(`A${r}`);
    if(index.value==null)index.value=r-12;
    const desc=sheet.getCell(`H${r}`).text;
    // Conservative wrapping for the six-column merged description; do not
    // truncate text or allow it to spill into another concept or the totals.
    const lines=Math.max(wrappedLines(desc,52),wrappedLines(sheet.getCell(`B${r}`).text,18),wrappedLines(sheet.getCell(`D${r}`).text,28));
    const height=Math.max(35.1,lines*14+8);
    if(height>409)throw new Error("El concepto de la fila "+r+" excede la altura máxima de Excel.");
    sheet.getRow(r).height=height;
  }
  const note=sheet.getCell(`A${subtotal+1}`).text;
  const noteHeight=Math.max(40.2,wrappedLines(note,110)*14+8);
  if(noteHeight>818)throw new Error("Las observaciones exceden la altura máxima de Excel.");
  sheet.getRow(subtotal+1).height=Math.max(20.1,noteHeight/2);
  sheet.getRow(subtotal+2).height=Math.max(20.1,noteHeight/2);
  restoreArithmetic(sheet,subtotal);
  sheet.name=IQ_CANONICAL_SHEET;
  return subtotal;
}

/** Compare the presentation before and after XLSX serialization. Defaults are
 * normalized because ExcelJS may omit explicit General/false/empty styles. */
export function iqVisualSignature(sheet: Worksheet) {
  const cells: unknown[]=[];
  for(let r=1;r<=sheet.rowCount;r++) {
    cells.push([r,sheet.getRow(r).height || 15]);
    for(let col=1;col<=17;col++) {
      const cell=sheet.getCell(r,col),font=cell.font||{},alignment=cell.alignment||{},border=cell.border||{},fill=cell.fill;
      const color=(value: {argb?:string;theme?:number;indexed?:number;tint?:number}|undefined)=>
        value?.argb?.toUpperCase() || (value?.theme!==undefined ? [value.theme,value.tint||0] : value?.indexed!==undefined ? [value.indexed] : "");
      cells.push([font.name||"",font.size||0,!!font.bold,color(font.color),
        fill?.type==="pattern" && fill.pattern!=="none" ? [fill.pattern,color(fill.fgColor)] : [],
        ...(["left","right","top","bottom"] as const).map(side=>border[side]?.style ? [border[side]?.style,color(border[side]?.color)] : []),
        alignment.horizontal||"general",alignment.vertical||"bottom",!!alignment.wrapText,!!alignment.shrinkToFit,alignment.indent||0,
        (cell.numFmt||"General").replace(/\\([()])/g,"$1")]);
    }
  }
  return JSON.stringify([sheet.name,Array.from({length:17},(_,i)=>sheet.getColumn(i+1).width),
    sheet.pageSetup.orientation,sheet.pageSetup.scale,!!sheet.pageSetup.horizontalCentered,
    sheet.pageSetup.printArea?.replace(/\$/g,""),sheet.views[0]?.showGridLines!==false,cells]);
}
