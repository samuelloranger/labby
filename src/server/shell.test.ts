import { expect, test } from 'bun:test';
import { renderShell } from './shell';
import { hub } from './sse/hub';

const TEMPLATE =
  '<!doctype html><html data-theme="__LABBY_THEME__"><head><title>Labby</title></head><body><div id="app"></div></body></html>';

test('renderShell patches the theme token and inlines the widget snapshot', () => {
  hub.publish('int:987654', { error: 'shell-test' });
  const out = renderShell(TEMPLATE);
  expect(out).not.toContain('__LABBY_THEME__');
  expect(out).toContain('id="labby-custom-css"');
  expect(out).toContain('id="labby-snapshot"');
  expect(out).toContain('shell-test');
});

test('auth screen shell carries the marker and never the widget snapshot', () => {
  hub.publish('int:987655', { error: 'must-not-leak' });
  const out = renderShell(TEMPLATE, { authScreen: { kind: 'forbidden', user: 'eve@example.com' } });
  expect(out).not.toContain('__LABBY_THEME__');
  expect(out).toContain('id="labby-custom-css"');
  expect(out).not.toContain('labby-snapshot');
  expect(out).not.toContain('must-not-leak');
  expect(out).toContain(
    '<script id="labby-auth-screen" type="application/json">{"kind":"forbidden","user":"eve@example.com"}</script>',
  );
});

test('auth screen shell carries the signed-out marker', () => {
  const out = renderShell(TEMPLATE, { authScreen: { kind: 'signed-out' } });
  expect(out).toContain(
    '<script id="labby-auth-screen" type="application/json">{"kind":"signed-out"}</script>',
  );
});

test('auth screen shell carries the sign-in-failed marker', () => {
  const out = renderShell(TEMPLATE, { authScreen: { kind: 'sign-in-failed' } });
  expect(out).toContain(
    '<script id="labby-auth-screen" type="application/json">{"kind":"sign-in-failed"}</script>',
  );
});

test('auth screen shell carries the password-login marker and error', () => {
  const out = renderShell(TEMPLATE, {
    authScreen: { kind: 'password-login', error: 'Incorrect password.' },
  });
  expect(out).toContain(
    '<script id="labby-auth-screen" type="application/json">{"kind":"password-login","error":"Incorrect password."}</script>',
  );
});

test('password-login error escapes closing script tags', () => {
  const out = renderShell(TEMPLATE, {
    authScreen: { kind: 'password-login', error: '</script><script>alert(1)</script>' },
  });
  expect(out).not.toContain('</script><script>alert(1)');
  expect(out).toContain('\\u003c/script>');
});

test('auth screen marker escapes provider-supplied names', () => {
  const out = renderShell(TEMPLATE, {
    authScreen: { kind: 'forbidden', user: '</script><script>alert(1)</script>' },
  });
  expect(out).not.toContain('</script><script>alert(1)');
  expect(out).toContain('\\u003c/script>');
});

test('auth screen marker keeps $ replacement patterns literal', () => {
  const user = "a$'b$&c@example.com";
  const out = renderShell(TEMPLATE, { authScreen: { kind: 'forbidden', user } });
  expect(out).toContain(
    `<script id="labby-auth-screen" type="application/json">{"kind":"forbidden","user":"${user}"}</script>`,
  );
  expect(out.split('</head>').length - 1).toBe(1);
});
