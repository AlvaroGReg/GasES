import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let server;
let readTokenRoute;
let TokenPage;
let I18nProvider;

before(async () => {
    server = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: 'custom' });
    ({ readTokenRoute, TokenPage } = await server.ssrLoadModule('/src/pages/TokenPage.tsx'));
    ({ I18nProvider } = await server.ssrLoadModule('/src/i18n.tsx'));
});

after(async () => {
    await server?.close();
    delete globalThis.window;
});

function open(hash) {
    const replacements = [];
    globalThis.window = {
        location: { hash, pathname: '/', search: '' },
        history: { state: null, replaceState: (...args) => replacements.push(args) },
        localStorage: { getItem: () => null },
    };
    return replacements;
}

test('reads the email link and immediately removes its token from history', () => {
    for (const [path, action] of [['confirmar', 'confirm'], ['cancelar', 'cancel']]) {
        const replacements = open(`#/${path}#token=secret`);
        assert.deepEqual(readTokenRoute(), { action, token: 'secret' });
        assert.equal(replacements[0][2], `/#/${path}`);
        assert.ok(!JSON.stringify(replacements).includes('secret'));
    }
});

test('rejects ambiguous token parameters while still scrubbing the fragment', () => {
    const replacements = open('#/confirmar#token=first&token=second');
    assert.deepEqual(readTokenRoute(), { action: 'confirm', token: '' });
    assert.equal(replacements[0][2], '/#/confirmar');
});

test('opening either page does not submit and requires an explicit action', () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => { throw new Error('Opening a link must not submit'); };
    try {
        for (const action of ['confirm', 'cancel']) {
            open(`#/${action}`);
            const html = renderToStaticMarkup(createElement(I18nProvider, null,
                createElement(TokenPage, { route: { action, token: 'secret' } })));
            assert.match(html, /<button type="button"/);
            assert.ok(!html.includes('secret'));
        }
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('a missing token cannot be submitted', () => {
    open('#/confirmar');
    const html = renderToStaticMarkup(createElement(I18nProvider, null,
        createElement(TokenPage, { route: { action: 'confirm', token: '' } })));
    assert.match(html, /role="alert"/);
    assert.doesNotMatch(html, /<button/);
});
