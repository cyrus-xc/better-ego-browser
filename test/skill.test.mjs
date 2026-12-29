import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {egoBrowserSkill as skill} from '../dsh/skill.mjs';

test('/ego-browser resolves to loopback-only instructions with no CLI fallback',async()=>{
  assert.equal(skill.name,'ego-browser');
  assert.equal(skill.provider,'ego');
  assert.equal(skill.invocation.modelInvocable,true);
  assert.equal(skill.invocation.userInvocable,true);
  assert.equal(skill.source,'runtime');
  assert.match(skill.content,/ROUTE: EGO_LOOPBACK_ONLY/);
  assert.match(skill.content,/ego_loopback_browser/);
  assert.match(skill.content,/report the exact error and stop/);
  assert.match(skill.content,/Standard \(Native\) mode/);
  assert.match(skill.content,/tools\.ego_loopback_browser/);
  assert.match(skill.content,/inspect\(/);
  assert.match(skill.content,/Chat mode/);
  assert.match(skill.content,/lstat 'C:\\'/);
  assert.match(skill.content,/S-1-15-2-\*/);
  assert.match(skill.content,/icacls C:\\/);
  assert.match(skill.content,/C:\\Users/);
  for (const op of ['hover','mouse_click','mouse_move','mouse_drag','mouse_wheel','press','type_text','fullPage','format','quality','list_images','save_image']) {
    assert.match(skill.content,new RegExp('\\b'+op+'\\b'),`Expected SKILL.md to document ${op}`);
  }
  assert.match(skill.content,/arbitrary file downloads are not exposed/);
  assert.match(skill.content,/intercepts pointer events/);
  assert.match(skill.content,/element is disabled/);
  assert.match(skill.content,/css:canvas/);
  assert.doesNotMatch(skill.content,/ego-browser nodejs|ego-browser skill/);
  assert.equal(skill.path,undefined);
  assert.equal(skill.resourceBase,undefined);
});

test('main package exports loopback plugin, 0.2.x-0.4.x metadata, locales and icon',async()=>{
  const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
  assert.equal(pkg.name,'@cyrusxc5/better-ego-browser');
  assert.equal(pkg.version,'0.6.0');
  assert.equal(pkg.exports['./dsh'],'./dsh/plugin.mjs');
  assert.equal(pkg.engines.dsh,'>=0.2.0-rc.1');
  assert.match(pkg.peerDependencies['@deepseek-ai/dsh-mcp-client'],/>=0\.3\.0-0/);
  assert.match(pkg.peerDependencies['@deepseek-ai/dsh-mcp-client'],/>=0\.4\.0-0/);
  assert.equal(pkg.icon,'./skills/ego-browser/assets/logo.png');
  assert.equal(pkg.exports['./icon'],'./skills/ego-browser/assets/logo.png');
  assert.equal(pkg.exports['./dsh/icon'],'./skills/ego-browser/assets/logo.png');
  assert.equal(pkg.exports['./locale/*.json'],'./locale/*.json');
  assert.equal(pkg.exports['./dsh/locale/*.json'],'./locale/*.json');
  assert.ok(pkg.files.includes('locale'));

  const skillSource=await readFile(new URL('../skills/ego-browser/SKILL.md',import.meta.url),'utf8');
  assert.match(skillSource,new RegExp(`version:\\s*"${pkg.version.replaceAll('.','\\.')}"`));

  for (const file of ['../locale/en.json','../locale/zh.json']) {
    const locale=JSON.parse(await readFile(new URL(file,import.meta.url),'utf8'));
    assert.equal(typeof locale.meta?.title,'string');
    assert.ok(locale.meta.title.trim().length>0);
    assert.equal(typeof locale.meta?.description,'string');
    assert.ok(locale.meta.description.trim().length>0);
    assert.equal(locale.meta.detail,undefined);
  }

  const iconBytes=await readFile(new URL('../skills/ego-browser/assets/logo.png',import.meta.url));
  assert.ok(iconBytes.length>0 && iconBytes.length<=256*1024);
  assert.deepEqual([...iconBytes.subarray(0,8)],[0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);

  const plugin=await readFile(new URL('../dsh/plugin.mjs',import.meta.url),'utf8');
  assert.match(plugin,/registerEgoBrowserSkill\(ctx\)/);
  assert.doesNotMatch(plugin,/registerProvider/);
  assert.match(plugin,/\['tools', 'skills', 'agents'\]/);
  assert.match(plugin,/host:\s*'independent'/);
  assert.match(plugin,/result\.mimeType/);

  // Security invariants: no cookie reads, no browser download events, no host fetch in browser-action/image-utils
  for (const file of ['../dsh/loopback/browser-action.mjs','../dsh/loopback/image-utils.mjs']) {
    const src=await readFile(new URL(file,import.meta.url),'utf8');
    assert.doesNotMatch(src,/Network\.getCookies/);
    assert.doesNotMatch(src,/waitForEvent\s*\(\s*['"]download['"]/);
    assert.doesNotMatch(src,/\bglobalThis\.fetch\b|(?<!page\.)\bfetch\s*\(/);
  }
});
