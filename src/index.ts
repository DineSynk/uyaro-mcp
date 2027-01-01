#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { isLoginInProgress, loginWithDeviceFlow, refreshSessionIfNeeded } from './auth.js';
import { executeCommand, listAllCommands, readMenuDesignPrompt, uploadMenuDesign, type ApiResult } from './api.js';
import { apiKey, BASE_URL, getAuthHeaders, isLoggedIn, readConfig } from './config.js';

process.on('uncaughtException', (err) => {
    process.stderr.write(`[uyaro] uncaughtException: ${err.message}\n`);
});
process.on('unhandledRejection', (reason) => {
    process.stderr.write(`[uyaro] unhandledRejection: ${reason}\n`);
});

const server = new McpServer({ name: '@uyaro/mcp', version: '0.2.1' });

// ── Helpers ────────────────────────────────────────────────────────────────────

function text(t: string) {
    return { content: [{ type: 'text' as const, text: t }] };
}

function json(data: unknown) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function error(message: string) {
    return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true };
}

/** Wait up to `ms` for isLoggedIn() to become true (polls every 1s) */
async function waitForLogin(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (isLoggedIn()) return true;
        await new Promise((r) => setTimeout(r, 1000));
    }
    return isLoggedIn();
}

/** What to tell the agent when there is no login to work with; undefined when there is. */
async function whyNotLoggedIn(): Promise<string | undefined> {
    // If login is in progress, wait up to 30s for the token
    if (!isLoggedIn() && isLoginInProgress() && !(await waitForLogin(30_000))) {
        return `Login is still in progress. Please complete login in your browser first.`;
    }
    return (await refreshSessionIfNeeded()) ? undefined : `Not logged in. Call the 'login' tool first.`;
}

// ── Tools ──────────────────────────────────────────────────────────────────────

server.registerTool(
    'login',
    {
        description:
            'Authenticate with Uyaro POS via browser. Returns a URL and short code — show them to the user ' +
            'and ask them to open the URL and enter the code. The token is saved automatically once login ' +
            'completes in the browser. After the user confirms, call run_command("stores list") to verify the session.',
    },
    async () => {
        if (apiKey()) {
            return text(
                `Using the key in UYARO_API_KEY, so no login is needed. It can only do what its owner granted; ` +
                    `a command outside that is refused by the API. Use run_command to operate the Uyaro backend.`,
            );
        }

        if (await refreshSessionIfNeeded()) {
            const config = readConfig();
            return text(
                `Already logged in. Token expires ${new Date(config.expiresAt!).toLocaleString()}. ` +
                    `Use run_command to operate the Uyaro backend.`,
            );
        }

        const { verificationUri, userCode, verificationUriComplete } = await loginWithDeviceFlow();

        return text(
            `🔐 Login required.\n\n` +
                `1. Open this URL in a browser:\n   ${verificationUriComplete}\n\n` +
                `   Or go to: ${verificationUri}\n` +
                `   And enter code: ${userCode}\n\n` +
                `2. Complete login in the browser.\n\n` +
                `3. Then call run_command with "stores list" to confirm login succeeded.`,
        );
    },
);

server.registerTool(
    'run_command',
    {
        description:
            'Run any Uyaro command (see list_commands; generated from the live API spec, so it is always current). ' +
            'Path params go positionally or as --name=value; other --name=value flags become the query (GET) or JSON body. ' +
            'Values are parsed as JSON when possible, so --amount=100, --active=true and --items=\'[...]\' keep their types. ' +
            'Examples: "customers read --id=<merchantId>", "stores list --merchantId=<id>", ' +
            '"purchases create --merchantId=x --storeId=y --terminalId=z". ' +
            'Call get_docs first when operating an unfamiliar domain.',
        inputSchema: {
            command: z
                .string()
                .describe('CLI command to run, e.g. "customers read --id=abc123"'),
        },
    },
    async ({ command }) => {
        const notReady = await whyNotLoggedIn();
        if (notReady) return text(notReady);
        const result = await executeCommand(command);
        return result.ok ? json(result.data) : error(result.error);
    },
);

// The ids become part of an address, so they can only be ids.
const uyaroId = z.string().regex(/^[0-9a-f]{18}$/i);
const menuStore = {
    merchantId: uyaroId.describe('The merchant id'),
    storeId: uyaroId.describe('The store id; every store has its own menu page'),
};

server.registerTool(
    'menu_design_prompt',
    {
        description:
            "Read how to design a store's own guest menu page (the page guests open from the QR code): the slots for live data, " +
            "what is allowed, an example, and the store's menu as sample data. Always call this before writing a design. " +
            'The owner switches the feature on in the dashboard, under Settings > Features.',
        inputSchema: menuStore,
    },
    async (store) => {
        const notReady = await whyNotLoggedIn();
        if (notReady) return text(notReady);
        const result: ApiResult = await readMenuDesignPrompt(store);
        if (!result.ok) return error(result.error);
        const { prompt } = result.data as { prompt?: unknown };
        return typeof prompt === 'string' ? text(prompt) : json(result.data);
    },
);

server.registerTool(
    'menu_design_upload',
    {
        description:
            "Upload a design of a store's guest menu page, written by the rules of menu_design_prompt. It is checked and kept as a draft; " +
            'guests see nothing yet. If it is refused, the answer lists what to correct by line: correct it and upload again. ' +
            'Then ask the user to look at it in the dashboard, under QR Menu, and publish it there. Only a person can publish.',
        inputSchema: {
            ...menuStore,
            html: z.string().describe('The whole design: one <style>, then the HTML'),
        },
    },
    async ({ html, ...store }) => {
        const notReady = await whyNotLoggedIn();
        if (notReady) return text(notReady);
        const result = await uploadMenuDesign(store, html);
        return result.ok ? json(result.data) : error(result.error);
    },
);

server.registerTool(
    'get_docs',
    {
        description:
            'Get documentation for a Uyaro domain. Always call this before operating an unfamiliar domain. ' +
            'Explains concepts, workflows, constraints, and field quirks. ' +
            'Omit domain to list all available domains.',
        inputSchema: {
            domain: z
                .string()
                .optional()
                .describe(
                    'Domain name: customers, purchases, payments, wallet, terminals, kot, menus, ' +
                        'product-catalogue, campaigns, analytics, contracts, recipes, reports, printers, invoices, auth. ' +
                        'Omit to list all.',
                ),
        },
    },
    async ({ domain }) => {
        const url = domain
            ? `${BASE_URL}/cli/docs/${encodeURIComponent(domain)}`
            : `${BASE_URL}/cli/docs`;

        const res = await fetch(url, { headers: getAuthHeaders() });

        if (res.status === 404) {
            return error(
                `Domain '${domain}' not found. Call get_docs without a domain to see all available domains.`,
            );
        }
        if (!res.ok) return error(`Failed to fetch docs: ${res.statusText}`);

        // /cli/docs returns the doc itself, not the usual { status, data } envelope.
        const body = (await res.json()) as { data?: unknown };
        return json(body.data ?? body);
    },
);

server.registerTool(
    'list_commands',
    {
        description:
            'List all available Uyaro CLI commands grouped by domain, generated from the live API spec. ' +
            'Use this to discover what operations are available.',
    },
    async () => {
        const result = await listAllCommands();
        if (result.ok) return json(result.data);
        return error(result.error);
    },
);

// ── Startup ───────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write('@uyaro/mcp ready\n');
