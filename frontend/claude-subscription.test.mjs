import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const styles = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

test('provider cards keep names and icons only, with Claude Experimental', () => {
  assert.match(html, /data-harness-provider="claude-subscription-directsdk-experimental"/);
  assert.match(html, /Claude Code subscription[\s\S]*Experimental/);
  assert.doesNotMatch(html, /Uses the official Claude Code CLI/);
  assert.doesNotMatch(html, /Requires Claude Pro\/Max and/);
  assert.doesNotMatch(html, /Claude DirectSDK is experimental/);
  assert.doesNotMatch(html, /Every turn uses your Claude Agent SDK allowance/);
  assert.doesNotMatch(html, /extra-usage settings may add charges/);
  assert.doesNotMatch(html, /Mia never receives or stores your Claude (?:credential|password)/);
  assert.match(html, /assets\/icons\/claude\.svg/);
  const choices = html.match(/<button type="button" class="styled-onboarding-choice"[\s\S]*?<\/button>/g) || [];
  assert.equal(choices.length, 5);
  for (const choice of choices) assert.doesNotMatch(choice, /<small>/);
});

test('Claude connect uses the shared popup redirect without opening Mia browser tabs', () => {
  assert.match(source, /\/api\/settings\/harness\/auth\/complete/);
  assert.match(source, /\/api\/settings\/harness\/auth\/cancel/);
  assert.match(source, /\['claude-subscription-directsdk-experimental', 'openai-codex', 'xai-oauth'\]/);
  assert.doesNotMatch(source, /openClaudeAuthInMiaBrowser|miaNativeBrowser\.openTab\(auth\.verificationUrl\)/);
  assert.match(source, /Your Claude Code login remains unchanged/);
  assert.match(source, /Existing scheduled jobs may continue until you pause them in Automations/);
  assert.doesNotMatch(html, /data-harness-provider="claude-subscription-directsdk-experimental"[\s\S]{0,600}id="harnessApiKey"/);
});

test('the single Claude onboarding choice opens the same popup redirect as other subscriptions', () => {
  assert.equal((html.match(/data-harness-provider="claude-subscription-directsdk-experimental"/g) || []).length, 1);
  assert.match(source, /harnessOnboardingState\.provider = choice\.getAttribute\('data-harness-provider'\)/);
  const connectFlow = source.slice(
    source.indexOf("el('#harnessOnboardingContinue').addEventListener"),
    source.indexOf("el('#harnessApiProvider').addEventListener"),
  );
  assert.match(connectFlow, /var redirectUrl = '\/api\/settings\/harness\/auth\/redirect\?provider='/);
  assert.match(connectFlow, /window\.open\(redirectUrl, '_blank', 'noopener,noreferrer'\)/);
  assert.match(connectFlow, /api\('\/api\/settings\/harness\/auth\/start', \{method:'POST', body:\{provider:authProvider, reauthenticate:authProvider === 'claude-subscription-directsdk-experimental'\}\}\)/);
  assert.match(connectFlow, /redirectUrl \+= '&reauthenticate=true'/);
  assert.match(connectFlow, /if\(auth\.state === 'connected'\)[\s\S]*saveHarnessSelection\(\)/);
});

test('Claude onboarding uses an existing CLI or asks before native installation', () => {
  const preload = readFileSync(new URL('../macos/src/preload.cjs', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../macos/src/main.cjs', import.meta.url), 'utf8');
  assert.match(preload, /claudeCode:\s*\{[\s\S]*?status:[\s\S]*?install:/);
  assert.match(main, /miaos-claude-code-status/);
  assert.match(main, /miaos-claude-code-install[\s\S]*?showMessageBox/);
  assert.match(source, /updateClaudeCode \? 'Update Claude Code' : 'Install Claude Code'/);
  assert.match(source, /if\(!claudeStatus \|\| !claudeStatus\.available\)/);
  assert.match(source, /claudeCode\.install\(\)/);
});

test('compact auth status wraps without horizontal overflow', () => {
  assert.match(styles, /\.styled-harness-auth\{[^}]*flex-wrap:wrap;[^}]*min-width:0;/);
  assert.match(styles, /\.styled-harness-auth-copy\{[^}]*flex:1 1 220px;/);
  assert.match(styles, /\.styled-harness-auth-completion\{[^}]*min-width:0;[^}]*flex:1 1 100%;/);
  assert.match(styles, /\.styled-harness-auth-completion input\{[^}]*min-width:0;/);
  assert.doesNotMatch(source, /Connect Claude Subscription DirectSDK/);
});

test('Claude polling ignores stale responses after cancellation or switching', async () => {
  const stopStart = source.indexOf('  function stopHarnessAuthPolling(');
  const stopEnd = source.indexOf('\n\n  function cancelHarnessAuthFlow', stopStart);
  const pollStart = source.indexOf('  function pollHarnessAuth(');
  const pollEnd = source.indexOf('\n\n  function loadHarnessAuthState', pollStart);
  const pending = [];
  const calls = [];
  const context = {
    harnessAuthPollTimer: null,
    harnessAuthGeneration: 0,
    harnessAuthAwaitingSave: true,
    harnessOnboardingState: {provider:'claude-subscription-directsdk-experimental'},
    api: () => new Promise((resolve, reject) => pending.push({resolve, reject})),
    renderHarnessAuth: auth => calls.push(['render', auth.state]),
    saveHarnessSelection: () => calls.push(['save']),
    el: () => ({textContent:''}),
    setTimeout: () => 11,
    clearTimeout: () => {},
    Promise,
  };
  vm.createContext(context);
  vm.runInContext(source.slice(stopStart, stopEnd) + '\n' + source.slice(pollStart, pollEnd), context);
  const url = 'https://claude.com/cai/oauth/authorize?late=complete';

  context.pollHarnessAuth();
  pending.shift().resolve({data:{auth:{state:'waiting', provider:context.harnessOnboardingState.provider, verificationUrl:url}}});
  await new Promise((resolve) => setImmediate(resolve));
  context.pollHarnessAuth();
  const stale = pending.shift();
  context.stopHarnessAuthPolling();
  context.harnessOnboardingState.provider = 'openai-codex';
  const before = calls.length;
  stale.resolve({data:{auth:{state:'connected', provider:'claude-subscription-directsdk-experimental', verificationUrl:url}}});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, before, 'stale response cannot render, reopen, or save a switched flow');
  assert.match(source, /\['starting', 'waiting', 'completing'\]\.indexOf\(auth\.state\)/);
});

function authInteractionHarness(){
  const provider = 'claude-subscription-directsdk-experimental';
  const nodes = new Map();
  const pending = [], calls = [];
  const node = selector => {
    if(!nodes.has(selector)) nodes.set(selector, {
      hidden:false, disabled:false, value:'', textContent:'', handlers:{},
      classList:{remove(){}}, removeAttribute(name){ delete this[name]; },
      addEventListener(name, handler){ this.handlers[name] = handler; },
      click(){ if(!this.disabled) this.handlers.click?.({preventDefault(){}}); }, focus(){},
    });
    return nodes.get(selector);
  };
  const context = {
    harnessAuthGeneration:0, harnessAuthPollTimer:null, harnessAuthAwaitingSave:true,
    harnessConnectionPending:provider, harnessConnectionState:{},
    harnessOnboardingState:{provider}, harnessAuthLinks:{url:'old-link', code:''},
    harnessAuthCopiedCode:'', harnessAuthMiaIsDefault:false,
    HERMES_AUTH_NAMES:{[provider]:'Claude'}, window:{open:url => calls.push(['open', url])},
    el:node, api:(url, options) => {
      calls.push([url, options]);
      return new Promise((resolve, reject) => pending.push({url, resolve, reject}));
    },
    clearTimeout(){}, setTimeout(){ return 1; },
    renderHarnessConnectionActions(){}, renderHarnessOnboarding(){},
    refreshHarnessAuthDefaultBrowser(){}, setHarnessActionLabel(){},
    saveHarnessSelection(){ calls.push(['save']); }, pollHarnessAuth(){ calls.push(['poll']); },
    Promise,
  };
  vm.createContext(context);
  const helpers = source.slice(source.indexOf('  function stopHarnessAuthPolling('), source.indexOf('\n  var harnessAuthLinks ='));
  const render = source.slice(source.indexOf('  function renderHarnessAuth('), source.indexOf('  function pollHarnessAuth('));
  const handlers = source.slice(source.indexOf("  el('#harnessOnboardingContinue').addEventListener"), source.indexOf("  el('#harnessAuthCopyCode').addEventListener"));
  vm.runInContext(helpers + render + handlers, context);
  context.renderHarnessAuth({provider, state:'waiting', verificationUrl:'old-link', attemptId:'public-fixture-attempt'});
  node('#harnessAuthCompletionCode').value = 'test-code#test-state';
  node('#harnessOnboardingError').textContent = 'Old error';
  return {context, node, pending, calls, provider};
}
const flushAuth = () => new Promise(resolve => setImmediate(resolve));

test('Start again clears stale UI and cancels before the existing connect path starts', async () => {
  const h = authInteractionHarness();
  h.context.harnessConnectionState[h.provider] = true;
  const restarting = h.context.restartClaudeHarnessAuth();
  assert.equal(h.pending.length, 1);
  assert.equal(h.pending[0].url, '/api/settings/harness/auth/cancel');
  assert.equal(h.node('#harnessAuthCompletionCode').value, '');
  assert.equal(h.node('#harnessOnboardingError').textContent, '');
  assert.equal(h.context.harnessAuthLinks.url, '');
  assert.equal(h.node('#harnessAuthLink').hidden, true);
  assert.equal(h.context.restartClaudeHarnessAuth(), undefined, 'double click cannot cancel twice');
  h.pending.shift().resolve({status:200});
  await restarting;
  assert.equal(h.pending[0].url, '/api/settings/harness/auth/start');
  assert.equal(h.pending[0].url.includes('cancel'), false);
  assert.equal(h.calls.some(([name]) => name === 'save'), false);
  assert.equal(h.calls.filter(([name]) => name === 'open').length, 1);
  assert.match(h.calls.find(([name]) => name === 'open')[1], /reauthenticate=true/);
});

test('Start again starts a fresh flow even if status validation keeps Continue disabled', async () => {
  const h = authInteractionHarness();
  h.context.harnessConnectionValidationPending = true;
  h.context.renderHarnessOnboarding = () => {
    h.node('#harnessOnboardingContinue').disabled = h.context.harnessConnectionValidationPending || h.context.harnessAuthAwaitingSave;
  };
  h.context.renderHarnessOnboarding();
  assert.equal(h.node('#harnessOnboardingContinue').disabled, true);
  const restarting = h.context.restartClaudeHarnessAuth();
  h.pending.shift().resolve({status:200});
  await restarting;
  assert.equal(h.pending[0].url, '/api/settings/harness/auth/start');
  assert.equal(h.context.harnessAuthAwaitingSave, true);
});

test('Start again is available only in Claude waiting/error, not completing or other providers', () => {
  const h = authInteractionHarness();
  for(const state of ['waiting', 'error']){
    h.context.renderHarnessAuth({provider:h.provider, state});
    assert.equal(h.node('#harnessAuthRestart').hidden, false);
  }
  for(const state of ['starting', 'completing', 'connected']){
    h.context.renderHarnessAuth({provider:h.provider, state});
    assert.equal(h.node('#harnessAuthRestart').hidden, true);
  }
  h.context.harnessOnboardingState.provider = 'openai-codex';
  h.context.renderHarnessAuth({provider:'openai-codex', state:'waiting'});
  assert.equal(h.node('#harnessAuthRestart').hidden, true);
});

test('restart ignores stale cancel success/failure after switching provider', async () => {
  for(const reject of [false, true]){
    const h = authInteractionHarness();
    const restarting = h.context.restartClaudeHarnessAuth();
    h.context.stopHarnessAuthPolling();
    h.context.harnessOnboardingState.provider = 'openai-codex';
    h.node('#harnessOnboardingError').textContent = 'New provider state';
    const pending = h.pending.shift();
    if(reject) pending.reject(new Error('offline')); else pending.resolve({status:200});
    await restarting;
    assert.equal(h.pending.length, 0);
    assert.equal(h.node('#harnessOnboardingError').textContent, 'New provider state');
  }
});

test('restart does not start a new flow when cancellation fails', async () => {
  const h = authInteractionHarness();
  const restarting = h.context.restartClaudeHarnessAuth();
  h.pending.shift().resolve({status:503});
  await restarting;
  assert.equal(h.pending.length, 0);
  assert.equal(h.node('#harnessAuthRestart').hidden, false);
  assert.equal(h.node('#harnessAuthRestart').disabled, false);
  assert.match(h.node('#harnessOnboardingError').textContent, /Could not cancel/);
});

test('failed completion keeps code for correction; accepted completion clears it', async () => {
  const h = authInteractionHarness();
  const submit = () => h.node('#harnessAuthCompletion').handlers.submit({preventDefault(){}});
  submit();
  assert.equal(h.calls.at(-1)[1].body.attemptId, 'public-fixture-attempt');
  h.pending.shift().resolve({status:400, data:{error:'Use the code from this attempt'}});
  await flushAuth();
  assert.equal(h.node('#harnessAuthCompletionCode').value, 'test-code#test-state');
  assert.equal(h.node('#harnessAuthCompletionCode').disabled, false);
  submit();
  h.pending.shift().resolve({status:202, data:{auth:{provider:h.provider, state:'completing'}}});
  await flushAuth();
  assert.equal(h.node('#harnessAuthCompletionCode').value, '');
  assert.equal(h.node('#harnessAuthRestart').hidden, true);
});

test('old completion and start responses cannot overwrite a restarted flow', async () => {
  const h = authInteractionHarness();
  h.node('#harnessAuthCompletion').handlers.submit({preventDefault(){}});
  const oldCompletion = h.pending.shift();
  const restarting = h.context.restartClaudeHarnessAuth();
  h.pending.shift().resolve({status:200});
  await restarting;
  const oldStart = h.pending.shift();
  h.context.renderHarnessAuth({provider:h.provider, state:'waiting'});
  const nextRestart = h.context.restartClaudeHarnessAuth();
  h.pending.shift().resolve({status:200});
  await nextRestart;
  h.node('#harnessAuthCompletionCode').value = 'new-test-code';
  oldCompletion.resolve({status:202, data:{auth:{provider:h.provider, state:'connected'}}});
  oldStart.resolve({status:200, data:{auth:{provider:h.provider, state:'connected'}}});
  await flushAuth();
  assert.equal(h.node('#harnessAuthCompletionCode').value, 'new-test-code');
  assert.equal(h.calls.some(([name]) => name === 'save' || name === 'poll'), false);
});

test('Claude sign-in finishes in the browser and asks for the code, with the paste box open', () => {
  assert.match(source, /Finish signing in to Claude in your browser, then paste the code it shows here\./);
  assert.doesNotMatch(source, /Mia will connect automatically/);
  assert.match(source, /completion\.hidden = !claudeWaiting; if\(claudeWaiting\) completion\.open = true;/);
  assert.match(html, /<summary>Code from Claude<\/summary>/);
});
