import test from 'node:test';
import assert from 'node:assert/strict';
import { stripTerminalSequences, visibleWidth } from '@yunuspi/tui';
import { formatLocationLine } from '../core/coding-agent/dist/modes/interactive/components/footer.js';
import { ToolExecutionComponent } from '../core/coding-agent/dist/modes/interactive/components/tool-execution.js';
import { initTheme } from '../core/coding-agent/dist/modes/interactive/theme/theme.js';
initTheme('dark', false);

test('error fallbacks show nonoverlapping head and diagnostic tail, while success remains head-only',()=>{
 const rows=Array.from({length:24},(_,i)=>`line-${String(i+1).padStart(2,'0')}`);
 const text=rows.join('\n')+'\n\n  \n';
 for(const definition of [undefined,{}]) for(const isError of [false,true]){
  const tool=new ToolExecutionComponent('fixture','id',{}, {showImages:false},definition,{requestRender(){}},'/workspace');
  tool.updateResult({content:[{type:'text',text}],isError},false);
  const rendered=tool.render(80);
  const plain=(lines=rendered)=>lines.map(stripTerminalSequences).join('\n');
  const collapsed=plain();
  assert.match(collapsed,definition ? /line-01/ : /fixture/);
  if(isError){
   assert.match(collapsed,/line-24/);
   const shown=rows.filter(row=>collapsed.includes(row));
   assert.equal(new Set(shown).size,shown.length);
   for(const row of shown) assert.equal(collapsed.split(row).length-1,1);
   const omitted=Number(collapsed.match(/(\d+) rows? omitted/)?.[1]);
   assert.equal(omitted,rows.length-shown.length);
   if(!definition){
    const divider=rendered.find(line=>stripTerminalSequences(line).includes('rows omitted'));
    assert.ok(divider);
    assert.equal(visibleWidth(divider),80);
    assert.ok(stripTerminalSequences(divider).startsWith(' …'));
   }
  }else{assert.doesNotMatch(collapsed,/line-24/);assert.match(collapsed,/more rows/);}
  tool.setExpanded(true);
  const expanded=plain(tool.render(80));
  for(const row of rows) assert.ok(expanded.includes(row),row);
 }
});

test('formatLocationLine uses free columns for long branches, keeps closing paren, and omits clipped session stubs',()=>{
 const longBranch=stripTerminalSequences(formatLocationLine('~/app','feat/yunuscodex-74ca-terminal-ux-fixes',undefined,40));
 assert.ok(visibleWidth(longBranch)<=40);
 assert.ok(longBranch.startsWith('~/app (feat/yunuscodex-74ca-terminal'));
 assert.ok(longBranch.endsWith('…)'));
 assert.equal(formatLocationLine('~/app','main','demo',13),'~/app (main)');
 assert.equal(formatLocationLine('~/app','main','demo',14),'~/app (main)');
});
