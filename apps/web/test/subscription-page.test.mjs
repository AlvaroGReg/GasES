// Run from apps/web: node --test test/subscription-page.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, beforeEach, afterEach, test } from 'node:test';
import { createElement, act } from 'react';
import { createServer } from 'vite';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
let server, SubscriptionPage, createRoot, dom, root, calls, eligible, postStatus;
const originalFetch = globalThis.fetch;

before(async () => {
    const initialDom = new JSDOM('<div></div>', { url: 'http://localhost/' });
    globalThis.window = initialDom.window;
    globalThis.document = initialDom.window.document;
    ({ createRoot } = await import('react-dom/client'));
    initialDom.window.close();
    server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
    ({ SubscriptionPage } = await server.ssrLoadModule('/src/pages/SubscriptionPage.tsx'));
});

after(async () => { await server.close(); });

beforeEach(async () => {
    dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    calls = [];
    eligible = { provinces: [{ provinceId: '28', province: 'Madrid', sourceDate: '2026-11-30', observationCount: 3 }] };
    postStatus = 202;
    globalThis.fetch = async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/eligible-provinces')) {
            if (eligible instanceof Error) throw eligible;
            return { ok: true, json: async () => eligible };
        }
        return { status: postStatus };
    };
    root = createRoot(document.getElementById('root'));
    await act(async () => { root.render(createElement(SubscriptionPage)); });
});

afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.fetch = originalFetch;
});

async function click(selector) {
    await act(async () => document.querySelector(selector).click());
}

async function setValue(selector, value) {
    await act(async () => {
        const element = document.querySelector(selector);
        const prototype = element.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
        element.dispatchEvent(new window.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    });
}

const national = 'fieldset:nth-of-type(1) input[type=checkbox]';
const provincial = 'fieldset:nth-of-type(2) input[type=checkbox]';
const submit = () => click('button[type=submit]');
const posts = () => calls.filter(({ options }) => options?.method === 'POST');

test('submits independently selected national threshold and provincial weekly update', async () => {
    await setValue('#subscription-email', '  USER@example.com  ');
    await click(national);
    await setValue('#national-target', '1,2345');
    await click(provincial);
    assert.match(document.querySelector('#province').textContent, /Madrid.*2026-11-30.*3 observaciones/);
    await setValue('#province', '28');
    await setValue('#provincial-mode', 'periodic');
    await setValue('#provincial-frequency', 'weekly');
    await submit();
    assert.deepEqual(JSON.parse(posts()[0].options.body), {
        email: 'user@example.com',
        national: { mode: 'threshold', targetPrice: '1.2345' },
        provincial: { provinceId: '28', mode: 'periodic', frequency: 'weekly' },
    });
    assert.match(document.querySelector('[role=status]').textContent, /Revisa tu correo electrónico y confirma la suscripción/);
    assert.match(document.querySelector('[role=status]').textContent, /Para cambiar tus preferencias, cancela la suscripción y crea otra/);
    assert.equal(document.querySelector('[role=status] .subscription-confirmation__primary').textContent, 'Revisa tu correo electrónico y confirma la suscripción para activar la alerta.');
    assert.equal(document.querySelector('[role=status] .subscription-confirmation__secondary').textContent, 'Para cambiar tus preferencias, cancela la suscripción y crea otra.');
    assert.equal(document.querySelector('.subscription-page > p'), null);
    assert.equal(document.querySelector('form'), null);
});

test('validates email, selected reference, positive precision and province before posting', async () => {
    await submit();
    assert.ok(document.querySelector('[role=alert]'));
    await setValue('#subscription-email', 'user@example.com');
    await submit();
    assert.equal(posts().length, 0);
    await click(national);
    for (const value of ['0', '-1', '1.23456', 'abc']) {
        await setValue('#national-target', value);
        await submit();
        assert.ok(document.querySelector('[role=alert]'));
        assert.equal(posts().length, 0);
    }
    await setValue('#national-target', '1.2');
    await click(provincial);
    await setValue('#provincial-target', '1.3');
    await submit();
    assert.equal(posts().length, 0);
    await setValue('#province', '28');
    await submit();
    assert.equal(posts().length, 1);
});

test('a failed submission shows a generic error and allows retry', async () => {
    postStatus = 500;
    await setValue('#subscription-email', 'user@example.com');
    await click(national);
    await setValue('#national-mode', 'periodic');
    await submit();
    assert.match(document.querySelector('[role=alert]').textContent, /No se pudo procesar/);
    assert.deepEqual(JSON.parse(posts()[0].options.body).national, { mode: 'periodic', frequency: 'daily' });
    postStatus = 202;
    await submit();
    assert.equal(posts().length, 2);
    assert.match(document.querySelector('[role=status]').textContent, /Revisa tu correo electrónico y confirma la suscripción/);
});

test('province lookup failure blocks provincial requests but permits national subscriptions', async () => {
    await act(async () => root.unmount());
    eligible = new Error('network error');
    root = createRoot(document.getElementById('root'));
    await act(async () => root.render(createElement(SubscriptionPage)));
    await click(provincial);
    assert.match(document.querySelector('[role=status]').textContent, /No se pudieron cargar las provincias/);
    assert.equal(document.querySelector('#province').disabled, true);
    await setValue('#subscription-email', 'user@example.com');
    await setValue('#provincial-mode', 'periodic');
    await submit();
    assert.equal(posts().length, 0);
    await click(provincial);
    await click(national);
    await setValue('#national-mode', 'periodic');
    await submit();
    assert.deepEqual(JSON.parse(posts()[0].options.body), {
        email: 'user@example.com',
        national: { mode: 'periodic', frequency: 'daily' },
        provincial: null,
    });
});
