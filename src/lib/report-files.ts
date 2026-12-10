// Render existing stored reports without a model call or additional storage.
const esc=(s:string)=>s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
function renderLines(text:string) {
  const lines=text.split(/\r?\n/);
  const output:string[]=[];
  for(let i=0;i<lines.length;i++){
    const line=lines[i].trim();
    if(!line)continue;
    if(/^#{1,6}\s+/.test(line)){output.push("<h2>"+esc(line.replace(/^#{1,6}\s+/,""))+"</h2>");continue;}
    if(line.includes(" · ")){
      const rows=[line.split(" · ")];
      while(i+1<lines.length && lines[i+1].includes(" · ") && lines[i+1].split(" · ").length===rows[0].length)rows.push(lines[++i].split(" · "));
      if(rows.length>1){output.push('<div class="table"><table>'+rows.map(row=>"<tr>"+row.map(cell=>"<td>"+esc(cell)+"</td>").join("")+"</tr>").join("")+"</table></div>");continue;}
    }
    output.push("<p>"+esc(line)+"</p>");
  }
  return output.join("\n");
}
export function storedReportHtml(input:{title:string;result:string;recordId:string;createdAt:number}):string{
  const timestamp=Number.isFinite(input.createdAt)?new Date(input.createdAt*1000).toISOString():"غير متاح";
  return '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+esc(input.title)+'</title><style>'+
    'body{margin:0;background:#f1f5f9;color:#102a43;font:16px/1.85 system-ui,sans-serif}main{max-width:900px;margin:32px auto;background:white;border:1px solid #d9e2ec;border-radius:16px;overflow:hidden}header{background:#0b2d4b;color:white;padding:28px}header p{margin:0;color:#e0edf4;font-size:14px}h1{margin:8px 0;font-size:clamp(22px,4vw,32px)}section{padding:24px}h2{font-size:20px;border-bottom:1px solid #d9e2ec;padding-bottom:8px}p{white-space:pre-wrap;overflow-wrap:anywhere}section p{background:#f6f9fb;border-right:4px solid #176b80;padding:12px 16px;margin:12px 0}.table{overflow:auto}table{border-collapse:collapse;width:100%}td{border:1px solid #d9e2ec;padding:10px;overflow-wrap:anywhere}footer{padding:18px 24px;border-top:1px solid #d9e2ec;font-size:12px;overflow-wrap:anywhere} @media print{body{background:white}main{margin:0;border:0}header{background:white;color:#102a43;border-bottom:2px solid #102a43}header p{color:#102a43}section p,tr{break-inside:avoid}}'+
    '</style></head><body><main><header><p>MIZAN CONSULT | ميزان</p><h1>'+esc(input.title)+'</h1><p>تقرير محفوظ من سجل المحادثة</p></header><section>'+renderLines(input.result)+'</section><footer>وقت السجل (UTC): '+esc(timestamp)+'<br>المرجع: '+esc(input.recordId)+'<br>يعكس محتوى السجل المحفوظ، وليس فحصًا جديدًا أو تأكيدًا لدقة نتائج لم يتم قياسها.</footer></main></body></html>';
}
export function storedReportResponse(input:Parameters<typeof storedReportHtml>[0]):Response{
  return new Response(storedReportHtml(input),{headers:{
    "Content-Type":"text/html; charset=utf-8",
    "Content-Disposition":'attachment; filename="mizan-report.html"',
    "Cache-Control":"private, no-store",
    "X-Content-Type-Options":"nosniff",
    "Referrer-Policy":"no-referrer",
    "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  }});
}
