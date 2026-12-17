/**
 * Minimal genuine PDF 1.4 writer (text only, Helvetica, A4, page numbers, footer label). Enough for
 * readable report exports without a dependency. Non-ASCII characters are transliterated because the
 * standard Type 1 font uses WinAnsi encoding.
 */
const ASCII: Record<string, string> = { '–': '-', '—': '-', '·': '|', '×': 'x', '≥': '>=', '≤': '<=', '−': '-', '→': '->', '∩': 'n', '“': '"', '”': '"', '‘': "'", '’': "'", '…': '...' };
const clean = (s: string) => s.replace(/[^\x20-\x7E]/g, (c) => ASCII[c] ?? '?');
const pdfStr = (s: string) => clean(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
function wrap(line: string, max: number) {
  const out: string[] = []; let cur = '';
  for (const w of clean(line).split(' ')) { if ((cur + ' ' + w).trim().length > max) { if (cur) out.push(cur); cur = w; } else cur = (cur + ' ' + w).trim(); }
  out.push(cur);
  return out;
}

export function buildPdf(title: string, lines: string[], footer: string): string {
  const W = 595, H = 842, M = 50, LH = 13, perPage = Math.floor((H - 2 * M - 60) / LH);
  const body = lines.flatMap((l) => (l === '' ? [''] : wrap(l, 95)));
  const pages: string[][] = [];
  for (let i = 0; i < body.length || i === 0; i += perPage) pages.push(body.slice(i, i + perPage));
  const objs: string[] = [];
  const add = (s: string) => { objs.push(s); return objs.length; };
  const catalog = add(''), pagesObj = add(''), font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'), bold = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids: number[] = [];
  pages.forEach((pl, i) => {
    let s = `BT /F2 15 Tf ${M} ${H - M} Td (${pdfStr(title)}) Tj ET\n`;
    s += `BT /F1 10 Tf ${M} ${H - M - 22} Td ${LH} TL\n`;
    for (const l of pl) s += `(${pdfStr(l)}) Tj T*\n`;
    s += 'ET\n';
    s += `BT /F1 8 Tf ${M} ${M - 20} Td (${pdfStr(footer)}) Tj ET\n`;
    s += `BT /F1 8 Tf ${W - M - 60} ${M - 20} Td (Page ${i + 1} of ${pages.length}) Tj ET\n`;
    const content = add(`<< /Length ${s.length} >>\nstream\n${s}endstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${font} 0 R /F2 ${bold} 0 R >> >> /Contents ${content} 0 R >>`));
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}
