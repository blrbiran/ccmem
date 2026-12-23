/**
 * A private, offline page on which the owner labels a random sample of (prompt, memory) pairs without seeing the
 * model's labels, so the model can be checked against a person. One pair per prompt: rows of one prompt are related.
 */
import { shuffled } from '../eval-corpus/cases.mjs';

export function samplePairs(work, { n, seed }) {
  return shuffled([...work].sort((a, b) => a.caseId.localeCompare(b.caseId)), seed).slice(0, n)
    .map((item, index) => { const [row] = shuffled([...item.rows].sort((a, b) => a.memoryId - b.memoryId), seed + index); return { caseId: item.caseId, prompt: item.prompt, ...row }; });
}

export function sheetHtml(pairs) {
  // "<" is escaped so that no stored text can close the script element or add markup; the page only uses textContent.
  const data = JSON.stringify(pairs).replaceAll('<', '\\u003c');
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>记忆相关性标注</title>
<style>body{font:16px/1.6 system-ui;max-width:760px;margin:32px auto;padding:0 16px}pre{white-space:pre-wrap;background:#f4f4f2;color:#111;padding:12px;border-radius:6px;font:inherit}button{font:inherit;padding:8px 16px;margin:0 8px 8px 0}[aria-pressed=true]{outline:3px solid #2a6}</style>
<h1>记忆相关性标注</h1><p>如果编码助手回答这条提问时，上下文里有这条记忆，它会不会做得更好？标签只存在本机浏览器里。标完点“导出”。</p>
<p id="at" aria-live="polite"></p><h2>提问</h2><pre id="prompt"></pre><h2>记忆</h2><p id="meta"></p><pre id="content"></pre>
<div id="labels"></div><p><button id="prev">上一条</button><button id="next">下一条</button><button id="save">导出</button></p>
<script>const pairs=${data};const key='ccmem-human-labels';const got=JSON.parse(localStorage.getItem(key)||'{}');const $=id=>document.getElementById(id);let i=0;
const names={relevant:'有帮助 (1)',irrelevant:'没帮助 (2)',uncertain:'说不准 (3)'};
const show=()=>{const p=pairs[i];$('at').textContent='第 '+(i+1)+' / '+pairs.length+' 条，已标 '+Object.keys(got).length+' 条';$('prompt').textContent=p.prompt;$('content').textContent=p.content;$('meta').textContent=p.date+'，'+p.where;for(const b of $('labels').children)b.setAttribute('aria-pressed',got[p.caseId]?.label===b.dataset.label)};
const mark=label=>{const p=pairs[i];got[p.caseId]={caseId:p.caseId,memoryId:p.memoryId,label};localStorage.setItem(key,JSON.stringify(got));i=Math.min(i+1,pairs.length-1);show()};
for(const [label,text] of Object.entries(names)){const b=document.createElement('button');b.textContent=text;b.dataset.label=label;b.onclick=()=>mark(label);$('labels').append(b)}
$('prev').onclick=()=>{i=Math.max(0,i-1);show()};$('next').onclick=()=>{i=Math.min(pairs.length-1,i+1);show()};
document.onkeydown=e=>{const label=Object.keys(names)[e.key-1];if(label)mark(label)};
$('save').onclick=()=>{const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([Object.values(got).map(x=>JSON.stringify(x)+'\\n').join('')]));a.download='human.jsonl';a.click()};show();</script></html>
`;
}
