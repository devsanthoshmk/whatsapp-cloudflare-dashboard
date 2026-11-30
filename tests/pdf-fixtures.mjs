import { deflateSync } from 'node:zlib';

export function makePdf({ pages = 1, scanned = false } = {}) {
  const objects = [];
  const add = value => { objects.push(value); return objects.length; };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let image;
  if (scanned) {
    const glyphs = {
      A:'01110100011000111111100011000110001',B:'11110100011000111110100011000111110',
      E:'11111100001000011110100001000011111',I:'11111001000010000100001000010011111',
      L:'10000100001000010000100001000011111',M:'10001110111010110101100011000110001',
      N:'10001110011010110011100011000110001',O:'01110100011000110001100011000101110',
      P:'11110100011000111110100001000010000',R:'11110100011000111110101001001010001',
      S:'01111100001000001110000010000111110',T:'11111001000010000100001000010000100',
      D:'11110100011000110001100011000111110','2':'01110100010000100010001000100011111',
      '5':'11111100001000011110000010000111110','0':'01110100011001110101110011000101110'
    };
    const w=1000,h=220,scale=6;
    const rgb=Buffer.alloc(w*h*3,255);
    ['PLEASE SEND','2 BOTTLES NARAI 500ML'].forEach((line,row)=>{
      [...line].forEach((char,col)=>{
        const glyph=glyphs[char];if(!glyph)return;
        for(let y=0;y<7;y++)for(let x=0;x<5;x++)if(glyph[y*5+x]==='1'){
          for(let yy=0;yy<scale;yy++)for(let xx=0;xx<scale;xx++){
            const offset=((30+row*80+y*scale+yy)*w+30+col*6*scale+x*scale+xx)*3;
            rgb.fill(0,offset,offset+3);
          }
        }
      });
    });
    const compressed=deflateSync(rgb);
    image=add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`),compressed,Buffer.from('\nendstream')]));
  }
  const ids=[];
  for(let i=0;i<pages;i++){
    const stream=scanned?'q 500 0 0 110 40 600 cm /Scan Do Q':'BT /F1 18 Tf 40 740 Td (Please send 2 bottles Narai 500ml) Tj ET';
    const content=add(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    ids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 ${font} 0 R >> ${image?`/XObject << /Scan ${image} 0 R >>`:''} >> /Contents ${content} 0 R >>`));
  }
  objects[1]=`<< /Type /Pages /Kids [${ids.map(id=>`${id} 0 R`).join(' ')}] /Count ${pages} >>`;
  const chunks=[Buffer.from('%PDF-1.4\n')], offsets=[0];let offset=chunks[0].length;
  objects.forEach((obj,index)=>{const chunk=Buffer.concat([Buffer.from(`${index+1} 0 obj\n`),Buffer.isBuffer(obj)?obj:Buffer.from(obj),Buffer.from('\nendobj\n')]);offsets.push(offset);chunks.push(chunk);offset+=chunk.length;});
  chunks.push(Buffer.from(`xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`));
  return new Uint8Array(Buffer.concat(chunks)).buffer;
}
