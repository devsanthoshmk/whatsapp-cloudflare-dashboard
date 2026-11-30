import { PDFiumLibrary } from '@hyzyla/pdfium';
// Wrangler ships this as a precompiled Wasm module, not runtime-generated code.
import pdfiumWasm from '@hyzyla/pdfium/pdfium.wasm';

export function createPdfLibrary() {
  return PDFiumLibrary.init({
    instantiateWasm(imports, ready) {
      ready(new WebAssembly.Instance(pdfiumWasm, imports), pdfiumWasm);
    }
  });
}
