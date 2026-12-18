// 从 index.html 抽出的周期逻辑，逐字复制，用于验证
function pad(n){ return String(n).padStart(2,'0'); }
function fmtDate(d){ return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate()); }
function lastDayOf(y,m){ return new Date(y, m+1, 0).getDate(); }
function clampDay(y,m,day){ return Math.min(day, lastDayOf(y,m)); }

function makeCycle(y, m, startDay){
  y += Math.floor(m/12); m = ((m%12)+12)%12;
  const s = new Date(y, m, clampDay(y,m,startDay));
  let ny = y, nm = m+1; if(nm > 11){ nm = 0; ny++; }
  const e = new Date(ny, nm, clampDay(ny,nm,startDay));
  const eInc = new Date(e.getTime() - 86400000);
  let title;
  if(startDay === 1){ title = y + '年' + (m+1) + '月'; }
  else { title = (s.getMonth()+1)+'月'+s.getDate()+'日 – '+(eInc.getMonth()+1)+'月'+eInc.getDate()+'日'; }
  return { y, m, startStr: fmtDate(s), endStr: fmtDate(e), title,
           sub: fmtDate(s)+' – '+fmtDate(eInc) };
}
function cycleIndexOf(d, startDay){
  let y = d.getFullYear(), m = d.getMonth();
  const s = new Date(y, m, clampDay(y,m,startDay));
  if(d < s){ m -= 1; }
  y += Math.floor(m/12); m = ((m%12)+12)%12;
  return {y, m};
}

let fail = 0;
function eq(got, want, what){
  const ok = got === want;
  if(!ok){ fail++; console.log('  ✗ ' + what + '\n      得到: ' + got + '\n      期望: ' + want); }
  else console.log('  ✓ ' + what + ' → ' + got);
}

console.log('\n【1】startDay=1 自然月');
let c = makeCycle(2026, 11, 1);
eq(c.title, '2026年12月', '2026年12月标题');
eq(c.startStr, '2026-12-01', '起始');
eq(c.endStr, '2027-01-01', '结束(不含)');
eq(c.sub, '2026-12-01 – 2026-12-31', '显示区间');

console.log('\n【2】startDay=10，跨年');
c = makeCycle(2026, 11, 10);
eq(c.title, '12月10日 – 1月9日', '跨年周期标题');
eq(c.startStr, '2026-12-10', '起始');
eq(c.endStr, '2027-01-10', '结束(不含)');
eq(c.sub, '2026-12-10 – 2027-01-09', '显示区间');

console.log('\n【3】startDay=10，日期归属判定');
eq(JSON.stringify(cycleIndexOf(new Date(2026,11,18), 10)), '{"y":2026,"m":11}', '12/18 属于 12 月周期');
eq(JSON.stringify(cycleIndexOf(new Date(2026,11,10), 10)), '{"y":2026,"m":11}', '12/10 当天属于新周期(边界)');
eq(JSON.stringify(cycleIndexOf(new Date(2026,11,9), 10)),  '{"y":2026,"m":10}', '12/9 属于上个周期(边界)');
eq(JSON.stringify(cycleIndexOf(new Date(2027,0,5), 10)),   '{"y":2026,"m":11}', '次年1/5 仍属 12 月周期(跨年)');
eq(JSON.stringify(cycleIndexOf(new Date(2027,0,10), 10)),  '{"y":2027,"m":0}',  '次年1/10 进入新周期');

console.log('\n【4】startDay=31 遇到短月（自动用月末）');
c = makeCycle(2027, 0, 31);   // 1月31 -> 2月28
eq(c.startStr, '2027-01-31', '1/31 起始');
eq(c.endStr, '2027-02-28', '2月没有31号，用2/28');
c = makeCycle(2027, 1, 31);   // 2月(28) -> 3月31
eq(c.startStr, '2027-02-28', '2月周期从2/28开始');
eq(c.endStr, '2027-03-31', '到3/31');
c = makeCycle(2028, 0, 31);   // 闰年2月29
eq(makeCycle(2028,0,31).endStr, '2028-02-29', '闰年2月用29号');

console.log('\n【5】startDay=29/30 短月');
eq(makeCycle(2027,0,30).endStr, '2027-02-28', '30号起算，2月回退到28');
eq(JSON.stringify(cycleIndexOf(new Date(2027,1,28), 30)), '{"y":2027,"m":1}', '2/28 在2月周期内(该月起始即2/28)');
eq(JSON.stringify(cycleIndexOf(new Date(2027,1,27), 30)), '{"y":2027,"m":0}', '2/27 还在1月周期');

console.log('\n【6】周期偏移导航（连续性：上一周期的结束 = 本周期的开始）');
for(const sd of [1,10,15,28,31]){
  let ok = true;
  for(let i=-14;i<0;i++){
    const a = makeCycle(2026, 11+i, sd), b = makeCycle(2026, 11+i+1, sd);
    if(a.endStr !== b.startStr){ ok=false; console.log('      断裂 sd='+sd+' '+a.endStr+' vs '+b.startStr); }
  }
  eq(ok, true, 'startDay='+sd+' 连续14个周期首尾相接无缝隙无重叠');
}

console.log('\n【7】全年每一天都恰好归属一个周期（无遗漏/无重复）');
for(const sd of [1,7,10,28,30,31]){
  const seen = {};
  let bad = 0;
  for(let d = new Date(2026,0,1); d < new Date(2028,0,1); d = new Date(d.getTime()+86400000)){
    const dd = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const ci = cycleIndexOf(dd, sd);
    const cy = makeCycle(ci.y, ci.m, sd);
    const ds = fmtDate(dd);
    if(!(ds >= cy.startStr && ds < cy.endStr)){ bad++; if(bad<4) console.log('      '+ds+' 落在 '+cy.startStr+'~'+cy.endStr+' 之外'); }
    seen[ds] = (seen[ds]||0)+1;
  }
  eq(bad, 0, 'startDay='+sd+' 两年内 730 天全部正确归属');
}

console.log(fail === 0 ? '\n全部通过 ✅\n' : '\n失败 '+fail+' 项 ❌\n');
process.exit(fail === 0 ? 0 : 1);
