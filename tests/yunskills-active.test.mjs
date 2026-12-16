import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every wording below is read per call, so the launcher is switched between assertions.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunskills-active-'));
const launcher = path.join(dir, 'yunskills');
fs.writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
const missing = path.join(dir, 'missing');
const withLauncher = (present, run) => {
  const before = process.env.YUNSKILLS_BIN;
  process.env.YUNSKILLS_BIN = present ? launcher : missing;
  try { return run(); } finally { if (before === undefined) delete process.env.YUNSKILLS_BIN; else process.env.YUNSKILLS_BIN = before; }
};

const jiti = createJiti(import.meta.dirname);
const { yunskillsActive, skillsReminder, SKILLS_STANCE } = await jiti.import('../agent/extensions/lib/yunskills-active.ts');
const ps = await jiti.import('../agent/extensions/lib/presets.ts');
const { buildSkillInjection } = await import('../agent/extensions/pi-subagents/src/agents/skills.ts');
const runtime = await import('../agent/extensions/pi-subagents/src/runs/shared/subagent-prompt-runtime.ts');
const core = await import('../core/coding-agent/src/core/skills.js');

const goalText = (presets) => ps.createPresetChainGoal({ presets, task: 'x' }).text;

test('an installed launcher is detected, and a broken override disables the route instead of falling back to PATH', () => {
  assert.equal(withLauncher(true, yunskillsActive), true);
  assert.equal(withLauncher(false, yunskillsActive), false);
});

test('the stance sentence is the same in the core catalogue line and in the extensions', () => {
  assert.equal(SKILLS_STANCE, core.SKILLS_STANCE);
  assert.match(skillsReminder(['a', 'b']), /skills tool \(suggest, search, compare\)\. Skills suggests looking at: a, b\. Skills are ideas to weigh, not orders/);
  assert.doesNotMatch(skillsReminder(), /suggests looking at/);
});

test('a standard reminds the model to look skills up while the inventory is reachable, and keeps the guide path otherwise', () => {
  const on = withLauncher(true, () => goalText(['design']));
  assert.match(on, /Look up fitting skills first with the skills tool \(suggest, search, compare; likely candidates: ui-design\)/);
  assert.match(on, /Skills are ideas to weigh, not orders/);
  assert.match(on, /does it better \(skills action:"search"\)/);
  assert.doesNotMatch(on, /Read the guide first|SKILL\.md/);
  const off = withLauncher(false, () => goalText(['design']));
  assert.match(off, /Read the guide first \(.*ui-design\/SKILL\.md\)/);
  assert.doesNotMatch(off, /skills tool|Skills are ideas/);
  assert.match(off, /does it better \(skill_review\)/);
});

test('standards that name guides in passing keep their inspiration and process lines, and gain the reminder', () => {
  const video = withLauncher(true, () => goalText(['video']));
  assert.match(video, /cinetic \(skill cinetic, Remotion with three\.js/);
  assert.match(video, /Look up fitting skills with the skills tool \(suggest, search, compare\)\. Skills are ideas to weigh/);
  assert.match(withLauncher(false, () => goalText(['video'])), /cinetic \(.*cinetic\/SKILL\.md, Remotion/);
  const anatomy = withLauncher(true, () => goalText(['anatomy']));
  assert.match(anatomy, /then choose: anatomy to explain how something works; anatomy-reveal to show one object taken apart/);
  assert.doesNotMatch(anatomy, /Choose and read the guide first/);
  assert.match(withLauncher(false, () => goalText(['anatomy'])), /Choose and read the guide first: anatomy \(/);
});

test('subagent injection and child boundary swap the read order for the reminder only while the launcher is present', () => {
  const skill = { name: 'fixture-guide', path: '/fixture/SKILL.md', content: '', source: 'user' };
  const on = withLauncher(true, () => buildSkillInjection([skill]));
  assert.match(on, /Look up fitting skills with the skills tool when it is among your tools/);
  assert.match(on, /Skills are ideas to weigh, not orders/);
  assert.doesNotMatch(on, /Consult a skill with read/);
  const off = withLauncher(false, () => buildSkillInjection([skill]));
  assert.match(off, /Consult a skill with read/);
  assert.doesNotMatch(off, /skills tool/);
  const rewritten = (present) => withLauncher(present, () => runtime.rewriteSubagentPrompt('Base prompt.', { inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: true }));
  assert.match(rewritten(true), /Look up fitting skills with the skills tool when it is among your tools/);
  assert.doesNotMatch(rewritten(true), /Read a clearly applicable skill/);
  assert.match(rewritten(false), /Read a clearly applicable skill before choosing the approach/);
  // A prompt that already carries one variant is stripped of it, never doubled.
  const inherited = rewritten(false);
  assert.equal(withLauncher(true, () => runtime.rewriteSubagentPrompt(inherited, { inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: true })).split('Report missing tools or needed scope approval').length, 2);
});

test('the core catalogue line points at the skills tool only when the session has it', () => {
  const skills = [{ name: 'a', description: 'd', filePath: '/a/SKILL.md' }];
  const on = core.formatSkillsForPrompt(skills, 'read', { skillsTool: true });
  assert.match(on, /look up fitting skills with the skills tool \(suggest, search, compare\)\. Skills are ideas to weigh, not orders/);
  assert.doesNotMatch(on, /Open the clearly applicable skill/);
  assert.match(on, /Installed skills: 1;/);
  assert.match(core.formatSkillsForPrompt(skills), /Open the clearly applicable skill with the read tool/);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
