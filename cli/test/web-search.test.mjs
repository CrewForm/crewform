// SPDX-License-Identifier: MIT
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeWebSearch } from '../dist/tools.js';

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
