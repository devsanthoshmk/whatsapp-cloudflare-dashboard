import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { PDFiumLibrary } from '@hyzyla/pdfium';
import { convertPdf, encodePng, PDF_LIMITS } from '../src/services/pdf-document.ts';
import { makePdf } from './pdf-fixtures.mjs';

const init = () => PDFiumLibrary.init();
test('Digital PDF extracts text and renders every page for layout and mixed scans', async () => {
  const pages = await convertPdf(makePdf({pages:2}),Date.now()+10000,init);
  assert.equal(pages.length,2);
  for(const page of pages){
    assert.match(page.text,/2 bottles Narai 500ml/);
    assert.deepEqual([...page.png.slice(0,8)],[137,80,78,71,13,10,26,10]);
    const width=new DataView(page.png.buffer,page.png.byteOffset).getUint32(16);
    assert.ok(width<=PDF_LIMITS.edge);
  }
});
test('Image-only scanned PDF yields images even without a selectable text layer', async () => {
  const pages=await convertPdf(makePdf({scanned:true}),Date.now()+10000,init);
  assert.equal(pages[0].text,'');assert.ok(pages[0].png.length>1000);
});
test('Rejects excess pages rather than silently extracting a partial order', async () => {
  await assert.rejects(convertPdf(makePdf({pages:7}),Date.now()+10000,init),{code:'PDF_PAGE_LIMIT'});
});
test('Rejects oversized, malformed, corrupt and timed out PDF inputs', async () => {
  await assert.rejects(convertPdf(new ArrayBuffer(PDF_LIMITS.bytes+1),Date.now()+10000,init),{code:'PDF_SIZE_LIMIT'});
  await assert.rejects(convertPdf(new TextEncoder().encode('not pdf').buffer,Date.now()+10000,init),{code:'INVALID_PDF'});
  await assert.rejects(convertPdf(new TextEncoder().encode('%PDF-1.4 damaged').buffer,Date.now()+10000,init),{code:'PDF_CONVERSION_FAILED'});
  await assert.rejects(convertPdf(makePdf(),Date.now()-1,init),{code:'PDF_TIMEOUT'});
});
test('PNG encoding preserves RGBA pixels and rejects unbounded dimensions', async () => {
  const png=await encodePng({width:1,height:1,data:new Uint8Array([12,34,56,255])});
  let offset=8;let compressed;
  while(offset<png.length){const length=new DataView(png.buffer).getUint32(offset);const type=new TextDecoder().decode(png.slice(offset+4,offset+8));if(type==='IDAT')compressed=png.slice(offset+8,offset+8+length);offset+=length+12;}
  assert.deepEqual([...inflateSync(compressed)],[0,12,34,56,255]);
  await assert.rejects(encodePng({width:2000,height:1,data:new Uint8Array(8000)}),{code:'PDF_RENDER_LIMIT'});
});
