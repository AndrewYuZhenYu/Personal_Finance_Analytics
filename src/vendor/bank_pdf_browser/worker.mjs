import {convertBankPdfs,inspectPdfPassword} from './index.mjs';
let controller=null,probeQueue=Promise.resolve();
// The demo uses a dedicated worker for preflight. Serialise probes to limit memory.
async function probe({id,file}){
  try{
    if(!file||file.size>50*1024*1024)throw Error('文件过大或无效');
    const needsPassword=await inspectPdfPassword(await file.arrayBuffer());
    self.postMessage({type:'probe_result',id,needsPassword});
  }catch{self.postMessage({type:'probe_error',id,error:'无法预检 PDF，转换时将再次检查。'});}
}
self.onmessage=async ({data})=>{
  if(data.type==='probe'){probeQueue=probeQueue.then(()=>probe(data));return;}
  if(data.type==='cancel'){controller?.abort();return;}
  if(data.type!=='convert')return;
  if(controller){self.postMessage({type:'error',id:data.id,error:'转换任务正在执行'});return;}
  controller=new AbortController();
  try{
    const result=await convertBankPdfs(data.inputs,{...data.options,signal:controller.signal,onProgress:progress=>self.postMessage({type:'progress',id:data.id,progress})});
    self.postMessage({type:'result',id:data.id,result},result.xlsx?[result.xlsx.buffer]:[]);
  }catch(e){self.postMessage({type:controller.signal.aborted?'cancelled':'error',id:data.id,error:controller.signal.aborted?'转换已取消':'转换任务失败，请检查运行环境或文件大小'});}
  finally{controller=null;}
};
