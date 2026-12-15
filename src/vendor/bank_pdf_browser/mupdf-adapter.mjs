// Only this adapter depends on MuPDF WASM. The core remains independent.
// API reference: https://mupdfjs.readthedocs.io/en/latest/how-to-guide/page.html
export class PdfPasswordError extends Error {
  constructor(code){super(code==='password_required'?'PDF 需要打开密码':'PDF 密码错误');this.name='PdfPasswordError';this.code=code;}
}
const release=o=>o?.destroy?.();
export async function loadMuPDF(){const m=await import('mupdf');return m.default?.Document?m.default:m;}
/** Inspect only the encryption flag; does not read pages or authenticate. */
export async function inspectPdfPassword(bytes,{library}={}){
  const mupdf=library||await loadMuPDF();
  const data=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);
  const doc=mupdf.Document.openDocument(data,'application/pdf');
  try{return Boolean(doc.needsPassword());}finally{release(doc);}
}
export async function readPdfGeometry(bytes,{password,onPage,signal,library}={}){
  const mupdf=library||await loadMuPDF();
  const data=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);
  const doc=mupdf.Document.openDocument(data,'application/pdf');
  try {
    if(doc.needsPassword()){
      if(password===undefined||password===null||password==='')throw new PdfPasswordError('password_required');
      if(!doc.authenticatePassword(password))throw new PdfPasswordError('wrong_password');
    }
    password=undefined;
    const pages=[],count=doc.countPages();
    if(count>1000)throw new Error('单文件超过 1000 页，请拆分后导入');
    for(let i=0;i<count;i++){
      signal?.throwIfAborted();
      const page=doc.loadPage(i);
      try{pages.push(pageGeometry(mupdf,page));}finally{release(page);}
      onPage?.(i+1,count);
      // Yield so a worker can process cancellation messages between pages.
      await new Promise(resolve=>setTimeout(resolve,0));
    }
    return pages;
  }finally{release(doc);}
}
export function pageGeometry(mupdf,page){
  const [ox,oy,x1,y1]=page.getBounds(),lines=[],edges=[];
  const st=page.toStructuredText('preserve-whitespace');
  try{
    let line=null;
    st.walk({
      beginLine(bbox,wmode,dir){line=wmode===0&&dir[0]>=.95&&Math.abs(dir[1])<=.1?[]:null;},
      onChar(c,origin,font,size,q){
        if(!line||!q||q.length!==8||(!c.trim()&&c!==' '))return;
        const xs=[q[0],q[2],q[4],q[6]],ys=[q[1],q[3],q[5],q[7]];
        line.push({c,x0:Math.min(...xs)-ox,x1:Math.max(...xs)-ox,y0:Math.min(...ys)-oy,y1:Math.max(...ys)-oy});
      },
      endLine(){if(line?.length)lines.push(line);line=null;}
    });
  }finally{release(st);}
  function collect(path,m){
    let start=null,last=null;
    const transform=(x,y)=>[m[0]*x+m[2]*y+m[4]-ox,m[1]*x+m[3]*y+m[5]-oy];
    const add=(a,b)=>{if(a&&b&&a.every(Number.isFinite)&&b.every(Number.isFinite)&&(Math.abs(a[0]-b[0])<.2||Math.abs(a[1]-b[1])<.2))edges.push([...a,...b]);};
    path.walk({moveTo(x,y){start=last=transform(x,y);},lineTo(x,y){const n=transform(x,y);add(last,n);last=n;},curveTo(xa,ya,xb,yb,x,y){last=transform(x,y);},closePath(){add(last,start);last=start;}});
  }
  const device=new mupdf.Device({fillPath(path,evenOdd,ctm){collect(path,ctm);},strokePath(path,stroke,ctm){collect(path,ctm);}});
  try{if(page.runPageContents)page.runPageContents(device,mupdf.Matrix.identity);else page.run(device,mupdf.Matrix.identity);device.close?.();}finally{release(device);}
  return {width:x1-ox,height:y1-oy,lines,edges};
}
