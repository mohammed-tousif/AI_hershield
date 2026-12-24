'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ── config.js in a minimal browser-like sandbox ──
function loadConfig() {
    const window = { fetch: async () => ({}), addEventListener() {} };
    const context = {
        window, location: { hostname: 'localhost', origin: 'http://localhost:3000', href: 'http://localhost:3000/' },
        sessionStorage: { getItem: () => null, setItem() {} }, document: {}, URL, Request: class {}, Headers: class {},
        AbortController, DOMException, setTimeout, clearTimeout, Response: class {},
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../config.js'), 'utf8'), context);
    return window;
}

test('Stored user text shows as typed and can never break out of an HTML attribute', () => {
    const { hsEscapeStoredText: esc } = loadConfig();
    // services/sanitize.js stores "&" as "&amp;": readers must see "&", not "&amp;"
    assert.equal(esc('Large Gathering &amp; Protests'), 'Large Gathering &amp; Protests');
    assert.equal(esc('a &lt; b'), 'a &lt; b');
    // the payloads that used to escape quote-blind helpers
    for (const attack of ['x" onmouseover="alert(1)//', "https://x.com/a.png');alert(1);//", '&quot; onerror=&quot;alert(1)']) {
        const out = esc(attack);
        assert.ok(!/["'<>]/.test(out), `no raw quote or bracket survives: ${out}`);
    }
    assert.equal(esc(null), '');
});

// ── LexaShield model fallback with a fake Groq SDK ──
const calls = [];
const requests = [];
let unavailable = new Set(['llama-3.3-70b-versatile']);
let nextError = null;
class FakeGroq {
    constructor() {
        this.chat = { completions: { create: async (req) => {
            calls.push(req.model);
            requests.push(req);
            if (nextError) { const e = nextError; nextError = null; throw e; }
            if (unavailable.has(req.model)) throw Object.assign(new Error('404 model'), { status: 404, error: { error: { code: 'model_not_found' } } });
            return { model: req.model, choices: [{ message: { content: 'answer' } }], usage: { total_tokens: 10 } };
        } } };
    }
}
require.cache[require.resolve('groq-sdk')] = { id: 'groq', filename: 'groq', loaded: true, exports: FakeGroq };
process.env.GROQ_API_KEY = 'test-key';
process.env.GROQ_MODEL = 'llama-3.3-70b-versatile';
const legal = require('../services/legalChatService');

test('LexaShield falls back from a retired Groq model and remembers the working one', async () => {
    const first = await legal.chat('What law covers stalking?');
    assert.equal(first.content, 'answer');
    assert.deepEqual(calls, ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b']);

    calls.length = 0;
    await legal.chat('And online threats?');
    assert.deepEqual(calls, ['openai/gpt-oss-120b'], 'the next request goes straight to the working model');
});

test('LexaShield does not hide real failures (bad key, rate limit) behind the fallback', async () => {
    nextError = Object.assign(new Error('401 invalid api key'), { status: 401, error: { error: { code: 'invalid_api_key' } } });
    await assert.rejects(legal.chat('hello'), /invalid api key/);
});

test('LexaShield redirects unrelated knowledge and coding questions without calling the model', async () => {
    calls.length = 0;
    requests.length = 0;

    const python = await legal.chat('What is Python?');
    const htmlCss = await legal.chat('Can you write HTML and CSS code for me?');
    const foodSafety = await legal.chat('Is it safe to eat raw cookie dough?');

    assert.equal(python.content, htmlCss.content);
    assert.equal(python.content, foodSafety.content);
    assert.match(python.content, /women's safety and legal guidance assistant/i);
    assert.match(python.content, /can't answer unrelated general-knowledge or coding questions/i);
    assert.equal(python.tokensUsed, 0);
    assert.deepEqual(calls, []);
});

test('LexaShield distinguishes personal safety from unrelated use of the word safe', async () => {
    calls.length = 0;
    requests.length = 0;

    await legal.chat('Is it safe to eat raw cookie dough?');
    assert.deepEqual(calls, []);

    await legal.chat('How can I stay safe walking home alone?');
    assert.equal(calls.length, 1);
    assert.match(requests[0].messages[0].content, /safety assistant/i);
});

test('LexaShield keeps safety, legal, and recognized topic prompts in scope', async () => {
    calls.length = 0;
    requests.length = 0;

    await legal.chat('Someone is following me right now. What should I do?');
    assert.match(requests[0].messages[0].content, /STRICT SCOPE/);
    assert.match(requests[0].messages[0].content, /CALL 112 IMMEDIATELY/);

    await legal.chat('What does POCSO say about reporting abuse?');
    assert.match(requests[1].messages[0].content, /YOUR LEGAL EXPERTISE/);

    await legal.chat('Someone is stalking me. What legal action can I take?', [], 'stalking');
    assert.match(requests[2].messages[0].content, /YOUR LEGAL EXPERTISE/);
    await legal.chat('I feel unsafe. What should I do?', [], 'python');
    assert.match(requests[3].messages[0].content, /safety assistant/i);
    assert.doesNotMatch(requests[3].messages[0].content, /CONTEXT: The user has reported a "python"/);
    assert.equal(calls.length, 4);
});

test('An unknown incident context cannot bypass the chatbot scope gate', async () => {
    calls.length = 0;
    const result = await legal.chat('What is Python?', [], 'python');
    assert.match(result.content, /can't answer unrelated general-knowledge or coding questions/i);
    assert.deepEqual(calls, []);
});
