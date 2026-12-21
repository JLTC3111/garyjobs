const crcTable=Uint32Array.from({length:256},(_,value)=>{
  for(let bit=0;bit<8;bit++)value=value&1?0xedb88320^(value>>>1):value>>>1;
  return value>>>0;
});
function checksum(bytes,start=0,end=bytes.length){
  let crc=0xffffffff;
  for(let offset=start;offset<end;offset++)crc=crcTable[(crc^bytes[offset])&255]^(crc>>>8);
  return (crc^0xffffffff)>>>0;
}

function pngSize(bytes, view, stillOnly) {
  if (bytes.length < 45 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return;
  const width = view.getUint32(16), height = view.getUint32(20);
  if(checksum(bytes,12,29)!==view.getUint32(29))return;
  let hasData = false, frameCount=0, frames=0;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset), type = view.getUint32(offset + 4);
    const start=offset+8;
    offset += length + 12;
    if (offset > bytes.length || checksum(bytes,start-4,offset-4)!==view.getUint32(offset-4)) return;
    if(type===0x6163544c){ // acTL
      if(stillOnly||frameCount||hasData||length!==8)return;
      frameCount=view.getUint32(start);
      if(!frameCount)return;
    }
    if(type===0x6663544c){ // fcTL
      if(!frameCount||length!==26)return;
      const w=view.getUint32(start+4),h=view.getUint32(start+8);
      if(!w||!h||w+view.getUint32(start+12)>width||h+view.getUint32(start+16)>height)return;
      frames++;
    }
    if(type===0x66644154&&(!frames||length<=4))return; // fdAT
    if (type === 0x49444154 && length > 0) hasData = true;
    if (type === 0x49454e44) return hasData && length === 0 && offset === bytes.length && frameCount===frames ? {width, height} : undefined;
  }
}

function jpegSize(bytes, view) {
  if (bytes.length < 20 || view.getUint16(0) !== 0xffd8 || view.getUint16(bytes.length - 2) !== 0xffd9) return;
  let size;
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length) return;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length - 2) return;
    if (marker === 0xda) return size && length >= 6 && offset + length < bytes.length - 2 ? size : undefined;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 11) return;
      size = {height: view.getUint16(offset + 3), width: view.getUint16(offset + 5)};
    }
    offset += length;
  }
}

function webpFrameSize(bytes,view,type,start,length){
  if(type===0x56503820&&length>10&&!(bytes[start]&1)&&bytes[start+3]===0x9d&&view.getUint16(start+4)===0x012a)
    return {width:view.getUint16(start+6,true)&0x3fff,height:view.getUint16(start+8,true)&0x3fff};
  if(type===0x5650384c&&length>5&&bytes[start]===0x2f){
    const bits=view.getUint32(start+1,true);
    if(!(bits>>>29))return {width:(bits&0x3fff)+1,height:((bits>>>14)&0x3fff)+1};
  }
}

function webpSize(bytes, view, stillOnly) {
  if (bytes.length < 26 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250 ||
      view.getUint32(4, true) + 8 !== bytes.length) return;
  const u24=index=>bytes[index]+(bytes[index+1]<<8)+(bytes[index+2]<<16);
  let canvas, size, animated=false, animationHeader=false, frames=0, offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = view.getUint32(offset), length = view.getUint32(offset + 4, true), start = offset + 8;
    offset = start + length + length % 2;
    if (offset > bytes.length) return;
    if (type === 0x56503858) {
      if (length !== 10 || canvas) return;
      animated=Boolean(bytes[start]&2);
      if(stillOnly&&animated)return;
      canvas = {width:1+u24(start+4),height:1+u24(start+7)};
    }else if(type===0x414e494d){ // ANIM
      if(!animated||animationHeader||length!==6)return;
      animationHeader=true;
    }else if(type===0x414e4d46){ // ANMF
      if(!animationHeader||length<24)return;
      const w=1+u24(start+6),h=1+u24(start+9);
      if(w+2*u24(start)>canvas.width||h+2*u24(start+3)>canvas.height)return;
      let frame,startChunk=start+16;
      const end=start+length;
      while(startChunk+8<=end){
        const frameType=view.getUint32(startChunk),frameLength=view.getUint32(startChunk+4,true),body=startChunk+8;
        startChunk=body+frameLength+frameLength%2;
        if(startChunk>end)return;
        if(frameType===0x56503820||frameType===0x5650384c){
          if(frame)return;
          frame=webpFrameSize(bytes,view,frameType,body,frameLength);
          if(!frame)return;
        }
      }
      if(startChunk!==end||!frame||frame.width!==w||frame.height!==h)return;
      frames++;
    }else if(type===0x56503820||type===0x5650384c){
      if(size||animated)return;
      size=webpFrameSize(bytes,view,type,start,length);
      if(!size)return;
    }
  }
  if(animated)return offset===bytes.length&&frames?canvas:undefined;
  if (offset !== bytes.length || !size || canvas && (canvas.width !== size.width || canvas.height !== size.height)) return;
  return size;
}

// Validate the encoded container and dimensions before reserving storage.
export function inspectStillImage(bytes, type, {maxBytes=10*1024*1024,maxEdge=12000,maxPixels=32000000,stillOnly=true}={}) {
  if (!bytes.length || bytes.length > maxBytes) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = type === 'image/png' ? pngSize(bytes, view,stillOnly) :
    type === 'image/jpeg' ? jpegSize(bytes, view) : type === 'image/webp' ? webpSize(bytes, view,stillOnly) : undefined;
  if (!size || size.width < 1 || size.height < 1 || size.width > maxEdge || size.height > maxEdge ||
      size.width * size.height > maxPixels) return;
  return size;
}

// AVIF uses an ISO media container. Check every top-level box boundary,
// the declared compatible brand and the presence of image metadata/data.
function mediaBoxes(view,start,end){
  const boxes=[];
  let offset=start;
  while(offset+8<=end){
    const length=view.getUint32(offset), type=view.getUint32(offset+4);
    let header=8, size=length;
    if(length===1){
      if(offset+16>end)return;
      const extended=view.getBigUint64(offset+8);
      if(extended>BigInt(end-offset))return;
      header=16;size=Number(extended);
    }else if(length===0)size=end-offset;
    if(size<header||offset+size>end)return;
    if(boxes.length>=4096)return;
    boxes.push({type,start:offset+header,end:offset+size});
    offset+=size;
  }
  if(offset===end)return boxes;
}

export function validAvif(bytes) {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const boxes=mediaBoxes(view,0,bytes.length);
  const ftyp=boxes?.[0];
  if(ftyp?.type!==0x66747970||ftyp.end-ftyp.start<8||(ftyp.end-ftyp.start)%4!==0)return false;
  const brand=index=>[0x61766966,0x61766973].includes(view.getUint32(index));
  let branded=brand(ftyp.start);
  for(let index=ftyp.start+8;!branded&&index+4<=ftyp.end;index+=4)branded=brand(index);
  if(!branded)return false;
  const hasData=boxes.some(box=>box.type===0x6d646174&&box.end>box.start);
  const meta=boxes.find(box=>box.type===0x6d657461);
  if(meta&&meta.end-meta.start>=4){
    const children=mediaBoxes(view,meta.start+4,meta.end);
    if(children&&[0x696c6f63,0x69696e66,0x69707270].every(type=>children.some(box=>box.type===type))
      &&(hasData||children.some(box=>box.type===0x69646174&&box.end>box.start)))return true;
  }
  const movie=boxes.find(box=>box.type===0x6d6f6f76);
  return Boolean(hasData&&movie&&mediaBoxes(view,movie.start,movie.end)?.some(box=>box.type===0x7472616b));
}

const latin1=new TextDecoder('latin1');
export function validPdf(bytes){
  const head=latin1.decode(bytes.subarray(0,1024));
  if(!/%PDF-[12]\.\d(?:\r\n|\r|\n)/.test(head))return false;
  const tail=latin1.decode(bytes.subarray(Math.max(0,bytes.length-4096)));
  const match=tail.match(/startxref\s+(\d+)\s+%%EOF[\x00\t\n\f\r ]*$/);
  if(!match)return false;
  const xref=Number(match[1]);
  if(!Number.isSafeInteger(xref)||xref<8||xref>=bytes.length)return false;
  const ref=latin1.decode(bytes.subarray(xref,Math.min(bytes.length,xref+1024)));
  return /^xref\s+\d+\s+\d+/.test(ref)||/^\d+\s+\d+\s+obj\b[\s\S]*?\/Type\s*\/XRef\b/.test(ref);
}

// DOCX is an OOXML ZIP archive, not any file beginning with the ZIP signature.
// Validate the directory and local entries without inflating untrusted content.
async function officeXml(bytes,method,size,crc){
  if(size>16*1024*1024)return '';
  let content=bytes;
  if(method===8){
    const reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const decoded=new Uint8Array(size);
    let offset=0;
    try{
      for(;;){
        const {value,done}=await reader.read();
        if(done)break;
        if(offset+value.length>size)return '';
        decoded.set(value,offset);offset+=value.length;
      }
    }finally{await reader.cancel().catch(()=>{});}
    if(offset!==size)return '';
    content=decoded;
  }
  if(checksum(content)!==crc)return '';
  const encoding=content[0]===0xff&&content[1]===0xfe?'utf-16le':content[0]===0xfe&&content[1]===0xff?'utf-16be':'utf-8';
  return new TextDecoder(encoding,{fatal:true}).decode(content);
}

export async function validDocx(bytes){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const u16=index=>view.getUint16(index,true),u32=index=>view.getUint32(index,true);
  if(bytes.length<22)return false;
  let end=bytes.length-22;
  const earliest=Math.max(0,end-65535);
  while(end>=earliest&&(u32(end)!==0x06054b50||end+22+u16(end+20)!==bytes.length))end--;
  if(end<earliest||u16(end+4)!==0||u16(end+6)!==0)return false;
  const count=u16(end+10),directory=u32(end+16),directorySize=u32(end+12);
  if(!count||count!==u16(end+8)||directory+directorySize!==end||count>10000)return false;
  const required=new Map([
    ['[Content_Types].xml',/application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document\.main\+xml/],
    ['_rels/.rels',/relationships\/officeDocument/],
    ['word/document.xml',/<(?:[\w.-]+:)?document(?:\s|>)/]
  ]);
  const names=new Set();
  let offset=directory, expanded=0;
  for(let i=0;i<count;i++){
    if(offset+46>end||u32(offset)!==0x02014b50)return false;
    const flags=u16(offset+8),method=u16(offset+10),compressed=u32(offset+20),size=u32(offset+24);
    const nameLength=u16(offset+28),extraLength=u16(offset+30),commentLength=u16(offset+32),local=u32(offset+42);
    const next=offset+46+nameLength+extraLength+commentLength;
    if(!nameLength||next>end||flags&1||![0,8].includes(method)||u16(offset+34)!==0||local+30>directory)return false;
    if(u32(local)!==0x04034b50||u16(local+6)!==flags||u16(local+8)!==method||u16(local+26)!==nameLength)return false;
    const start=local+30+nameLength+u16(local+28);
    if(start+compressed>directory||method===0&&compressed!==size)return false;
    const name=latin1.decode(bytes.subarray(offset+46,offset+46+nameLength));
    if(name!==latin1.decode(bytes.subarray(local+30,local+30+nameLength))||names.has(name)
      ||name.startsWith('/')||name.includes('\\')||name.includes('\0')||name.split('/').includes('..'))return false;
    names.add(name);
    expanded+=size;
    if(expanded>100*1024*1024)return false;
    if(required.has(name)&&compressed>0&&size>0){
      try{
        if(!required.get(name).test(await officeXml(bytes.subarray(start,start+compressed),method,size,u32(offset+16))))return false;
      }catch{return false;}
      required.delete(name);
    }
    offset=next;
  }
  return offset===end&&required.size===0;
}
