import {extractGeometry,finish,newReport,sha256,HEADERS,rowValues} from './core.mjs';
import {readPdfGeometry} from './mupdf-adapter.mjs';
import {makeXlsx} from './xlsx.mjs';
export {HEADERS,rowValues,makeXlsx};
export {readPdfGeometry,inspectPdfPassword,PdfPasswordError} from './mupdf-adapter.mjs';
export {VERSION} from './core.mjs';
/** inputs: [{file: File, password?: string, bank?: string, account?: string, currency?: string}]
 * or [{name, bytes: ArrayBuffer | Uint8Array, ...}]. No network or database writes.
 * Returned rows use decimal strings. Import via existing shared application service.
 */
export async function convertBankPdfs(inputs,options={}){
  const report=newReport(),files=[],hashes=new Map;
  for(let i=0;i<inputs.length;i++){
    options.signal?.throwIfAborted();
    const input=inputs[i],name=input.file?.name||input.name||`file-${i+1}.pdf`;
    const progress=(stage,page=0,pages=0)=>options.onProgress?.({index:i,total:inputs.length,name,stage,page,pages});
    try{
      progress('reading');
      const b=input.file?await input.file.arrayBuffer():input.bytes;
      if(!(b instanceof ArrayBuffer||b instanceof Uint8Array))throw Error('无效的 PDF 文件输入');
      if(b.byteLength>50*1024*1024)throw Error('单文件超过 50 MiB，请拆分后导入');
      const digest=await sha256(b);
      if(options.deduplicate!==false&&hashes.has(digest)){report.exact_file_duplicates.push({skipped:name,kept:hashes.get(digest)});progress('duplicate');continue;}
      const pages=await readPdfGeometry(b,{password:input.password,signal:options.signal,onPage:(a,b)=>progress('extracting',a,b)});
      progress('normalizing');
      const {rows,stats}=await extractGeometry(pages,name,{bank:input.bank,account:input.account,currency:input.currency,aliases:options.aliases},report);
      if(rows.length&&stats.status==='ok')hashes.set(digest,name);
      report.files.push(stats);files.push(rows);progress(stats.status);
    }catch(e){if(options.signal?.aborted)throw options.signal.reason||e;const status=['password_required','wrong_password'].includes(e.code)?e.code:'failed';report.files.push({file:name,status,error:status==='failed'?'PDF 无法处理或依赖加载失败，请检查文件及浏览器环境。':e.message});progress(status);}
  }
  const result=finish(files,report,inputs.length,options.deduplicate!==false);
  // No silent partial import. Consumer must review result.requiresReview before commit.
  result.xlsx=result.rows.length&&options.xlsx!==false?makeXlsx(result.rows):null;
  return result;
}
export function downloadBytes(bytes,name,mime='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'){
  const url=URL.createObjectURL(new Blob([bytes],{type:mime}));const a=document.createElement('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
