import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { parseToolCall, stripToolCalls } from '../src/toolSyntax.ts';

// Never connect to Telegram, open the real DB, or use live provider credentials.
Object.assign(process.env, {
  API_ID: '1', API_HASH: 'test', PHONE: 'test', DB_PATH: ':memory:', PROXY_URL: '',
  OPENROUTER_BASE_URL: 'https://router.invalid', OPENROUTER_MODEL: 'chat',
  OPENROUTER_API_KEY: 'test', OPENROUTER_CHAT_REASONING: 'true', LLM_MAX_TOKENS: '1024',
  COMPACT_REPLIES: 'true', DIARY_MODEL: 'diary', CAPTION_MODEL: 'caption',
  OPENROUTER_PREFER_CAPTION_MODEL: 'true', LOCAL_LLM_BASE_URL: 'http://localhost:1',
  TAVILY_BASE_URL: 'https://search.invalid', TAVILY_API_KEY: 'test', TAVILY_MAX_SEARCHES: '2',
  STREAMING_DELAY_MAX_MS: '0', RUNPOD_API_KEY: '',
});
const { runMigrations } = await import('../src/db/index.ts');
const { initSettings } = await import('../src/settings.ts');
const { saveMessage } = await import('../src/memory.ts');
const { ReplyStreamer } = await import('../src/send.ts');
const { explicitWebLookup, generateReply, persistedSearchStrategy } = await import('../src/generate.ts');
const { chat, initProvider, describeImage } = await import('../src/llm.ts');
const { diaryEntry } = await import('../src/providers/openrouter.ts');

const native = `<｜DSML｜ calls>
<｜DSML｜ invoke name="web_search">
<｜DSML｜ parameter name="arguments" string="false">{"query":"model release"}</｜DSML｜ parameter>
</｜DSML｜ invoke>
</｜DSML｜ calls>`;

test('only a complete native search can dispatch, every native tag is stripped', () => {
  assert.deepEqual(parseToolCall(native), { name: 'web_search', arguments: { query: 'model release' } });
  for (const bad of [native.slice(0, -5), native.replace('web_search', 'send_selfie'),
    native.replace('model release', ''), native + native, '<|DSML| calls>bad']) {
    assert.equal(parseToolCall(bad), null);
    assert.equal(stripToolCalls('okay ' + bad), 'okay');
  }
});

test('native tags never enter streamed text even at single-character boundaries', async () => {
  const sink = new ReplyStreamer({} as never, 1);
  for (const prefix of ['', 'hold on ']) {
    sink.beginPass();
    for (const token of prefix + native) await sink.onToken(token);
    assert.equal(sink.streamedText, prefix);
  }
});

test('first-pass search cues distinguish explicit lookups from local tasks', () => {
  for (const text of ['search, playwright 1.50', 'check, there\'s a new flash checkpoint',
    'can you search the web for a release?', 'you can search it']) assert.ok(explicitWebLookup(text), text);
  for (const text of ['check my spelling', 'search my files', 'search for my messages',
    'don\'t use your search tool', 'search engines are annoying', 'look it up\n[you already searched the web for "x"]']) {
    assert.ok(!explicitWebLookup(text), text);
  }
});

test('streamed lookup retries malformed control output once, then answers from the saved result', async t => {
  runMigrations();
  initSettings();
  const old = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  t.after(async () => { setGlobalDispatcher(old); await mock.close(); });
  assert.equal((await initProvider()).id, 'openrouter');

  const requests: any[] = [];
  for (const content of ['<tool_call>{', native, 'found it', 'nice picture', 'diary entry', 'no']) {
    mock.get('https://router.invalid').intercept({ method: 'POST', path: '/chat/completions' })
      .reply(200, opts => {
        const body = JSON.parse(String(opts.body));
        requests.push(body);
        return [{ reasoning: 'hidden' }, { content }].map(delta =>
          'data: ' + JSON.stringify({ model: body.model, choices: [{ delta }] }) + '\n\n'
        ).join('') + 'data: [DONE]\n\n';
      });
  }
  mock.get('https://search.invalid').intercept({ method: 'POST', path: '/search' })
    .reply(200, { answer: 'test result' });
  const id = saveMessage(10, 'user', 'search, what just shipped?');
  const strategy = persistedSearchStrategy(10, id, 'tester');
  const sink = new ReplyStreamer({} as never, 1);
  const result = await generateReply('test', strategy, 'test', sink);
  assert.equal(result.content, 'found it');
  assert.equal(sink.streamedText, 'found it');
  const turns = requests.map(r => r.messages.at(-1).content);
  assert.match(turns[0], /one or two casual sentences/);
  assert.match(turns[0], /First step for this request/);
  assert.equal(turns[1], turns[0]);
  assert.match(turns[2], /test result/);
  assert.doesNotMatch(turns[2], /First step for this request/);
  assert.ok(requests.every(r => r.reasoning.enabled && r.max_tokens === 1024));
  await describeImage('AAAA');
  await diaryEntry('test', 'cue');
  await chat('test', [], undefined, undefined, 'selfie');
  assert.deepEqual(requests.slice(3).map(r => [r.model, r.reasoning.enabled]),
    [['caption', false], ['diary', false], ['chat', false]]);
  mock.assertNoPendingInterceptors();
});
