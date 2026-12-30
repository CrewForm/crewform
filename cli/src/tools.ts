// SPDX-License-Identifier: MIT
import { safeFetch } from './urlSafety.js';
// Copyright (C) 2026 CrewForm
//
// tools.ts — Standalone tool executor for CLI use.
// Supports built-in tools + MCP server tools.
// Excluded: knowledge_search, a2a_delegate (require Supabase).

import type { TokenUsage, ToolCallLog } from './types.js';
import type { McpServerConfig } from './mcpClient.js';
import {
    boundUntrustedSearchBody,
    envFlag,
    redactWebSearchCallbackArgs,
    resolveSearchProvider,
    isRecord,
    readSearchResponse,
    searchFetchInit,
    summarizeWebSearchLogResult,
    validateWebSearchQuery,
} from './webSearch.js';

// ─── Tool Definitions (OpenAI-compatible format) ─────────────────────────────

export interface ToolDefinition {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: {
            type: 'object';
            properties: Record<string, { type: string; description: string }>;
            required: string[];
        };
    };
}

interface ToolCall {
    id: string;
    function: {
        name: string;
        arguments: string;
    };
}

// ─── Tool Registry ───────────────────────────────────────────────────────────

const TOOL_REGISTRY: Record<string, ToolDefinition> = {
    web_search: {
        type: 'function',
        function: {
            name: 'web_search',
            description: 'Search the web for current information. Returns relevant text snippets.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'The search query' },
                },
                required: ['query'],
            },
        },
    },
    http_request: {
        type: 'function',
        function: {
            name: 'http_request',
            description: 'Make an HTTP request to a URL. Returns the response body (truncated to 4000 chars).',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string', description: 'The URL to request' },
                    method: { type: 'string', description: 'HTTP method (GET, POST, PUT, DELETE). Defaults to GET.' },
                    body: { type: 'string', description: 'Request body for POST/PUT requests (JSON string)' },
                },
                required: ['url'],
            },
        },
    },
    read_file: {
        type: 'function',
        function: {
            name: 'read_file',
            description: 'Read the contents of a file from a URL. Returns the file text (truncated to 8000 chars).',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string', description: 'URL of the file to read' },
                },
                required: ['url'],
            },
        },
    },
    grammar_check: {
        type: 'function',
        function: {
            name: 'grammar_check',
            description: 'Check text for grammar, spelling, and style issues. Returns a list of issues with suggestions.',
            parameters: {
                type: 'object',
                properties: {
                    text: { type: 'string', description: 'The text to check' },
                    language: { type: 'string', description: 'Language code (e.g. en-US). Defaults to auto-detect.' },
                },
                required: ['text'],
            },
        },
    },
};

/** Get tool definitions for the given tool names, optionally merging MCP tool defs. */
export function getToolDefinitions(
    toolNames: string[],
    mcpToolDefs?: ToolDefinition[],
): ToolDefinition[] {
    const defs: ToolDefinition[] = [];
    for (const name of toolNames) {
        if (name.startsWith('mcp:')) continue; // MCP tools handled separately
        const def = TOOL_REGISTRY[name];
        if (def) defs.push(def);
    }
    // Append MCP tool definitions
    if (mcpToolDefs && mcpToolDefs.length > 0) {
        defs.push(...mcpToolDefs);
    }
    return defs;
}

/** Get list of available tool names. */
export function getAvailableTools(): string[] {
    return Object.keys(TOOL_REGISTRY);
}

// ─── Tool Execution ──────────────────────────────────────────────────────────

async function executeToolCall(
    toolCall: ToolCall,
    serperApiKey?: string,
    mcpServers?: McpServerConfig[],
): Promise<string> {
    const { name, arguments: argsStr } = toolCall.function;

    let args: Record<string, unknown>;
    try {
        args = JSON.parse(argsStr) as Record<string, unknown>;
    } catch {
        if (name === 'web_search') return 'Error: Web search arguments must be a JSON object.';
        return `Error: Invalid JSON arguments: ${argsStr}`;
    }

    if (name === 'web_search' && !isRecord(args)) {
        return 'Error: Web search arguments must be a JSON object.';
    }

    try {
        // Check for MCP tool (prefixed with mcp_)
        if (name.startsWith('mcp_') && mcpServers) {
            const { parseMcpToolName, callMcpTool } = await import('./mcpClient.js');
            const parsed = parseMcpToolName(name, mcpServers);
            if (parsed) {
                return await callMcpTool(parsed.serverId, parsed.toolName, args);
            }
            return `Error: Could not resolve MCP tool "${name}"`;
        }

        switch (name) {
            case 'web_search':
                return await executeWebSearch(args.query, serperApiKey);
            case 'http_request':
                return await executeHttpRequest(
                    args.url as string,
                    (args.method as string) || 'GET',
                    args.body as string | undefined,
                );
            case 'code_interpreter':
                return 'Error: code_interpreter is disabled because local JavaScript execution is not isolated.';
            case 'read_file':
                return await executeReadFile(args.url as string);
            case 'grammar_check':
                return await executeGrammarCheck(
                    args.text as string,
                    (args.language as string) || 'auto',
                );
            default:
                return `Error: Unknown tool "${name}"`;
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return `Error executing ${name}: ${msg}`;
    }
}

// ─── Built-in Tool Implementations ───────────────────────────────────────────

async function executeKeenableSearch(query: string): Promise<string> {
    const key = (process.env.KEENABLE_API_KEY ?? '').trim();
    const keyless = !key && envFlag('KEENABLE_KEYLESS');
    if (!key && !keyless) {
        return 'Error: WEB_SEARCH_PROVIDER=keenable requires KEENABLE_API_KEY, or KEENABLE_KEYLESS=1 for the public tier.';
    }

    let response: Response;
    try {
        response = await fetch(
            key ? 'https://api.keenable.ai/v1/search' : 'https://api.keenable.ai/v1/search/public',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(key ? { 'X-API-Key': key } : { 'X-Keenable-Title': 'crewform-cli' }),
                },
                body: JSON.stringify({ query, max_results: 10 }),
                ...searchFetchInit(),
            },
        );
    } catch {
        return 'Error: Search request failed.';
    }

    if (!response.ok) {
        return 'Error: Search request failed.';
    }

    const parsed = await readSearchResponse(response, 'keenable');
    if (!parsed.ok) return parsed.error;
    const results = parsed.data.results as { title?: string; url?: string; snippet?: string }[];
    if (results.length === 0) {
        return boundUntrustedSearchBody('keenable', 'No search results found.');
    }

    const parts = results.slice(0, 10).map((r, i) =>
        `${i + 1}. **${r.title ?? ''}**\n   ${r.snippet ?? ''}\n   URL: ${r.url ?? ''}`);
    return boundUntrustedSearchBody('keenable', parts.join('\n\n'));
}

async function executeSearchApiSearch(query: string): Promise<string> {
    const key = (process.env.SEARCHAPI_API_KEY ?? '').trim();
    if (!key) {
        return 'Error: WEB_SEARCH_PROVIDER=searchapi requires SEARCHAPI_API_KEY.';
    }

    const params = new URLSearchParams({ engine: 'google', q: query });
    let response: Response;
    try {
        response = await fetch(`https://www.searchapi.io/api/v1/search?${params}`, {
            headers: { Authorization: `Bearer ${key}` },
            ...searchFetchInit(),
        });
    } catch {
        return 'Error: Search request failed.';
    }

    if (!response.ok) {
        return 'Error: Search request failed.';
    }

    const parsed = await readSearchResponse(response, 'searchapi');
    if (!parsed.ok) return parsed.error;
    const rows = (parsed.data.organic_results ?? []) as
        { title?: string; link?: string; snippet?: string; domain?: string }[];
    const results = rows.filter((r) => r.link);
    if (results.length === 0) {
        return boundUntrustedSearchBody('searchapi', 'No search results found.');
    }

    const parts = results.slice(0, 10).map((r, i) => {
        // Google redirect links hide the destination, so name the site in the title.
        const isRedirect = /^https?:\/\/(www\.)?google\.[a-z.]+\/goto\?/i.test(r.link!);
        const site = isRedirect && r.domain ? ` (${r.domain})` : '';
        return `${i + 1}. **${r.title ?? ''}${site}**\n   ${r.snippet ?? ''}\n   URL: ${r.link}`;
    });
    return boundUntrustedSearchBody('searchapi', parts.join('\n\n'));
}

async function executeSerperSearch(query: string, serperApiKey: string): Promise<string> {
    let response: Response;
    try {
        response = await fetch('https://google.serper.dev/search', {
            method: 'POST',
            headers: {
                'X-API-KEY': serperApiKey,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ q: query, num: 10 }),
            ...searchFetchInit(),
        });
    } catch {
        return 'Error: Search request failed.';
    }

    if (!response.ok) {
        return 'Error: Search request failed.';
    }

    interface SerperResult { title: string; link: string; snippet: string; }
    interface SerperResponse {
        organic: SerperResult[];
        answerBox?: { answer?: string; snippet?: string; title?: string };
        knowledgeGraph?: { title?: string; description?: string };
    }

    const parsed = await readSearchResponse(response, 'serper');
    if (!parsed.ok) return parsed.error;
    const data = parsed.data as SerperResponse;
    const parts: string[] = [];

    if (data.answerBox?.answer) {
        parts.push(`**Quick Answer:** ${data.answerBox.answer}`);
    } else if (data.answerBox?.snippet) {
        parts.push(`**Quick Answer:** ${data.answerBox.snippet}`);
    }

    if (data.knowledgeGraph?.description) {
        parts.push(`**${data.knowledgeGraph.title ?? 'Overview'}:** ${data.knowledgeGraph.description}`);
    }

    const organic = data.organic ?? [];
    if (organic.length === 0 && parts.length === 0) {
        return boundUntrustedSearchBody('serper', 'No search results found.');
    }

    for (let i = 0; i < Math.min(organic.length, 10); i++) {
        const r = organic[i];
        parts.push(`${i + 1}. **${r.title}**\n   ${r.snippet}\n   URL: ${r.link}`);
    }

    return boundUntrustedSearchBody('serper', parts.join('\n\n'));
}

export async function executeWebSearch(queryInput: unknown, serperApiKey?: string): Promise<string> {
    try {
        return await runWebSearch(queryInput, serperApiKey);
    } catch {
        return 'Error: Search request failed.';
    }
}

async function runWebSearch(queryInput: unknown, serperApiKey?: string): Promise<string> {
    const validated = validateWebSearchQuery(queryInput);
    if (!validated.ok) {
        return validated.error;
    }
    const query = validated.query;

    const resolved = resolveSearchProvider(serperApiKey);
    if ('error' in resolved) {
        return resolved.error;
    }

    if (resolved.provider === 'keenable') {
        return executeKeenableSearch(query);
    }

    if (resolved.provider === 'searchapi') {
        return executeSearchApiSearch(query);
    }

    if (!serperApiKey) {
        return 'Error: WEB_SEARCH_PROVIDER=serper requires SERPER_API_KEY.';
    }

    return executeSerperSearch(query, serperApiKey);
}

function buildToolCallLogEntry(
    toolName: string,
    parsedArgs: Record<string, unknown>,
    result: string,
    durationMs: number,
): ToolCallLog {
    const success = !result.startsWith('Error');
    if (toolName === 'web_search') {
        return {
            tool: toolName,
            arguments: redactWebSearchCallbackArgs(),
            result: summarizeWebSearchLogResult(success),
            success,
            duration_ms: durationMs,
        };
    }

    return {
        tool: toolName,
        arguments: parsedArgs,
        result: result.length > 500 ? result.slice(0, 500) + '…' : result,
        success,
        duration_ms: durationMs,
    };
}

async function executeHttpRequest(url: string, method: string, body?: string): Promise<string> {
    const opts: RequestInit = {
        method: method.toUpperCase(),
        headers: {
            'User-Agent': 'CrewForm-CLI/1.0',
            'Accept': 'application/json, text/plain, */*',
        },
    };

    if (body && (method.toUpperCase() === 'POST' || method.toUpperCase() === 'PUT')) {
        opts.body = body;
        opts.headers = { ...opts.headers, 'Content-Type': 'application/json' };
    }

    const response = await safeFetch(url, opts);
    const text = await response.text();
    const statusInfo = `HTTP ${response.status} ${response.statusText}`;
    const truncated = text.length > 4000 ? text.slice(0, 4000) + '\n... (truncated)' : text;
    return `${statusInfo}\n\n${truncated}`;
}

async function executeReadFile(url: string): Promise<string> {
    const response = await safeFetch(url, {
        headers: { 'User-Agent': 'CrewForm-CLI/1.0' },
    });
    if (!response.ok) {
        return `Failed to read file: HTTP ${response.status} ${response.statusText}`;
    }
    const text = await response.text();
    return text.length > 8000 ? text.slice(0, 8000) + '\n... (truncated)' : text;
}

async function executeGrammarCheck(text: string, language: string): Promise<string> {
    const params = new URLSearchParams({ text, language, enabledOnly: 'false' });

    const response = await fetch('https://api.languagetool.org/v2/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'CrewForm-CLI/1.0' },
        body: params.toString(),
        signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
        return `Grammar check failed: HTTP ${response.status} ${response.statusText}`;
    }

    interface LTMatch {
        message: string; offset: number; length: number;
        replacements: { value: string }[];
        rule: { category: { name: string } };
        context: { text: string };
    }
    interface LTResponse {
        matches: LTMatch[];
        language: { name: string; detectedLanguage?: { name: string } };
    }

    const data = await response.json() as LTResponse;
    if (data.matches.length === 0) {
        return `✅ No grammar, spelling, or style issues found. Language: ${data.language.detectedLanguage?.name ?? data.language.name}.`;
    }

    const lang = data.language.detectedLanguage?.name ?? data.language.name;
    let result = `Found ${data.matches.length} issue(s) (Language: ${lang}):\n\n`;
    for (let i = 0; i < Math.min(data.matches.length, 20); i++) {
        const m = data.matches[i];
        const suggestions = m.replacements.slice(0, 3).map(r => `"${r.value}"`).join(', ');
        result += `${i + 1}. [${m.rule.category.name}] ${m.message}\n`;
        result += `   Context: "...${m.context.text}..."\n`;
        if (suggestions) result += `   Suggestions: ${suggestions}\n`;
        result += '\n';
    }
    return result;
}

// ─── Tool-Use Loop ───────────────────────────────────────────────────────────

interface ToolUseMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content?: string | null;
    tool_calls?: ToolCall[];
    tool_call_id?: string;
}

export interface ToolUseResult {
    result: string;
    usage: TokenUsage;
    toolCallsMade: number;
    toolCallLogs: ToolCallLog[];
}

/**
 * Execute an OpenAI-compatible tool-use loop.
 * Calls the LLM, processes tool_calls, feeds results back, repeats.
 * Max 10 rounds to prevent infinite loops.
 */
export async function executeWithToolLoop(
    callLLM: (messages: ToolUseMessage[], tools: ToolDefinition[]) => Promise<{
        message: { role: string; content: string | null; tool_calls?: ToolCall[] };
        usage: { promptTokens: number; completionTokens: number };
    }>,
    systemPrompt: string,
    userPrompt: string,
    toolNames: string[],
    serperApiKey?: string,
    onToolCall?: (name: string, args: Record<string, unknown>) => void,
    mcpToolDefs?: ToolDefinition[],
    mcpServers?: McpServerConfig[],
): Promise<ToolUseResult> {
    const tools = getToolDefinitions(toolNames, mcpToolDefs);
    const enabledTools = new Set([...toolNames, ...tools.map(t => t.function.name)]);
    const messages: ToolUseMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    const MAX_ROUNDS = 10;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let toolCallsMade = 0;
    const toolCallLogs: ToolCallLog[] = [];

    for (let round = 0; round < MAX_ROUNDS; round++) {
        const response = await callLLM(messages, tools);
        totalPromptTokens += response.usage.promptTokens;
        totalCompletionTokens += response.usage.completionTokens;

        const assistantMessage = response.message;

        // If no tool calls, we're done
        if (!assistantMessage.tool_calls || assistantMessage.tool_calls.length === 0) {
            const totalTokens = totalPromptTokens + totalCompletionTokens;
            const costEstimateUSD = (totalPromptTokens / 1_000_000) * 5 + (totalCompletionTokens / 1_000_000) * 15;
            return {
                result: assistantMessage.content ?? '',
                usage: { promptTokens: totalPromptTokens, completionTokens: totalCompletionTokens, totalTokens, costEstimateUSD },
                toolCallsMade,
                toolCallLogs,
            };
        }

        // Add assistant message with tool_calls
        messages.push({
            role: 'assistant',
            content: assistantMessage.content,
            tool_calls: assistantMessage.tool_calls,
        });

        // Execute each tool call
        for (const toolCall of assistantMessage.tool_calls) {
            toolCallsMade++;

            let parsedArgs: Record<string, unknown> = {};
            try { parsedArgs = JSON.parse(toolCall.function.arguments) as Record<string, unknown>; } catch { /* ignore */ }

            const toolName = toolCall.function.name;
            const callStart = Date.now();
            let result: string;

            if (!enabledTools.has(toolName)) {
                result = `Error: Tool "${toolName}" is not enabled for this agent.`;
            } else if (toolName === 'web_search') {
                if (!isRecord(parsedArgs)) {
                    result = 'Error: Web search arguments must be a JSON object.';
                } else {
                    const validated = validateWebSearchQuery(parsedArgs.query);
                    if (!validated.ok) {
                        result = validated.error;
                    } else {
                        if (onToolCall) onToolCall(toolName, redactWebSearchCallbackArgs());
                        result = await executeWebSearch(validated.query, serperApiKey);
                    }
                }
            } else {
                if (onToolCall) onToolCall(toolName, parsedArgs);
                result = await executeToolCall(toolCall, serperApiKey, mcpServers);
            }

            const durationMs = Date.now() - callStart;
            toolCallLogs.push(buildToolCallLogEntry(toolName, parsedArgs, result, durationMs));

            messages.push({
                role: 'tool',
                tool_call_id: toolCall.id,
                content: result,
            });
        }
    }

    // Hit max rounds
    const totalTokens = totalPromptTokens + totalCompletionTokens;
    const costEstimateUSD = (totalPromptTokens / 1_000_000) * 5 + (totalCompletionTokens / 1_000_000) * 15;
    const lastAssistant = messages.filter(m => m.role === 'assistant').pop();

    return {
        result: lastAssistant?.content ?? '[Tool-use loop reached maximum rounds without final response]',
        usage: { promptTokens: totalPromptTokens, completionTokens: totalCompletionTokens, totalTokens, costEstimateUSD },
        toolCallsMade,
        toolCallLogs,
    };
}
