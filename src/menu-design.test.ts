import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// The real server over stdio, with the API answered by a stand-in that says back what it was asked.
const STAND_IN = `
globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
    const { pathname } = new URL(url);
    const { html } = body ? JSON.parse(body) : {};
    if (method === 'GET' && pathname.endsWith('/prompt')) return Response.json({ status: 'SUCCESS', data: { prompt: 'Design the menu page\\nof ' + pathname } });
    if (html?.includes('<script')) return Response.json({ status: 'ERROR', errorCodes: ['MN0014'], errorMessage: 'Nothing was saved.\\nLine 2: <script> is not allowed' }, { status: 400 });
    return Response.json({ status: 'SUCCESS', data: { asked: method + ' ' + pathname, html } });
};`;

const store = { merchantId: '84affc60ad3a900934', storeId: '84affc60ad3a900935' };
const folder = mkdtempSync(join(tmpdir(), 'uyaro-mcp-'));
const client = new Client({ name: 'menu-design', version: '1.0.0' });

beforeAll(async () => {
    const preload = join(folder, 'api.ts');
    writeFileSync(preload, STAND_IN);
    await client.connect(
        new StdioClientTransport({
            command: process.execPath,
            args: ['--preload', preload, join(import.meta.dir, 'index.ts')],
            env: { PATH: process.env.PATH ?? '', HOME: folder, UYARO_API_KEY: 'uyr_example' },
            stderr: 'ignore',
        }),
    );
});
afterAll(async () => {
    await client.close();
    rmSync(folder, { recursive: true });
});

const call = async (name: string, args: Record<string, unknown>) => {
    const { content, isError } = await client.callTool({ name, arguments: args });
    const [first] = content as Array<{ text: string }>;
    return { text: first?.text ?? '', isError: isError === true };
};

describe('menu design tools', () => {
    test('the instructions arrive as text to read, not as JSON', async () => {
        expect(await call('menu_design_prompt', store)).toEqual({
            text: `Design the menu page\nof /menus/designs/${store.merchantId}/${store.storeId}/prompt`,
            isError: false,
        });
    });

    test('a design arrives as it was written, quotes and lines and all', async () => {
        const html = `<style>\np{content:"·"}\n</style>\n<p class='a'>It's --fine=1 {{store.name}}</p>`;
        const { text } = await call('menu_design_upload', { ...store, html });
        expect(JSON.parse(text)).toEqual({ asked: `POST /menus/designs/${store.merchantId}/${store.storeId}`, html });
    });

    test('a refusal says what to correct', async () => {
        const { text, isError } = await call('menu_design_upload', { ...store, html: '<style></style>\n<script>' });
        expect(isError).toBe(true);
        expect(text).toContain('Line 2: <script> is not allowed');
    });

    test('an id that is a path goes nowhere', async () => {
        const { text, isError } = await call('menu_design_upload', { merchantId: '..', storeId: '..', html: 'x' });
        expect(isError).toBe(true);
        expect(text).not.toContain('asked');
    });

    test('no tool publishes', async () => {
        const { tools } = await client.listTools();
        expect(tools.map(({ name }) => name).sort()).toEqual(['get_docs', 'list_commands', 'login', 'menu_design_prompt', 'menu_design_upload', 'run_command']);
    });
});
