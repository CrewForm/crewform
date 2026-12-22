// SPDX-License-Identifier: MIT
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeAgent } from '../dist/executor.js';
import { executeWebSearch, executeWithToolLoop } from '../dist/tools.js';

function isolateEnv(fn) {
    const names = ['SERPER_API_KEY', 'KEENABLE_API_KEY', 'KEENABLE_KEYLESS', 'WEB_SEARCH_PROVIDER', 'SEARCH_PROVIDER'];
    const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    for (const name of names) delete process.env[name];
    return fn().finally(() => {
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
}

test('web_search keeps Serper when a Serper key is passed', async () => {
    await isolateEnv(async () => {
        process.env.KEENABLE_API_KEY = 'keenable-key';
        const calls = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url, options) => {
            calls.push({ url, options });
            return {
                ok: true,
                json: async () => ({ organic: [{ title: 'A', snippet: 'B', link: 'https://example.com' }] }),
            };
        };
        try {
            const result = await executeWebSearch('latest rust release', 'serper-key');
            assert.equal(calls[0].url, 'https://google.serper.dev/search');
            assert.match(result, /example.com/);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

test('web_search uses Keenable when no Serper key is passed but KEENABLE_API_KEY is set', async () => {
    await isolateEnv(async () => {
        process.env.KEENABLE_API_KEY = 'keenable-key';
        const calls = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url, options) => {
            calls.push({ url, options });
            return {
                ok: true,
                json: async () => ({ results: [{ title: 'A', snippet: 'B', url: 'https://example.com' }] }),
            };
        };
        try {
            const result = await executeWebSearch('latest rust release');
            assert.equal(calls[0].url, 'https://api.keenable.ai/v1/search');
            assert.equal(calls[0].options.headers['X-API-Key'], 'keenable-key');
            assert.match(result, /example.com/);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

test('WEB_SEARCH_PROVIDER=keenable uses Keenable even when a Serper key is passed', async () => {
    await isolateEnv(async () => {
        process.env.WEB_SEARCH_PROVIDER = 'keenable';
        process.env.KEENABLE_API_KEY = 'keenable-key';
        const calls = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url) => {
            calls.push(url);
            return { ok: true, json: async () => ({ results: [] }) };
        };
        try {
            const result = await executeWebSearch('query', 'serper-key');
            assert.deepEqual(calls, ['https://api.keenable.ai/v1/search']);
            assert.match(result, /No search results found/);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

async function withFetch(mock, fn) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock;
    try {
        return await fn();
    } finally {
        globalThis.fetch = originalFetch;
    }
}

// Mock model: requests web_search once, then finishes.
function runSearchLoop(toolNames) {
    let turn = 0;
    return executeWithToolLoop(async () => ({
        message: ++turn === 1
            ? { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', function: { name: 'web_search', arguments: '{"query":"rust"}' } }] }
            : { role: 'assistant', content: 'done' },
        usage: { promptTokens: 0, completionTokens: 0 },
    }), 'system', 'user', toolNames);
}

test('KEENABLE_API_KEY is never used as a model credential', async () => {
    await isolateEnv(async () => {
        process.env.KEENABLE_API_KEY = 'keenable-key';
        let requests = 0;
        await withFetch(async () => { requests++; throw new Error('unexpected request'); }, async () => {
            await assert.rejects(
                executeAgent({ name: 'a', model: 'some-model', provider: 'keenable', system_prompt: '', tools: [] }, { prompt: 'hi' }),
                /Unsupported model provider "keenable"/,
            );
        });
        assert.equal(requests, 0);
    });
});

for (const [mode, name, value] of [['keyed', 'KEENABLE_API_KEY', 'keenable-key'], ['keyless', 'KEENABLE_KEYLESS', '1']]) {
    test('tool loop blocks ' + mode + ' Keenable search when web_search is not enabled', async () => {
        await isolateEnv(async () => {
            process.env[name] = value;
            let requests = 0;
            const result = await withFetch(async () => { requests++; throw new Error('unexpected request'); }, () => runSearchLoop(['grammar_check']));
            assert.equal(requests, 0);
            assert.equal(result.toolCallLogs.length, 1);
            assert.equal(result.toolCallLogs[0].success, false);
            assert.match(result.toolCallLogs[0].result, /not enabled/);
        });
    });

    test('tool loop runs ' + mode + ' Keenable search when web_search is enabled', async () => {
        await isolateEnv(async () => {
            process.env[name] = value;
            const urls = [];
            const result = await withFetch(async (url) => {
                urls.push(url);
                return { ok: true, json: async () => ({ results: [{ title: 'A', snippet: 'B', url: 'https://example.com' }] }) };
            }, () => runSearchLoop(['web_search']));
            assert.deepEqual(urls, ['https://api.keenable.ai/v1/search' + (mode === 'keyless' ? '/public' : '')]);
            assert.equal(result.toolCallLogs[0].success, true);
            assert.match(result.toolCallLogs[0].result, /example.com/);
        });
    });
}

test('tool loop records a rate-limited search as failed and zero results as success', async () => {
    await isolateEnv(async () => {
        process.env.KEENABLE_API_KEY = 'keenable-key';
        const limited = await withFetch(async () => ({ ok: false, status: 429, statusText: 'Too Many Requests' }), () => runSearchLoop(['web_search']));
        assert.equal(limited.toolCallLogs[0].success, false);
        assert.match(limited.toolCallLogs[0].result, /HTTP 429 Too Many Requests/);

        const empty = await withFetch(async () => ({ ok: true, json: async () => ({ results: [] }) }), () => runSearchLoop(['web_search']));
        assert.equal(empty.toolCallLogs[0].success, true);
    });
});
