const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(__dirname+'/server.js','utf8');
const begin=source.indexOf('const ACD_VOICE_BRAND_PRONUNCIATION =');
const end=source.indexOf('// ACD AI — VOICE SESSION ENDPOINTS',begin);
const part=source.slice(begin,end);
const names={en:'English',ro:'Romanian',hu:'Hungarian',es:'Spanish',fr:'French',de:'German',it:'Italian',pt:'Portuguese'};
const build=vm.runInNewContext(part+'; buildVoiceInstructions',{languageName:x=>names[x]});
const voiceRoute = source.slice(source.indexOf('app.post("/voice/session"'));
const providerInstructions = voiceRoute.match(/instructions:\s*([\s\S]+?),\n\s*audio: \{/u)?.[1];
const admitted = new Set(["voiceWebSearch"]);
const privateAttribution = /(?:application developer|was developed by|the user's name is|fixed Italian pronunciation|Italian-style IPA)/iu;
for(const [code,name] of Object.entries(names)) {
 test('one canonical English brand definition with '+name+' surroundings',()=>{
  const text=build(code);
  assert.equal((text.match(/Ay-See-Dee Ay-Eye/g)||[]).length,1);
  assert.equal((text.match(/\/eɪ siː diː eɪ aɪ\//g)||[]).length,1);
  assert.ok(text.includes('Use '+name+' only as the default for the opening greeting'));
  assert.ok(text.includes('immediately return to Romanian'));
  assert.ok(!text.includes('Ei Si Di Ei Ai'));
  assert.ok(providerInstructions);
  const outbound = vm.runInNewContext(providerInstructions, {buildVoiceInstructions: build, language: code, admitted});
  assert.equal(privateAttribution.test(outbound), false);
  assert.equal((outbound.match(/Ay-See-Dee Ay-Eye/g)||[]).length,1);
  assert.equal(outbound.includes('Romanian pronunciation guide'),false);
 });
}
test('Voice provider prompt preserves unrelated voice tooling and language policy',()=>{
 assert.ok(providerInstructions);
 const outbound = vm.runInNewContext(providerInstructions, {buildVoiceInstructions: build, language: 'ro', admitted});
 assert.ok(outbound.includes('get_local_datetime'));
 assert.ok(outbound.includes('Do not claim to be human'));
 assert.ok(outbound.includes('latest clear spoken turn'));
});

test('decision chat provider paths preserve the assistant identity without personal attribution',()=>{
 const chatRoute = source.slice(source.indexOf('app.post("/decision-chat"'),source.indexOf('app.post("/voice/session"'));
 const systemPrompt = chatRoute.match(/const systemPrompt = ([\s\S]+?);\n/u)?.[1];
 assert.ok(systemPrompt);
 const outbound = vm.runInNewContext(systemPrompt);
 assert.equal(privateAttribution.test(outbound), false);
 assert.ok(outbound.includes('Your permanent assistant identity is ACD AI'));
 assert.match(chatRoute,/client\.responses\.create\(\{[\s\S]*?instructions:\s*systemPrompt/u);
 assert.match(chatRoute,/client\.chat\.completions\.create\(\{[\s\S]*?content:\s*systemPrompt/u);
});
