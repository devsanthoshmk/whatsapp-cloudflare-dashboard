import type { PDFiumLibrary } from '@hyzyla/pdfium';
import { ProviderFailure } from './provider-adapters.ts';

export const PDF_LIMITS = { pages: 6, bytes: 5 * 1024 * 1024, textChars: 40000, imageBytes: 8 * 1024 * 1024, edge: 1600 };

// PNG encoding uses the Workers-native deflate stream, with no Node canvas or external service.
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (const byte of out.subarray(4, out.length - 4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  view.setUint32(out.length - 4, (crc ^ 0xffffffff) >>> 0);
  return out;
}

export async function encodePng({ data, width, height }: { data: Uint8Array; width: number; height: number }): Promise<Uint8Array> {
  if (width < 1 || height < 1 || width > PDF_LIMITS.edge || height > PDF_LIMITS.edge || data.length !== width * height * 4) throw new ProviderFailure('PDF_RENDER_LIMIT');
  const rows = new Uint8Array(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) rows.set(data.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  const compressed = new Uint8Array(await new Response(new Blob([rows]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width); view.setUint32(4, height);
  header[8] = 8; header[9] = 6; // 8-bit RGBA
  const chunks = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', compressed), chunk('IEND', new Uint8Array())];
  const png = new Uint8Array(chunks.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of chunks) { png.set(part, offset); offset += part.length; }
  return png;
}

export interface PdfPage { page: number; text: string; png: Uint8Array }

// A single isolate must not allocate multiple Wasm heaps/render buffers concurrently.
let conversionQueue: Promise<void> = Promise.resolve();

export async function convertPdf(buffer: ArrayBuffer, deadline: number, init?: () => Promise<PDFiumLibrary>): Promise<PdfPage[]> {
  if (Date.now() >= deadline) throw new ProviderFailure('PDF_TIMEOUT');
  const work = conversionQueue.then(() => convertPdfNow(buffer, deadline, init));
  conversionQueue = work.then(() => undefined, () => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProviderFailure('PDF_TIMEOUT')), Math.max(1, deadline - Date.now()));
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

/** Render EVERY page, including mixed text/scan documents; never silently omit pages. */
async function convertPdfNow(buffer: ArrayBuffer, deadline: number, init?: () => Promise<PDFiumLibrary>): Promise<PdfPage[]> {
  if (buffer.byteLength > PDF_LIMITS.bytes) throw new ProviderFailure('PDF_SIZE_LIMIT');
  if (!new TextDecoder().decode(buffer.slice(0, 1024)).includes('%PDF-')) throw new ProviderFailure('INVALID_PDF');
  if (Date.now() >= deadline) throw new ProviderFailure('PDF_TIMEOUT');
  let library: PDFiumLibrary | undefined;
  let document: Awaited<ReturnType<PDFiumLibrary['loadDocument']>> | undefined;
  try {
    library = await (init ? init() : (await import('./pdf-runtime.ts')).createPdfLibrary());
    document = await library.loadDocument(new Uint8Array(buffer));
    const count = document.getPageCount();
    if (count < 1 || count > PDF_LIMITS.pages) throw new ProviderFailure('PDF_PAGE_LIMIT');
    const pages: PdfPage[] = [];
    let chars = 0, bytes = 0;
    for (const page of document.pages()) {
      try {
        if (Date.now() >= deadline) throw new ProviderFailure('PDF_TIMEOUT');
        const text = page.getText().trim();
        chars += text.length;
        if (chars > PDF_LIMITS.textChars) throw new ProviderFailure('PDF_TEXT_LIMIT');
        const size = page.getOriginalSize();
        if (!Number.isFinite(size.originalWidth) || !Number.isFinite(size.originalHeight) || Math.min(size.originalWidth, size.originalHeight) <= 0) throw new ProviderFailure('INVALID_PDF');
        const image = await page.render({ scale: Math.min(2, PDF_LIMITS.edge / Math.max(size.originalWidth, size.originalHeight)), colorSpace: 'RGBA', render: encodePng });
        bytes += image.data.length;
        if (bytes > PDF_LIMITS.imageBytes) throw new ProviderFailure('PDF_IMAGE_LIMIT');
        pages.push({ page: pages.length + 1, text, png: image.data });
      } finally { page.close(); }
    }
    if (Date.now() >= deadline) throw new ProviderFailure('PDF_TIMEOUT');
    return pages;
  } catch (error) {
    if (error instanceof ProviderFailure) throw error;
    throw new ProviderFailure('PDF_CONVERSION_FAILED', 'PDF could not be opened or rendered. It may be damaged or password protected.');
  } finally {
    document?.destroy();
    library?.destroy();
  }
}
