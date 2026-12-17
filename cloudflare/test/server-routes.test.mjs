// Route-level coverage for the Hono app exported by src/server.ts.
//
// These exercise the real app.fetch() pipeline (session middleware + route
// handlers) against in-memory R2 and WorkspaceAgent doubles — see
// helpers/env.mjs for the doubles and the cloudflare:* stub loader that lets
// server.ts import under the plain tsx test loader.
//
// Notes on observed behavior (asserted below):
//   * Routes that validate with `zod.parse()` rely on the app-level onError
//     handler to map ZodError to a 400. The invalid-body tests below cover
//     that mapping.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createTestIdentityIssuer } from './helpers/identity.mjs';

import {
  importServer,
  makeEnv,
  openSession,
  Session,
  cookieFrom,
  csrfCookieFrom,
  makeImportBundle,
  seedGalleryItem,
} from './helpers/env.mjs';
import {
  CAIL_IDENTITY_AUDIENCE,
  CAIL_IDENTITY_HEADER,
  CAIL_CANONICAL_ISSUER,
} from '../src/lib/cail-identity.ts';
import { galleryOwnerTag } from '../src/lib/gallery.ts';
import { DEFAULT_CAIL_MODEL } from '../src/lib/cail-model.ts';
import { addWorkspaceDownload } from '../src/lib/downloads.ts';

const app = await importServer();
const deployedV1Fixture = JSON.parse(
  await readFile(new URL('./fixtures/deployed-v1-relationships.json', import.meta.url), 'utf8'),
);

const JSON_HEADERS = { 'content-type': 'application/json' };

function captureStructuredLogs() {
  const values = [];
  const methods = ['log', 'warn', 'error'];
  const originals = new Map(methods.map((method) => [method, console[method]]));
  for (const method of methods) {
    console[method] = (...args) => values.push(...args);
  }
  return {
    events() {
      return values.filter((value) => value?.['event.name']);
    },
    text() {
      return JSON.stringify(values);
    },
    restore() {
      for (const [method, original] of originals) console[method] = original;
    },
  };
}

function jsonInit(method, body) {
  return { method, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

async function createWorkspace(session, name = 'Workspace') {
  const res = await session.request(app, '/api/workspaces', jsonInit('POST', { name }));
  assert.equal(res.status, 201);
  return (await res.json()).workspace;
}

async function readError(response) {
  const body = await response.json();
  assert.ok(body.error);
  assert.match(body.error.code, /^[a-z_]+$/);
  assert.match(body.error.message, /\S/);
  return body.error;
}

async function makeRouteCredential(overrides = {}) {
  const issuer = await createTestIdentityIssuer({ kid: 'route-key' });
  const token = await issuer.mintIdentityJwt({
    audience: CAIL_IDENTITY_AUDIENCE,
    entitlements: ['tools', 'agent-studio'],
    ...overrides,
  });
  // Keyring gateway leg (identity-keyring-v1): same person, gateway audience.
  const gatewayClaims = { audience: 'cail:gateway' };
  if (overrides.subject !== undefined) gatewayClaims.subject = overrides.subject;
  const gatewayToken = await issuer.mintIdentityJwt(gatewayClaims);
  return { token, gatewayToken, jwks: issuer.jwksJson };
}

function keyringHeaders(token, gatewayToken) {
  return {
    [CAIL_IDENTITY_HEADER]: token,
    'x-cail-gateway-identity-jwt': gatewayToken,
  };
}

function configureRequiredIdentity(env, jwks, issuer = CAIL_CANONICAL_ISSUER) {
  Object.assign(env, {
    CAIL_REQUIRE_IDENTITY: 'true',
    CAIL_IDENTITY_ISSUER: issuer,
    CAIL_IDENTITY_JWKS: jwks,
    CAIL_API_BASE: 'https://model-api.example.edu',
    CAIL_CANONICAL_ORIGIN: 'https://studio.test',
    CAIL_BASE_PATH: '/agent-studio',
    GATEWAY: { fetch: async () => new Response('not configured for this test', { status: 500 }) },
  });
}

// ---------------------------------------------------------------------------
// Session / middleware at the route level
// ---------------------------------------------------------------------------

test('health check is public and needs no session', async () => {
  const { env } = makeEnv();
  const res = await app.fetch(new Request('https://studio.test/health'), env, {});
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    service: 'agent-studio',
    version_id: null,
  });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('Worker request boundary correlates canonical errors without logging request content', async () => {
  const { env } = makeEnv();
  const requestId = '11111111-1111-4111-8111-111111111111';
  const capture = captureStructuredLogs();
  try {
    const response = await app.fetch(
      new Request('https://studio.test/api/gallery/abcdef12-3?diagnostic=PRIVATE-QUERY-VALUE', {
        headers: { 'x-cail-request-id': requestId },
      }),
      env,
      {},
    );
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('x-cail-request-id'), requestId);
    assert.equal(response.headers.get('x-request-id'), null);
    const body = await response.json();
    assert.equal(body.error.cail.request_id, requestId);

    const events = capture.events();
    const received = events.filter((event) => event['event.name'] === 'cail.request.received');
    const completed = events.filter((event) => event['event.name'] === 'cail.request.completed');
    assert.equal(received.length, 1);
    assert.equal(completed.length, 1);
    assert.equal(received[0]['cail.request.id'], requestId);
    assert.equal(completed[0]['cail.request.id'], requestId);
    assert.equal(received[0]['url.template'], '/api/gallery/{id}');
    assert.equal(completed[0]['url.template'], '/api/gallery/{id}');
    assert.equal(completed[0]['http.response.status_code'], 404);
    assert.equal(completed[0]['cail.outcome'], 'client_error');
    assert.equal(completed[0]['cail.outcome.reason'], 'client_error');
    assert.equal(completed[0]['error.type'], 'client_error');
    assert.ok(Number.isFinite(completed[0]['cail.operation.duration_ms']));
    assert.ok(completed[0]['cail.operation.duration_ms'] >= 0);
    assert.doesNotMatch(capture.text(), /PRIVATE-QUERY-VALUE|Gallery item not found|abcdef12-3/);
  } finally {
    capture.restore();
  }
});

test('Worker response correlation preserves an untouched asset stream', async () => {
  const { env } = makeEnv();
  let pulled = false;
  let cancelled = false;
  const bodyBytes = new TextEncoder().encode('asset-bytes');
  env.ASSETS = {
    fetch: async () => new Response(new ReadableStream({
      pull(controller) {
        pulled = true;
        controller.enqueue(bodyBytes);
      },
      cancel() {
        cancelled = true;
      },
    }), { headers: { 'content-type': 'application/javascript' } }),
  };
  const requestId = '22222222-2222-4222-8222-222222222222';
  const capture = captureStructuredLogs();
  try {
    const response = await app.fetch(
      new Request('https://studio.test/assets/app.js?diagnostic=PRIVATE-ASSET-QUERY', {
        headers: { 'x-cail-request-id': requestId },
      }),
      env,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-cail-request-id'), requestId);
    assert.equal(response.bodyUsed, false);
    const completed = capture.events().filter((event) => event['event.name'] === 'cail.request.completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0]['url.template'], '/assets/{path}');
    assert.equal(completed[0]['http.response.status_code'], 200);
    assert.equal(completed[0]['cail.outcome'], 'ok');
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.deepEqual([...first.value], [...bodyBytes]);
    assert.equal(pulled, true);
    await reader.cancel();
    assert.equal(cancelled, true);
    assert.doesNotMatch(capture.text(), /PRIVATE-ASSET-QUERY/);
  } finally {
    capture.restore();
  }
});

test('invalid logging environment reports a fixed diagnostic and keeps the app healthy', async () => {
  for (const [configuredValue, requestId] of [
    [undefined, '33333333-3333-4333-8333-333333333333'],
    ['invalid', '44444444-4444-4444-8444-444444444444'],
  ]) {
    const { env } = makeEnv();
    if (configuredValue === undefined) delete env.CAIL_LOG_ENV;
    else env.CAIL_LOG_ENV = configuredValue;
    const capture = captureStructuredLogs();
    try {
      const response = await app.fetch(
        new Request('https://studio.test/health', {
          headers: { 'x-cail-request-id': requestId },
        }),
        env,
        {},
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-cail-request-id'), requestId);
      assert.deepEqual(await response.json(), {
        ok: true,
        service: 'agent-studio',
        version_id: null,
      });
      assert.equal(capture.events().length, 0);
      assert.match(capture.text(), /logging_configuration_invalid/);
    } finally {
      capture.restore();
    }
  }
});

test('configured base path mounts assets, API, health, and sockets under one prefix', async () => {
  const { env } = makeEnv();
  env.CAIL_BASE_PATH = '/agent-studio';

  const outside = await app.fetch(new Request('https://studio.test/api/session'), env, {});
  assert.equal(outside.status, 404);

  const mountedSession = await app.fetch(
    new Request('https://studio.test/agent-studio/api/session'), env, {},
  );
  assert.equal(mountedSession.status, 200);
  assert.match(mountedSession.headers.get('set-cookie') || '', /Path=\/agent-studio/);

  const asset = await app.fetch(
    new Request('https://studio.test/agent-studio/assets/app.js'), env, {},
  );
  assert.equal(await asset.text(), 'asset:/assets/app.js');
});

test('health check reports unhealthy when SESSION_SECRET is missing', async () => {
  const { env } = makeEnv();
  delete env.SESSION_SECRET;
  const res = await app.fetch(new Request('https://studio.test/health'), env, {});
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await readError(res)).code, 'session_secret_missing');
});


test('production health rejects a JWKS shape the shared identity loader cannot import', async () => {
  const { env } = makeEnv();
  const issuer = await createTestIdentityIssuer({ kid: 'runtime-invalid-key' });
  const jwks = JSON.parse(issuer.jwksJson);
  jwks.keys[0].n = 'AQ';
  configureRequiredIdentity(env, JSON.stringify(jwks));

  const res = await app.fetch(new Request('https://studio.test/agent-studio/health'), env, {});
  assert.equal(res.status, 503);
  assert.equal((await readError(res)).code, 'cail_identity_jwks_invalid');
});

test('identity-required staging health rejects malformed JWKS before runtime requests', async () => {
  const { env } = makeEnv();
  Object.assign(env, {
    CAIL_REQUIRE_IDENTITY: 'true',
    CAIL_IDENTITY_ISSUER: CAIL_CANONICAL_ISSUER,
    CAIL_IDENTITY_JWKS: '{not-json',
  });

  const res = await app.fetch(new Request('https://studio.test/health'), env, {});
  assert.equal(res.status, 503);
  assert.equal((await readError(res)).code, 'cail_identity_jwks_invalid');
});

test('startup guard refuses application traffic when SESSION_SECRET is missing', async () => {
  const { env } = makeEnv();
  delete env.SESSION_SECRET;
  const res = await app.fetch(new Request('https://studio.test/api/session'), env, {});
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal((await readError(res)).code, 'session_secret_missing');
});

test('startup guard refuses enforced identity without verifier configuration', async () => {
  const { env } = makeEnv();
  env.CAIL_REQUIRE_IDENTITY = 'true';
  const res = await app.fetch(new Request('https://studio.test/api/session'), env, {});
  assert.equal(res.status, 503);
  assert.equal((await readError(res)).code, 'cail_identity_issuer_missing');
});

test('identity-required session bootstrap returns the canonical login challenge', async () => {
  const { env } = makeEnv();
  const issuer = await createTestIdentityIssuer({ kid: 'auth-required-key' });
  configureRequiredIdentity(env, issuer.jwksJson);

  const res = await app.fetch(new Request('https://studio.test/agent-studio/api/session'), env, {});
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error.code, 'authentication_required');
  assert.equal(body.error.message, 'Sign in to continue.');
  assert.equal(body.error.launch, '/agent-studio');
  assert.equal(Object.keys(body.error).sort().join(','), 'code,launch,message');
});

test('identity-required gallery routes reject anonymous callers', async () => {
  const { env } = makeEnv();
  const issuer = await createTestIdentityIssuer({ kid: 'gallery-auth-required-key' });
  configureRequiredIdentity(env, issuer.jwksJson);

  for (const path of [
    '/agent-studio/api/gallery',
    '/agent-studio/api/gallery/abcdef12-3',
    '/agent-studio/api/gallery/abcdef12-3/files/readme.md',
    '/agent-studio/api/gallery/abcdef12-3/panels/panel/preview',
  ]) {
    const res = await app.fetch(new Request(`https://studio.test${path}`), env, {});
    assert.equal(res.status, 401, `expected sign-in for ${path}`);
    assert.equal((await readError(res)).code, 'authentication_required');
  }
});

test('no cookie -> a signed session cookie is issued and reused', async () => {
  const { env } = makeEnv();
  const session = new Session(env);

  const first = await session.request(app, '/api/session');
  assert.equal(first.status, 200);
  const { sessionId } = await first.json();
  assert.match(sessionId, /^[a-f0-9]{32}$/);
  assert.ok(session.cookie, 'cookie issued on first request');

  // The carried cookie yields the same session id (stable identity).
  const second = await session.request(app, '/api/session');
  assert.equal((await second.json()).sessionId, sessionId);
});

test('a workspace follows the default until its owner picks another model, and follows again when they pick the default', async () => {
  const { env } = makeEnv();
  const { token, gatewayToken, jwks } = await makeRouteCredential();
  configureRequiredIdentity(env, jwks);
  const headers = keyringHeaders(token, gatewayToken);
  env.GATEWAY = { fetch: async () => Response.json({ object: 'list', data: [
    { id: DEFAULT_CAIL_MODEL, capabilities: ['text-generation', 'function-calling'] },
    { id: 'glm-5.3', capabilities: ['text-generation', 'function-calling'] },
  ] }) };
  const session = new Session(env);
  await session.request(app, '/api/session', { headers });
  const created = await session.request(app, '/api/workspaces', {
    ...jsonInit('POST', { name: 'Default model workspace' }), headers,
  });
  const workspace = (await created.json()).workspace;
  assert.equal(workspace.model, undefined);
  const patched = await session.request(app, `/api/workspaces/${workspace.id}`, {
    ...jsonInit('PATCH', { model: 'glm-5.3' }), headers,
  });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).workspace.model, 'glm-5.3');
  const rejected = await session.request(app, `/api/workspaces/${workspace.id}`, {
    ...jsonInit('PATCH', { model: 'unknown-model' }), headers,
  });
  assert.equal(rejected.status, 400);
  const reloaded = await session.request(app, `/api/workspaces/${workspace.id}`, { headers });
  assert.equal((await reloaded.json()).workspace.model, 'glm-5.3');
  const followed = await session.request(app, `/api/workspaces/${workspace.id}`, {
    ...jsonInit('PATCH', { model: DEFAULT_CAIL_MODEL }), headers,
  });
  assert.equal(followed.status, 200);
  const followedWorkspace = (await followed.json()).workspace;
  assert.equal(followedWorkspace.model, undefined);
  assert.equal(followedWorkspace.modelChosen, undefined);
});

test('concurrent anonymous reads issue independent cookies and reject a mixed CSRF session', async () => {
  const { env } = makeEnv();
  const [bootstrap, gallery] = await Promise.all([
    app.fetch(new Request('https://studio.test/api/session'), env, {}),
    app.fetch(new Request('https://studio.test/api/gallery?limit=100'), env, {}),
  ]);

  assert.equal(bootstrap.status, 200);
  assert.equal(gallery.status, 200);
  const bootstrapCookie = cookieFrom(bootstrap);
  const galleryCookie = cookieFrom(gallery);
  const bootstrapCsrf = csrfCookieFrom(bootstrap);
  assert.ok(bootstrapCookie);
  assert.ok(galleryCookie);
  assert.ok(bootstrapCsrf);
  assert.notEqual(bootstrapCookie, galleryCookie);

  // A browser that lets the later gallery response overwrite the session
  // cookie still holds the CSRF token minted for the bootstrap session. The
  // workspace read must reject that mixed pair rather than crossing sessions.
  const mixed = await app.fetch(
    new Request('https://studio.test/api/workspaces', {
      headers: {
        Cookie: galleryCookie,
        'X-CSRF-Token': bootstrapCsrf,
      },
    }),
    env,
    {},
  );
  assert.equal(mixed.status, 403);
  assert.equal((await readError(mixed)).code, 'csrf_token_invalid');
});

test('garbage cookie -> fresh session, never a 500', async () => {
  const { env } = makeEnv();
  const session = new Session(env);
  session.cookie = 'agent-studio-session=not.a-valid-signed-value';

  const res = await session.request(app, '/api/session');
  assert.equal(res.status, 200);
  const { sessionId } = await res.json();
  assert.match(sessionId, /^[a-f0-9]{32}$/);
  // A new signed cookie was minted to replace the garbage one.
  assert.ok(session.cookie);
  assert.notEqual(session.cookie, 'agent-studio-session=not.a-valid-signed-value');
});

test('verified canonical token is stored and forwarded to the workspace agent', async () => {
  const { env, agents } = makeEnv();
  const { token, gatewayToken, jwks } = await makeRouteCredential();
  configureRequiredIdentity(env, jwks);
  const headers = keyringHeaders(token, gatewayToken);
  const session = new Session(env);

  const sessionRes = await session.request(app, '/api/session', { headers });
  assert.equal(sessionRes.status, 200);
  const createRes = await session.request(
    app,
    '/api/workspaces',
    { ...jsonInit('POST', { name: 'Authenticated workspace' }), headers },
  );
  assert.equal(createRes.status, 201);

  const agent = [...agents.values()][0];
  assert.ok(agent);
  assert.equal(agent.credential, gatewayToken);
});

test('model credential refresh installs a verified gateway leg and is idempotent', async () => {
  const { env, agents } = makeEnv();
  const { token, gatewayToken, jwks } = await makeRouteCredential();
  configureRequiredIdentity(env, jwks);
  const headers = keyringHeaders(token, gatewayToken);
  const session = new Session(env);

  await session.request(app, '/api/session', { headers });
  const created = await session.request(
    app,
    '/api/workspaces',
    { ...jsonInit('POST', { name: 'Refreshable workspace' }), headers },
  );
  assert.equal(created.status, 201);
  const workspace = (await created.json()).workspace;
  const agent = [...agents.values()][0];
  assert.ok(agent);
  agent.credential = null;

  const refresh = await session.request(
    app,
    `/api/workspaces/${workspace.id}/model-credential`,
    { method: 'POST', headers },
  );
  assert.equal(refresh.status, 204);
  assert.equal(refresh.headers.get('cache-control'), 'no-store');
  assert.equal(await refresh.text(), '');
  assert.equal(agent.credential, gatewayToken);

  const repeat = await session.request(
    app,
    `/api/workspaces/${workspace.id}/model-credential`,
    { method: 'POST', headers },
  );
  assert.equal(repeat.status, 204);
  assert.equal(await repeat.text(), '');
  assert.equal(agent.credential, gatewayToken);
});

test('model credential refresh rejects a missing gateway leg before obtaining the DO', async () => {
  const { env, agents } = makeEnv();
  const { token, gatewayToken, jwks } = await makeRouteCredential();
  configureRequiredIdentity(env, jwks);
  const session = new Session(env);

  await session.request(app, '/api/session', {
    headers: keyringHeaders(token, gatewayToken),
  });
  const created = await session.request(
    app,
    '/api/workspaces',
    {
      ...jsonInit('POST', { name: 'Refresh auth boundary' }),
      headers: keyringHeaders(token, gatewayToken),
    },
  );
  assert.equal(created.status, 201);
  const workspace = (await created.json()).workspace;
  const agent = [...agents.values()][0];
  assert.ok(agent);
  const syncCount = agent.syncCount;
  const credential = agent.credential;

  const refresh = await session.request(
    app,
    `/api/workspaces/${workspace.id}/model-credential`,
    { method: 'POST', headers: { [CAIL_IDENTITY_HEADER]: token } },
  );
  assert.equal(refresh.status, 401);
  assert.equal((await readError(refresh)).code, 'authentication_required');
  assert.equal(agent.syncCount, syncCount);
  assert.equal(agent.credential, credential);
});

test('model credential refresh rejects expired and mismatched gateway legs before DO mutation', async () => {
  const { env, agents } = makeEnv();
  const issuer = await createTestIdentityIssuer({ kid: 'refresh-route-adverse-key' });
  const { TEST_SUBJECTS } = await import('@cuny-ai-lab/cail-identity/testing');
  const token = await issuer.mintIdentityJwt({
    audience: CAIL_IDENTITY_AUDIENCE,
    subject: TEST_SUBJECTS.alice,
    entitlements: ['tools', 'agent-studio'],
  });
  const validGateway = await issuer.mintIdentityJwt({
    audience: 'cail:gateway',
    subject: TEST_SUBJECTS.alice,
  });
  const expiredGateway = await issuer.mintIdentityJwt({
    audience: 'cail:gateway',
    subject: TEST_SUBJECTS.alice,
    now: Math.floor(Date.now() / 1000) - 4000,
    expiresInSeconds: 3600,
  });
  const mismatchedGateway = await issuer.mintIdentityJwt({
    audience: 'cail:gateway',
    subject: TEST_SUBJECTS.bob,
  });
  configureRequiredIdentity(env, issuer.jwksJson);
  const session = new Session(env);
  const validHeaders = keyringHeaders(token, validGateway);

  await session.request(app, '/api/session', { headers: validHeaders });
  const created = await session.request(
    app,
    '/api/workspaces',
    { ...jsonInit('POST', { name: 'Refresh adverse boundary' }), headers: validHeaders },
  );
  assert.equal(created.status, 201);
  const workspace = (await created.json()).workspace;
  const agent = [...agents.values()][0];
  assert.ok(agent);
  const syncCount = agent.syncCount;
  const credential = agent.credential;

  for (const gatewayToken of [expiredGateway, mismatchedGateway]) {
    const refresh = await session.request(
      app,
      `/api/workspaces/${workspace.id}/model-credential`,
      { method: 'POST', headers: keyringHeaders(token, gatewayToken) },
    );
    assert.equal(refresh.status, 401);
    assert.equal((await readError(refresh)).code, 'authentication_required');
    assert.equal(agent.syncCount, syncCount);
    assert.equal(agent.credential, credential);
  }
});

test('a keyring gateway leg for a different person fails the request closed', async () => {
  const { env } = makeEnv();
  const issuer = await createTestIdentityIssuer({ kid: 'route-key' });
  const { TEST_SUBJECTS } = await import('@cuny-ai-lab/cail-identity/testing');
  const token = await issuer.mintIdentityJwt({
    audience: CAIL_IDENTITY_AUDIENCE,
    subject: TEST_SUBJECTS.alice,
    entitlements: ['tools', 'agent-studio'],
  });
  const bobGateway = await issuer.mintIdentityJwt({
    audience: 'cail:gateway',
    subject: TEST_SUBJECTS.bob,
  });
  configureRequiredIdentity(env, issuer.jwksJson);
  const session = new Session(env);
  const res = await session.request(app, '/api/session', {
    headers: keyringHeaders(token, bobGateway),
  });
  assert.equal(res.status, 401);
});

test('required identity rejects an invalid canonical credential', async () => {
  const { env } = makeEnv();
  // Loadable key set: since cail-identity 5.0.0 an empty JWKS is a config
  // failure (503), so a 401-for-bad-token test needs a config that loads.
  const { createTestIdentityIssuer } = await import('@cuny-ai-lab/cail-identity/testing');
  const loadableIssuer = await createTestIdentityIssuer({ kid: 'routes-test-key' });
  configureRequiredIdentity(
    env,
    loadableIssuer.jwksJson ?? JSON.stringify(loadableIssuer.jwks),
  );
  const session = new Session(env);
  const res = await session.request(app, '/api/session', {
    headers: { [CAIL_IDENTITY_HEADER]: 'invalid-token' },
  });
  assert.equal(res.status, 401);
  assert.equal((await readError(res)).code, 'authentication_required');
});

// ---------------------------------------------------------------------------
// Workspace lifecycle
// ---------------------------------------------------------------------------

test('workspace lifecycle: create -> list -> get -> patch -> delete', async () => {
  const { env, r2 } = makeEnv();
  const { session, sessionId } = await openSession(app, env);

  // create
  const created = await createWorkspace(session, 'First');
  assert.match(created.id, /\S/);
  assert.equal(created.name, 'First');
  // record persisted to R2 under the session namespace
  assert.equal(
    r2.keysWithPrefix(`agent-studio/sessions/${sessionId}/workspaces/${created.id}/workspace.json`).length,
    1,
  );

  // list
  const listRes = await session.request(app, '/api/workspaces');
  assert.equal(listRes.status, 200);
  const { workspaces } = await listRes.json();
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].id, created.id);

  // get (full snapshot bundle)
  const getRes = await session.request(app, `/api/workspaces/${created.id}`);
  assert.equal(getRes.status, 200);
  const detail = await getRes.json();
  assert.deepEqual(
    Object.keys(detail).sort(),
    ['agent', 'downloads', 'files', 'messages', 'state', 'workspace'],
  );
  assert.equal(detail.workspace.id, created.id);
  assert.equal(detail.agent.name, `${sessionId}-${created.id}`);

  // patch title + description
  const patchRes = await session.request(
    app,
    `/api/workspaces/${created.id}`,
    jsonInit('PATCH', { name: 'Renamed', description: 'new desc' }),
  );
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()).workspace;
  assert.equal(patched.name, 'Renamed');
  assert.equal(patched.description, 'new desc');
  assert.notEqual(patched.updatedAt, created.updatedAt);

  // delete
  const delRes = await session.request(app, `/api/workspaces/${created.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { success: true });

  // gone
  const goneRes = await session.request(app, `/api/workspaces/${created.id}`);
  assert.equal(goneRes.status, 404);
  const emptyList = await (await session.request(app, '/api/workspaces')).json();
  assert.equal(emptyList.workspaces.length, 0);
});

test('DELETE workspace succeeds even if workspace sync would fail', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Broken Hydration');
  const agent = agents.get(`${sessionId}-${workspace.id}`);
  const syncCountBeforeDelete = agent.syncCount;
  agent.syncWorkspace = async () => {
    throw new Error('simulated hydration failure');
  };

  const delRes = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { success: true });
  assert.equal(agent.syncCount, syncCountBeforeDelete);
  assert.equal(agent.destroyed, true);
  assert.equal(agent.credential, null);
  assert.deepEqual(agent.messages, []);

  const list = await (await session.request(app, '/api/workspaces')).json();
  assert.deepEqual(list.workspaces, []);
});

test('upload rollback restores overwritten files and removes newly created files', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Rollback');
  const agent = agents.get(`${sessionId}-${workspace.id}`);
  await agent.writeWorkspaceFileContent('existing.txt', 'original', 'text/plain');
  agent.uploadWriteFailure = (_entry, index) => index === 1;

  const form = new FormData();
  form.append('files', new File(['replacement'], 'existing.txt', { type: 'text/plain' }));
  form.append('files', new File(['new'], 'new.txt', { type: 'text/plain' }));
  const response = await session.request(app, `/api/workspaces/${workspace.id}/upload`, {
    method: 'POST',
    body: form,
  });

  assert.equal(response.status, 500);
  assert.equal(new TextDecoder().decode((await agent.readWorkspaceFileContent('existing.txt')).data), 'original');
  assert.equal(await agent.readWorkspaceFileContent('new.txt'), null);
});

test('DELETE workspace removes its separate runtime R2 prefix', async () => {
  const { env, r2 } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Runtime Cleanup');
  const runtimeKey = `agent-studio/runtime/${sessionId}-${workspace.id}/foo.txt`;
  await r2.put(runtimeKey, 'orphan candidate');
  assert.ok(await r2.get(runtimeKey));

  const res = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });

  assert.equal(res.status, 200);
  assert.equal(await r2.get(runtimeKey), null);
});

test('DELETE workspace keeps its metadata until runtime cleanup succeeds', async () => {
  const { env, r2 } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Retryable Cleanup');
  const metadataKey = `agent-studio/sessions/${sessionId}/workspaces/${workspace.id}/workspace.json`;
  const runtimePrefix = `agent-studio/runtime/${sessionId}-${workspace.id}/`;
  const runtimeKey = `${runtimePrefix}orphan.txt`;
  await r2.put(runtimeKey, 'orphan candidate');

  const realDelete = r2.delete.bind(r2);
  let failRuntimeDelete = true;
  r2.delete = async (keys) => {
    const requestedKeys = Array.isArray(keys) ? keys : [keys];
    if (failRuntimeDelete && requestedKeys.some((key) => key.startsWith(runtimePrefix))) {
      throw new Error('injected runtime cleanup failure');
    }
    return realDelete(keys);
  };

  const firstAttempt = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  assert.equal(firstAttempt.status, 500);
  assert.ok(await r2.get(metadataKey));
  assert.ok(await r2.get(runtimeKey));

  failRuntimeDelete = false;
  const retry = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  assert.equal(retry.status, 200);
  assert.equal(await r2.get(metadataKey), null);
  assert.equal(await r2.get(runtimeKey), null);
});

test('DELETE workspace releases its freeze when marking fails before the metadata write', async () => {
  const { env, r2, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Retry marker write');
  const metadataKey = `agent-studio/sessions/${sessionId}/workspaces/${workspace.id}/workspace.json`;
  const agent = agents.get(`${sessionId}-${workspace.id}`);

  const realPut = r2.put.bind(r2);
  let failMarkerWrite = true;
  r2.put = async (key, value, options = {}) => {
    if (failMarkerWrite && key === metadataKey && options.onlyIf?.etagMatches) {
      failMarkerWrite = false;
      throw new Error('injected marker write failure before commit');
    }
    return realPut(key, value, options);
  };

  const firstAttempt = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  assert.equal(firstAttempt.status, 500);
  assert.ok(await r2.get(metadataKey));
  assert.equal(agent.frozen, false, 'a failed marker write must release the freeze');

  const retry = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  assert.equal(retry.status, 200);
  assert.equal(await r2.get(metadataKey), null);
});

test('DELETE workspace keeps its freeze when the marker write outcome is ambiguous', async () => {
  const { env, r2, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Ambiguous marker write');
  const metadataKey = `agent-studio/sessions/${sessionId}/workspaces/${workspace.id}/workspace.json`;
  const agent = agents.get(`${sessionId}-${workspace.id}`);

  const realPut = r2.put.bind(r2);
  let throwAfterMarkerCommit = true;
  r2.put = async (key, value, options = {}) => {
    if (throwAfterMarkerCommit && key === metadataKey && options.onlyIf?.etagMatches) {
      await realPut(key, value, options);
      throwAfterMarkerCommit = false;
      throw new Error('injected marker write failure after commit');
    }
    return realPut(key, value, options);
  };

  const firstAttempt = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  assert.equal(firstAttempt.status, 500);
  const marked = await r2.get(metadataKey);
  assert.ok(marked);
  assert.equal((await marked.json()).deleting, true);
  assert.equal(agent.frozen, true, 'an ambiguous marker write must remain fenced');

  const retry = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  assert.equal(retry.status, 200);
  assert.equal(await r2.get(metadataKey), null);
});

test('DELETE workspace removes its shared gallery item', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Published cleanup');
  const published = await (
    await session.request(
      app,
      `/api/workspaces/${workspace.id}/publish`,
      jsonInit('POST', { title: 'Published cleanup', description: 'Temporary test item' }),
    )
  ).json();

  assert.equal((await session.request(app, `/api/gallery/${published.item.id}`)).status, 200);

  const deleted = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });

  assert.equal(deleted.status, 200);
  assert.equal((await session.request(app, `/api/gallery/${published.item.id}`)).status, 404);
});

test('DELETE workspace retries after an in-flight publish instead of orphaning its gallery copy', async () => {
  const { env, r2 } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Retry concurrent cleanup');

  let releaseManifest;
  const manifestReleased = new Promise((resolve) => { releaseManifest = resolve; });
  let manifestStored;
  const storedManifest = new Promise((resolve) => { manifestStored = resolve; });
  const originalPut = r2.put.bind(r2);
  r2.put = async (key, value, options = {}) => {
    const result = await originalPut(key, value, options);
    if (key.startsWith('agent-studio/gallery/items/') && key.endsWith('/manifest.json')) {
      manifestStored();
      await manifestReleased;
    }
    return result;
  };
  const originalDelete = r2.delete.bind(r2);
  let failGalleryDelete = true;
  r2.delete = async (keys) => {
    const requestedKeys = Array.isArray(keys) ? keys : [keys];
    if (failGalleryDelete && requestedKeys.some((key) => key.startsWith('agent-studio/gallery/items/'))) {
      throw new Error('injected gallery cleanup failure');
    }
    return originalDelete(keys);
  };

  const publishing = session.request(
    app,
    `/api/workspaces/${workspace.id}/publish`,
    jsonInit('POST', { title: 'Racing publish', description: 'Must survive retry' }),
  );
  await storedManifest;

  // Production freezeForMigration refuses an active storage mutation before
  // the DELETE route marks the metadata. The busy response is a retryable
  // conflict; the route must not lose the only galleryId needed for cleanup.
  const firstDelete = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  assert.equal(firstDelete.status, 409);

  releaseManifest();
  const publishResponse = await publishing;
  assert.equal(publishResponse.status, 201);
  failGalleryDelete = false;

  const retry = await session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  assert.equal(retry.status, 200);
  const published = await publishResponse.json();
  assert.equal((await session.request(app, `/api/gallery/${published.item.id}`)).status, 404);
});

test('DELETE workspace fences an in-flight idempotent publish retry', async () => {
  const { env, r2, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Concurrent publish retry');
  const operationId = '00000000-0000-4000-8000-000000000001';
  const publishBody = {
    title: 'Idempotent publish',
    description: 'Must not outlive deletion',
    operationId,
  };
  const published = await (
    await session.request(
      app,
      `/api/workspaces/${workspace.id}/publish`,
      jsonInit('POST', publishBody),
    )
  ).json();

  let releaseLoadedWorkspace;
  const loadedWorkspaceReleased = new Promise((resolve) => { releaseLoadedWorkspace = resolve; });
  let workspaceLoaded;
  const loadedWorkspace = new Promise((resolve) => { workspaceLoaded = resolve; });
  const workspaceKey = `agent-studio/sessions/${sessionId}/workspaces/${workspace.id}/workspace.json`;
  const originalGet = r2.get.bind(r2);
  let interceptWorkspaceLoad = true;
  r2.get = async (key) => {
    const object = await originalGet(key);
    if (interceptWorkspaceLoad && key === workspaceKey) {
      interceptWorkspaceLoad = false;
      workspaceLoaded();
      await loadedWorkspaceReleased;
    }
    return object;
  };

  const agent = agents.get(`${sessionId}-${workspace.id}`);
  let releaseDestroy;
  const destroyReleased = new Promise((resolve) => { releaseDestroy = resolve; });
  let destroyStarted;
  const startedDestroy = new Promise((resolve) => { destroyStarted = resolve; });
  const originalDestroy = agent.destroyWorkspaceState.bind(agent);
  agent.destroyWorkspaceState = async () => {
    destroyStarted();
    await destroyReleased;
    return originalDestroy();
  };

  const retryingPublish = session.request(
    app,
    `/api/workspaces/${workspace.id}/publish`,
    jsonInit('POST', publishBody),
  );
  await loadedWorkspace;
  const deleting = session.request(app, `/api/workspaces/${workspace.id}`, { method: 'DELETE' });
  await startedDestroy;
  releaseLoadedWorkspace();

  assert.equal((await retryingPublish).status, 409);
  releaseDestroy();
  assert.equal((await deleting).status, 200);
  assert.equal((await session.request(app, `/api/gallery/${published.item.id}`)).status, 404);
});

test('GET missing workspace id -> 404', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const res = await session.request(app, '/api/workspaces/deadbeefdeadbeefdeadbeefdeadbeef');
  assert.equal(res.status, 404);
  assert.equal((await readError(res)).code, 'not_found');
});

test('GET malformed workspace id -> 400 (AS-3-6 boundary check)', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  // Too short, wrong charset, and a traversal-ish string are all off-shape.
  for (const bad of ['nope', '../secret', 'DEADBEEFDEADBEEFDEADBEEFDEADBEEF', 'deadbeef']) {
    const res = await session.request(app, `/api/workspaces/${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400, `expected 400 for id "${bad}"`);
    assert.equal((await readError(res)).code, 'invalid_workspace_id');
  }
});

test('non-POST /api/workspaces/import is treated as a missing workspace', async () => {
  const { env, r2 } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Existing');

  const getRes = await session.request(app, '/api/workspaces/import');
  assert.equal(getRes.status, 404);
  assert.equal((await readError(getRes)).code, 'not_found');

  const patchRes = await session.request(
    app,
    '/api/workspaces/import',
    jsonInit('PATCH', { name: 'x' }),
  );
  assert.equal(patchRes.status, 404);
  assert.equal((await readError(patchRes)).code, 'not_found');

  const deleteRes = await session.request(app, '/api/workspaces/import', { method: 'DELETE' });
  assert.equal(deleteRes.status, 404);
  assert.equal((await readError(deleteRes)).code, 'not_found');

  const list = await (await session.request(app, '/api/workspaces')).json();
  assert.deepEqual(list.workspaces.map((entry) => entry.id), [workspace.id]);
  assert.deepEqual(
    r2.keysWithPrefix(`agent-studio/sessions/${sessionId}/workspaces/`)
      .filter((key) => key.includes('/undefined/') || key.includes('/import/')),
    [],
  );
});

test('cross-session isolation: session B cannot see session A workspace', async () => {
  const { env } = makeEnv();
  const a = new Session(env);
  const b = new Session(env);
  await a.request(app, '/api/session');
  await b.request(app, '/api/session');

  const workspace = await createWorkspace(a, 'A-only');

  const crossGet = await b.request(app, `/api/workspaces/${workspace.id}`);
  assert.equal(crossGet.status, 404, "B must not read A's workspace");

  const bList = await (await b.request(app, '/api/workspaces')).json();
  assert.equal(bList.workspaces.length, 0);

  // A still sees it.
  const aList = await (await a.request(app, '/api/workspaces')).json();
  assert.equal(aList.workspaces.length, 1);
});

test('create with invalid body returns 400 (ZodError mapped by onError)', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  // name must be a non-empty trimmed string; empty string fails min(1).
  const res = await session.request(app, '/api/workspaces', jsonInit('POST', { name: '' }));
  assert.equal(res.status, 400);
});

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

test('files: PUT -> GET (content-type) -> list -> DELETE', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  // write
  const putRes = await session.request(app, `/api/workspaces/${workspace.id}/files/notes.md`, {
    method: 'PUT',
    headers: { 'content-type': 'text/markdown; charset=utf-8' },
    body: '# Hello',
  });
  assert.equal(putRes.status, 200);
  assert.equal((await putRes.json()).filePath, 'notes.md');

  // list
  const listRes = await session.request(app, `/api/workspaces/${workspace.id}/files`);
  assert.equal(listRes.status, 200);
  const { files } = await listRes.json();
  assert.deepEqual(files.map((f) => f.path), ['notes.md']);

  // fetch content with content-type preserved
  const getRes = await session.request(app, `/api/workspaces/${workspace.id}/files/notes.md`);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(await getRes.text(), '# Hello');

  // delete
  const delRes = await session.request(app, `/api/workspaces/${workspace.id}/files/notes.md`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);

  const goneRes = await session.request(app, `/api/workspaces/${workspace.id}/files/notes.md`);
  assert.equal(goneRes.status, 404);
});

test('files: invalid list directory returns 400 before backend access and backend failures remain 500', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session);
  const agent = agents.get(`${sessionId}-${workspace.id}`);
  const syncCountBeforeList = agent.syncCount;
  agent.getWorkspaceFiles = async () => {
    throw new Error('injected file listing failure');
  };

  const invalid = await session.request(app, `/api/workspaces/${workspace.id}/files?dir=..`);
  assert.equal(invalid.status, 400);
  assert.equal((await readError(invalid)).code, 'invalid_request');
  assert.equal(agent.syncCount, syncCountBeforeList, 'invalid directory must be rejected before DO access');

  const backendFailure = await session.request(app, `/api/workspaces/${workspace.id}/files`);
  assert.equal(backendFailure.status, 500);
  assert.equal((await readError(backendFailure)).code, 'internal_error');
});

test('files: PUT uses the heavy limiter and rejects before writing', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session);
  const agent = agents.get(`${sessionId}-${workspace.id}`);
  const keys = [];
  env.HEAVY_RATE_LIMIT = {
    limit: async ({ key }) => {
      keys.push(key);
      return { success: false };
    },
  };

  const response = await session.request(app, `/api/workspaces/${workspace.id}/files/blocked.txt`, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: 'must not be written',
  });
  assert.equal(response.status, 429);
  const error = await readError(response);
  assert.equal(error.code, 'rate_limited');
  assert.equal(error.type, 'rate_limit_error');
  assert.deepEqual(keys, [sessionId]);
  assert.equal(agent.files.has('blocked.txt'), false);
});

test('files: raw PUT rejects a declared body over the per-file limit before writing', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);
  const response = await session.request(
    app,
    `/api/workspaces/${workspace.id}/files/oversized.txt`,
    {
      method: 'PUT',
      headers: {
        'content-type': 'text/plain',
        'content-length': String(25 * 1024 * 1024 + 1),
      },
      body: 'small test body',
    },
  );
  assert.equal(response.status, 413);
  assert.equal(
    await session.request(app, `/api/workspaces/${workspace.id}/files/oversized.txt`)
      .then((result) => result.status),
    404,
  );
});

test('files: GET content-type falls back to extension mime when the agent stores octet-stream', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  // Force the runtime into the same shape as a binary write with no known type:
  // an octet-stream entry. The GET route derives the mime from the extension
  // (getMimeType) only when the stored contentType is falsy, so seed it empty
  // directly on the agent double to exercise that fallback branch.
  // The create route already resolved and synced this agent.
  const agent = agents.get(`${sessionId}-${workspace.id}`);
  agent.files.set('data.json', { bytes: new TextEncoder().encode('{"a":1}'), contentType: '' });

  const getRes = await session.request(app, `/api/workspaces/${workspace.id}/files/data.json`);
  assert.equal(getRes.status, 200);
  // Falsy stored type -> getMimeType('.json').
  assert.equal(getRes.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await getRes.text(), '{"a":1}');
});

test('files on a missing workspace -> 404', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const res = await session.request(app, '/api/workspaces/deadbeefdeadbeefdeadbeefdeadbeef/files');
  assert.equal(res.status, 404);
});

// ---------------------------------------------------------------------------
// Upload route
// ---------------------------------------------------------------------------

test('upload: happy path stores an allowed file', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  const form = new FormData();
  form.append('files', new File(['col1,col2\n1,2'], 'table.csv', { type: 'text/csv' }));
  const res = await session.request(app, `/api/workspaces/${workspace.id}/upload`, {
    method: 'POST',
    body: form,
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.deepEqual(body.files.map((f) => f.path), ['table.csv']);

  const agent = agents.get(`${sessionId}-${workspace.id}`);
  assert.ok(agent.files.has('table.csv'));
});

test('upload: disallowed extension (.exe) is rejected with 400', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  const form = new FormData();
  form.append('files', new File(['MZ'], 'evil.exe', { type: 'application/octet-stream' }));
  const res = await session.request(app, `/api/workspaces/${workspace.id}/upload`, {
    method: 'POST',
    body: form,
  });
  assert.equal(res.status, 400);
  assert.match((await readError(res)).message, /'\.exe' files can't be uploaded/);
  assert.equal(agents.get(`${sessionId}-${workspace.id}`).files.size, 0);
});

test('upload: one disallowed file prevents every file in the batch from being written', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  const form = new FormData();
  form.append('files', new File(['safe'], 'notes.txt', { type: 'text/plain' }));
  form.append('files', new File(['MZ'], 'payload.exe', { type: 'application/octet-stream' }));
  const res = await session.request(app, `/api/workspaces/${workspace.id}/upload`, {
    method: 'POST',
    body: form,
  });

  assert.equal(res.status, 400);
  assert.equal(agents.get(`${sessionId}-${workspace.id}`).files.size, 0);
  const listed = await session.request(app, `/api/workspaces/${workspace.id}/files`);
  assert.deepEqual((await listed.json()).files, []);
});

test('upload: a file over the 25 MB limit is rejected with 400', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  // 25 MB + a few bytes. Allocating this is cheap (~tens of ms) and is the
  // only faithful way to exercise the size gate through a real FormData/Request
  // boundary — a File.size getter override does not survive request serialization.
  const oversized = new Uint8Array(25 * 1024 * 1024 + 16);
  const form = new FormData();
  form.append('files', new File([oversized], 'big.txt', { type: 'text/plain' }));
  const res = await session.request(app, `/api/workspaces/${workspace.id}/upload`, {
    method: 'POST',
    body: form,
  });
  assert.equal(res.status, 400);
  assert.match((await readError(res)).message, /25 MB/);
});

test('upload: more than 50 files is rejected with 400', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  const form = new FormData();
  for (let i = 0; i < 51; i += 1) {
    form.append('files', new File(['x'], `file${i}.txt`, { type: 'text/plain' }));
  }
  const res = await session.request(app, `/api/workspaces/${workspace.id}/upload`, {
    method: 'POST',
    body: form,
  });
  assert.equal(res.status, 400);
  assert.match((await readError(res)).message, /50 files/);
});

test('upload: no files provided -> 400', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  const res = await session.request(app, `/api/workspaces/${workspace.id}/upload`, {
    method: 'POST',
    body: new FormData(),
  });
  assert.equal(res.status, 400);
  assert.match((await readError(res)).message, /No files/);
});

test('upload: a path-traversal filename is rejected (sanitizeRelativePath throws) with 400', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  const form = new FormData();
  form.append('files', new File(['x'], '../escape.txt', { type: 'text/plain' }));
  const res = await session.request(app, `/api/workspaces/${workspace.id}/upload`, {
    method: 'POST',
    body: form,
  });
  assert.equal(res.status, 400);
  assert.match((await readError(res)).message, /Invalid file path/);
  // Nothing escaped into the agent's file map.
  assert.equal(agents.get(`${sessionId}-${workspace.id}`).files.size, 0);
});

test('files GET: a literal ../ traversal in the URL never resolves to a stored file', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session);
  // Seed a file a naive traversal might try to reach.
  await session.request(app, `/api/workspaces/${workspace.id}/files/secret.txt`, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: 'top secret',
  });

  // URL normalization collapses the ../ segments before routing, so this does
  // not map onto the files/* route at all — it must not leak the file.
  const res = await session.request(
    app,
    `/api/workspaces/${workspace.id}/files/../../../secret.txt`,
  );
  assert.notEqual(res.status, 200);
  // The stored file is exactly one, under its sanitized name.
  assert.deepEqual([...agents.get(`${sessionId}-${workspace.id}`).files.keys()], ['secret.txt']);
});

// ---------------------------------------------------------------------------
// Panels / layout
// ---------------------------------------------------------------------------

test('panels: add a panel, then patch layout', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  const addRes = await session.request(
    app,
    `/api/workspaces/${workspace.id}/panels`,
    jsonInit('POST', { panel: { id: 'p1', type: 'markdown', content: 'hello' } }),
  );
  assert.equal(addRes.status, 200);
  const addState = (await addRes.json()).state;
  assert.equal(addState.panels.length, 1);
  assert.equal(addState.panels[0].id, 'p1');

  const layoutRes = await session.request(
    app,
    `/api/workspaces/${workspace.id}/layout`,
    jsonInit('PATCH', { panels: { p1: { x: 40, y: 60, width: 300 } } }),
  );
  assert.equal(layoutRes.status, 200);
  const layoutState = (await layoutRes.json()).state;
  assert.deepEqual(layoutState.panels[0].layout, { x: 40, y: 60, width: 300 });
});

test('panels: updating one detail relation field preserves the other edge', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  for (const id of ['table', 'cards', 'source-c']) {
    const response = await session.request(
      app,
      `/api/workspaces/${workspace.id}/panels`,
      jsonInit('POST', { panel: { id, type: 'markdown', title: id, content: id } }),
    );
    assert.equal(response.status, 200);
  }

  const initial = await session.request(
    app,
    `/api/workspaces/${workspace.id}/panels`,
    jsonInit('POST', {
      panel: {
        id: 'detail',
        type: 'detail',
        title: 'Detail',
        sourcePanelId: 'table',
        linkedTo: 'cards',
      },
    }),
  );
  assert.equal(initial.status, 200);

  const updated = await session.request(
    app,
    `/api/workspaces/${workspace.id}/panels`,
    jsonInit('POST', {
      panel: {
        id: 'detail',
        type: 'detail',
        title: 'Detail updated',
        linkedTo: 'source-c',
      },
    }),
  );
  assert.equal(updated.status, 200);
  const state = (await updated.json()).state;
  const detail = state.panels.find((panel) => panel.id === 'detail');
  assert.equal(detail.sourcePanelId, 'table');
  assert.equal(detail.linkedTo, 'source-c');
  assert.deepEqual(
    state.connections.map(({ sourceId, targetId }) => [sourceId, targetId]),
    [['detail', 'table'], ['detail', 'source-c']],
  );

  const reloaded = await session.request(app, `/api/workspaces/${workspace.id}`);
  assert.equal(reloaded.status, 200);
  const reloadedState = (await reloaded.json()).state;
  assert.deepEqual(reloadedState.panels.find((panel) => panel.id === 'detail'), detail);
  assert.deepEqual(reloadedState.connections, state.connections);
});

test('relations: PATCH and import drop self-associations while retaining valid edges', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);
  const panels = [
    { id: 'source', type: 'markdown', title: 'Source', content: 'source' },
    { id: 'target', type: 'markdown', title: 'Target', content: 'target' },
  ];
  for (const panel of panels) {
    const response = await session.request(
      app,
      `/api/workspaces/${workspace.id}/panels`,
      jsonInit('POST', { panel }),
    );
    assert.equal(response.status, 200);
  }

  const selfConnection = { id: 'self-edge', sourceId: 'source', targetId: 'source' };
  const validConnection = { id: 'valid-edge', sourceId: 'source', targetId: 'target' };
  const patchResponse = await session.request(
    app,
    `/api/workspaces/${workspace.id}/layout`,
    jsonInit('PATCH', { connections: [selfConnection, validConnection] }),
  );
  assert.equal(patchResponse.status, 200);
  assert.deepEqual((await patchResponse.json()).state.connections, [validConnection]);

  const reloaded = await session.request(app, `/api/workspaces/${workspace.id}`);
  assert.equal(reloaded.status, 200);
  assert.deepEqual((await reloaded.json()).state.connections, [validConnection]);

  const importedBundle = makeImportBundle({
    workspace: {
      id: 'ignored',
      name: 'Relations import',
      description: '',
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    },
    state: {
      sessionId: null,
      workspace: null,
      panels,
      viewport: { x: 0, y: 0, zoom: 1 },
      groups: [],
      connections: [selfConnection, validConnection],
    },
  });
  const form = new FormData();
  form.append('bundle', new File([JSON.stringify(importedBundle)], 'relations.json', {
    type: 'application/json',
  }));
  const importResponse = await session.request(app, '/api/workspaces/import', {
    method: 'POST',
    body: form,
  });
  assert.equal(importResponse.status, 201);
  const imported = await importResponse.json();

  const importedReload = await session.request(app, `/api/workspaces/${imported.workspaceId}`);
  assert.equal(importedReload.status, 200);
  assert.deepEqual((await importedReload.json()).state.connections, [validConnection]);

  const exported = await session.request(app, `/api/workspaces/${imported.workspaceId}/export`);
  assert.equal(exported.status, 200);
  assert.deepEqual((await exported.json()).state.connections, [validConnection]);
});

test('relations: deployed-v1 import, reload, export, and disconnect preserve one source of truth', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const form = new FormData();
  form.append('bundle', new File([JSON.stringify(deployedV1Fixture)], 'deployed-v1.json', {
    type: 'application/json',
  }));

  const importResponse = await session.request(app, '/api/workspaces/import', {
    method: 'POST',
    body: form,
  });
  assert.equal(importResponse.status, 201);
  const { workspaceId } = await importResponse.json();
  const expectedConnection = {
    id: 'connection-source-detail-source-table',
    sourceId: 'source-detail',
    targetId: 'source-table',
  };

  const readState = async () => {
    const response = await session.request(app, `/api/workspaces/${workspaceId}`);
    assert.equal(response.status, 200);
    return (await response.json()).state;
  };

  const importedState = await readState();
  const importedDetail = importedState.panels.find((panel) => panel.id === 'source-detail');
  assert.equal(importedDetail.sourcePanelId, 'source-table');
  assert.equal(importedDetail.linkedTo, 'source-table');
  assert.deepEqual(importedState.connections, [expectedConnection]);

  const exportedResponse = await session.request(app, `/api/workspaces/${workspaceId}/export`);
  assert.equal(exportedResponse.status, 200);
  const exportedState = (await exportedResponse.json()).state;
  const exportedDetail = exportedState.panels.find((panel) => panel.id === 'source-detail');
  assert.equal(exportedDetail.sourcePanelId, 'source-table');
  assert.equal(exportedDetail.linkedTo, 'source-table');
  assert.deepEqual(exportedState.connections, [expectedConnection]);

  const disconnectResponse = await session.request(
    app,
    `/api/workspaces/${workspaceId}/layout`,
    jsonInit('PATCH', { removeConnections: [expectedConnection.id] }),
  );
  assert.equal(disconnectResponse.status, 200);
  const disconnectedState = (await disconnectResponse.json()).state;
  const disconnectedDetail = disconnectedState.panels.find((panel) => panel.id === 'source-detail');
  assert.equal(disconnectedDetail.sourcePanelId, undefined);
  assert.equal(disconnectedDetail.linkedTo, undefined);
  assert.deepEqual(disconnectedState.connections, []);

  const reloadedState = await readState();
  const reloadedDetail = reloadedState.panels.find((panel) => panel.id === 'source-detail');
  assert.equal(reloadedDetail.sourcePanelId, undefined);
  assert.equal(reloadedDetail.linkedTo, undefined);
  assert.deepEqual(reloadedState.connections, []);
});

test('panels: invalid panel payload -> 400 (hand-validated route)', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  const res = await session.request(
    app,
    `/api/workspaces/${workspace.id}/panels`,
    jsonInit('POST', { panel: { missing: 'type-and-id' } }),
  );
  assert.equal(res.status, 400);
  assert.equal((await readError(res)).code, 'invalid_request');
});

test('layout: invalid body returns 400 (ZodError mapped by onError)', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  // viewport requires numeric x/y/zoom; a partial viewport fails the schema.
  const res = await session.request(
    app,
    `/api/workspaces/${workspace.id}/layout`,
    jsonInit('PATCH', { viewport: { x: 'nope' } }),
  );
  assert.equal(res.status, 400);
});

test('panels: DELETE a panel', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);
  await session.request(
    app,
    `/api/workspaces/${workspace.id}/panels`,
    jsonInit('POST', { panel: { id: 'p1', type: 'markdown', content: 'x' } }),
  );

  const res = await session.request(app, `/api/workspaces/${workspace.id}/panels/p1`, {
    method: 'DELETE',
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).state.panels.length, 0);
});

// ---------------------------------------------------------------------------
// Gallery / publish / clone / unpublish
// ---------------------------------------------------------------------------

test('gallery: list is empty by default and 404s for unknown items', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);

  const listRes = await session.request(app, '/api/gallery');
  assert.equal(listRes.status, 200);
  assert.deepEqual((await listRes.json()).items, []);

  // A well-formed-but-nonexistent gallery id (8 hex + '-' + 1 hex) 404s.
  const missRes = await session.request(app, '/api/gallery/abcdef12-3');
  assert.equal(missRes.status, 404);

  // A malformed gallery id is rejected at the boundary with 400 (AS-3-6).
  const badRes = await session.request(app, '/api/gallery/nope');
  assert.equal(badRes.status, 400);
});

test('gallery: publish a workspace -> appears in list -> get by id', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Publishable');
  await session.request(
    app,
    `/api/workspaces/${workspace.id}`,
    jsonInit('PATCH', { description: 'PRIVATE_SOURCE_DESCRIPTION_SENTINEL' }),
  );

  const pubRes = await session.request(
    app,
    `/api/workspaces/${workspace.id}/publish`,
    jsonInit('POST', { title: 'My Gallery Item', description: 'A description' }),
  );
  assert.equal(pubRes.status, 201);
  const pub = await pubRes.json();
  assert.equal(pub.item.title, 'My Gallery Item');
  assert.equal(pub.workspace.galleryId, pub.item.id);

  const listRes = await session.request(app, '/api/gallery');
  const { items } = await listRes.json();
  assert.equal(items.length, 1);
  assert.equal(items[0].id, pub.item.id);

  const getRes = await session.request(app, `/api/gallery/${pub.item.id}`);
  assert.equal(getRes.status, 200);
  const detail = await getRes.json();
  assert.equal(detail.item.id, pub.item.id);
  assert.equal('prompt' in detail.item, false);
  assert.equal(detail.item.title, 'My Gallery Item');
  assert.equal(detail.item.description, 'A description');
  assert.equal(detail.item.state.sessionId, null);
  assert.deepEqual(detail.item.state.workspace, {
    id: '',
    name: 'My Gallery Item',
    description: 'A description',
    createdAt: detail.item.publishedAt,
    updatedAt: detail.item.publishedAt,
  });
});

test('gallery: publish redacts DO naming fields and keeps ownership via an opaque tag', async () => {
  const { env, r2 } = makeEnv();
  const { session: author, sessionId } = await openSession(app, env);
  const { session: other } = await openSession(app, env);
  const workspace = await createWorkspace(author, 'Identity-safe publish');

  const pubRes = await author.request(
    app,
    `/api/workspaces/${workspace.id}/publish`,
    jsonInit('POST', { title: 'Identity Safe', description: 'No DO name components' }),
  );
  assert.equal(pubRes.status, 201);
  const { item } = await pubRes.json();

  const prefix = `agent-studio/gallery/items/${item.id}/`;
  const manifest = await (await r2.get(`${prefix}manifest.json`)).json();
  const owner = await (await r2.get(`${prefix}owner.json`)).json();
  const publishedState = await (await r2.get(`${prefix}state.json`)).json();
  assert.equal(manifest.authorId, undefined);
  assert.equal(manifest.prompt, undefined);
  assert.equal(owner.tag, await galleryOwnerTag(sessionId, env.SESSION_SECRET));
  assert.equal(publishedState.sessionId, null);
  assert.deepEqual(publishedState.workspace, {
    id: '',
    name: 'Identity Safe',
    description: 'No DO name components',
    createdAt: manifest.publishedAt,
    updatedAt: manifest.publishedAt,
  });

  const forbidden = await other.request(app, `/api/workspaces/${workspace.id}/publish`, { method: 'DELETE' });
  assert.equal(forbidden.status, 404);
  assert.equal((await readError(forbidden)).code, 'not_found');

  const removed = await author.request(app, `/api/workspaces/${workspace.id}/publish`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(await r2.get(`${prefix}manifest.json`), null);
});

test('gallery: publish cleans up when a listed file cannot be read', async () => {
  const { env, r2, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Broken Publish');

  await session.request(app, `/api/workspaces/${workspace.id}/files/missing.md`, {
    method: 'PUT',
    headers: { 'content-type': 'text/markdown' },
    body: 'listed but unreadable',
  });
  await session.request(app, `/api/workspaces/${workspace.id}/files/keep.md`, {
    method: 'PUT',
    headers: { 'content-type': 'text/markdown' },
    body: 'must not orphan',
  });
  const agent = agents.get(`${sessionId}-${workspace.id}`);
  const originalRead = agent.readWorkspaceFileContent.bind(agent);
  agent.readWorkspaceFileContent = async (filePath) => (
    filePath === 'missing.md'
      ? null
      : originalRead(filePath)
  );

  const pubRes = await session.request(
    app,
    `/api/workspaces/${workspace.id}/publish`,
    jsonInit('POST', { title: 'Should Fail', description: 'missing file' }),
  );
  assert.equal(pubRes.status, 500);
  assert.deepEqual(r2.keysWithPrefix('agent-studio/gallery/items/'), []);

  const listRes = await session.request(app, '/api/gallery');
  assert.deepEqual((await listRes.json()).items, []);
});

test('gallery: failed workspace CAS compensates the idempotent publication', async () => {
  const { env, r2 } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'CAS rollback');
  const realPut = r2.put.bind(r2);
  r2.put = async (key, value, options = {}) => {
    if (
      key === `agent-studio/sessions/${sessionId}/workspaces/${workspace.id}/workspace.json`
      && options.onlyIf?.etagMatches
    ) return null;
    return realPut(key, value, options);
  };

  const response = await session.request(app, `/api/workspaces/${workspace.id}/publish`,
    jsonInit('POST', {
      title: 'Will roll back',
      description: 'No orphan',
      operationId: crypto.randomUUID(),
    }));
  assert.equal(response.status, 409);
  assert.deepEqual(
    r2.keysWithPrefix('agent-studio/gallery/items/').filter((key) => key.endsWith('manifest.json')),
    [],
  );
});

test('gallery: concurrent distinct publish intents leave exactly one live item', async () => {
  const { env, r2 } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Concurrent publish');
  const publish = (operationId) => session.request(app, `/api/workspaces/${workspace.id}/publish`,
    jsonInit('POST', { title: 'Concurrent', description: 'One winner', operationId }));

  const responses = await Promise.all([publish(crypto.randomUUID()), publish(crypto.randomUUID())]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  const manifests = r2.keysWithPrefix('agent-studio/gallery/items/')
    .filter((key) => key.endsWith('manifest.json'));
  assert.equal(manifests.length, 1);
});

test('gallery: clone (POST /api/gallery/:id) creates a workspace from a published item', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const source = await createWorkspace(session, 'Source');
  // Give the source a file so clone copies it.
  await session.request(app, `/api/workspaces/${source.id}/files/readme.md`, {
    method: 'PUT',
    headers: { 'content-type': 'text/markdown' },
    body: 'clone me',
  });

  const pub = await (
    await session.request(
      app,
      `/api/workspaces/${source.id}/publish`,
      jsonInit('POST', { title: 'Cloneable', description: 'source desc' }),
    )
  ).json();

  const cloneRes = await session.request(app, `/api/gallery/${pub.item.id}`, { method: 'POST' });
  assert.equal(cloneRes.status, 201);
  const clone = await cloneRes.json();
  assert.match(clone.workspaceId, /\S/);
  assert.notEqual(clone.workspaceId, source.id);
  assert.equal(clone.workspace.name, 'Cloneable');

  const clonedFile = await session.request(
    app,
    `/api/workspaces/${clone.workspaceId}/files/readme.md`,
  );
  assert.equal(clonedFile.status, 200);
  assert.equal(await clonedFile.text(), 'clone me');

  // The clone shows up in the caller's workspace list.
  const list = await (await session.request(app, '/api/workspaces')).json();
  const ids = list.workspaces.map((w) => w.id);
  assert.ok(ids.includes(clone.workspaceId));
});

test('gallery: clone missing item returns 404', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);

  const res = await session.request(app, '/api/gallery/abcdef12-3', { method: 'POST' });
  assert.equal(res.status, 404);
  assert.equal((await readError(res)).code, 'not_found');
});

test('gallery: clone succeeds when a panel references a file that was never published', async () => {
  const { env, r2 } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const galleryId = 'abcdef12-3';
  seedGalleryItem(
    r2,
    galleryId,
    await galleryOwnerTag(sessionId, env.SESSION_SECRET),
    { title: 'Broken Clone' },
  );
  await r2.put(
    `agent-studio/gallery/items/${galleryId}/state.json`,
    JSON.stringify({
      sessionId: null,
      workspace: null,
      panels: [{ id: 'p-file', type: 'markdown', filePath: 'missing.md' }],
      viewport: { x: 0, y: 0, zoom: 1 },
      groups: [],
      connections: [],
    }),
  );

  const cloneRes = await session.request(app, `/api/gallery/${galleryId}`, { method: 'POST' });
  assert.equal(cloneRes.status, 201);
  const clone = await cloneRes.json();

  const list = await (await session.request(app, '/api/workspaces')).json();
  assert.deepEqual(list.workspaces.map((workspace) => workspace.id), [clone.workspaceId]);

  const detail = await (await session.request(app, `/api/workspaces/${clone.workspaceId}`)).json();
  assert.deepEqual(detail.state.panels, [{ id: 'p-file', type: 'markdown', filePath: 'missing.md' }]);
  const files = await (await session.request(app, `/api/workspaces/${clone.workspaceId}/files`)).json();
  assert.deepEqual(files.files, []);
});

test('gallery: clone fails loud and removes the workspace when a listed gallery file is unreadable', async () => {
  const { env, r2 } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const galleryId = 'abcdef12-3';
  const missingKey = `agent-studio/gallery/items/${galleryId}/files/missing.md`;
  seedGalleryItem(
    r2,
    galleryId,
    await galleryOwnerTag(sessionId, env.SESSION_SECRET),
    { title: 'Broken Clone' },
  );
  await r2.put(missingKey, 'gone');
  const originalGet = r2.get.bind(r2);
  r2.get = async (key) => (key === missingKey ? null : originalGet(key));

  const cloneRes = await session.request(app, `/api/gallery/${galleryId}`, { method: 'POST' });
  assert.equal(cloneRes.status, 500);

  const list = await (await session.request(app, '/api/workspaces')).json();
  assert.deepEqual(list.workspaces, []);
});

test('gallery: workspace unpublish (DELETE /api/workspaces/:id/publish) by the author removes the item', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'ToUnpublish');
  await (
    await session.request(
      app,
      `/api/workspaces/${workspace.id}/publish`,
      jsonInit('POST', { title: 'Temp', description: 'temp desc' }),
    )
  ).json();

  const delRes = await session.request(app, `/api/workspaces/${workspace.id}/publish`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { success: true });

  const listRes = await session.request(app, '/api/gallery');
  assert.deepEqual((await listRes.json()).items, []);

  // The workspace record no longer references the gallery id.
  const detail = await (await session.request(app, `/api/workspaces/${workspace.id}`)).json();
  assert.equal(detail.workspace.galleryId, undefined);

  const retry = await session.request(app, `/api/workspaces/${workspace.id}/publish`, { method: 'DELETE' });
  assert.equal(retry.status, 404);
  assert.equal((await readError(retry)).code, 'not_found');
});

test('gallery: workspace unpublish by a different session returns 404 and keeps the item', async () => {
  const { env } = makeEnv();
  const { session: author } = await openSession(app, env);
  const { session: other } = await openSession(app, env);
  const workspace = await createWorkspace(author, 'Protected Gallery Item');
  const pub = await (
    await author.request(
      app,
      `/api/workspaces/${workspace.id}/publish`,
      jsonInit('POST', { title: 'Protected', description: 'owned by author' }),
    )
  ).json();

  const delRes = await other.request(app, `/api/workspaces/${workspace.id}/publish`, { method: 'DELETE' });
  assert.equal(delRes.status, 404);
  assert.equal((await readError(delRes)).code, 'not_found');

  const getRes = await author.request(app, `/api/gallery/${pub.item.id}`);
  assert.equal(getRes.status, 200);
});

test('gallery: publish with invalid body returns 400 (ZodError mapped by onError)', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);
  const res = await session.request(
    app,
    `/api/workspaces/${workspace.id}/publish`,
    jsonInit('POST', { title: 'only title' }), // missing description
  );
  assert.equal(res.status, 400);
});

test('/api/models has no anonymous fallback catalog', async () => {
  const { env } = makeEnv();
  const session = new Session(env);

  const res = await session.request(app, '/api/models');
  assert.equal(res.status, 502);
  assert.equal((await readError(res)).code, 'authentication_required');
});

test('/api/models uses the verified gateway leg and direct service binding', async () => {
  const { env } = makeEnv();
  const { token, gatewayToken, jwks } = await makeRouteCredential();
  configureRequiredIdentity(env, jwks);
  env.CAIL_MODEL = 'glm-5.2';
  const calls = [];
  env.GATEWAY = {
    async fetch(input, init) {
      calls.push({ input: String(input), init });
      return Response.json({
        object: 'list',
        data: [{
          id: 'glm-5.2',
          object: 'model',
          capabilities: ['text-generation', 'function-calling'],
        }],
      });
    },
  };
  const session = new Session(env);
  const res = await session.request(app, '/api/models', {
    headers: keyringHeaders(token, gatewayToken),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    models: [{
      id: 'glm-5.2',
      tier: 'recommended',
      status: 'active',
      sunset: null,
      capabilities: ['text-generation', 'function-calling'],
      contextLength: null,
      name: null,
      description: null,
    }],
    default: 'glm-5.2',
  });
  assert.equal(calls.length, 1);
  assert.equal(new Headers(calls[0].init.headers).get('authorization'), `Bearer ${gatewayToken}`);
  assert.equal(calls[0].init.redirect, 'manual');
});

test('/api/models uses the configured default only when it is function-calling capable', async () => {
  const { env } = makeEnv();
  const { token, gatewayToken, jwks } = await makeRouteCredential();
  configureRequiredIdentity(env, jwks);
  const calls = [];
  env.GATEWAY = {
    async fetch(input, init) {
      calls.push({ input: String(input), init });
      return Response.json({
        object: 'list',
        data: [
          { id: 'gemma-sea-lion-v4-27b-it', object: 'model' },
          {
            id: DEFAULT_CAIL_MODEL,
            object: 'model',
            capabilities: ['text-generation', 'function-calling'],
            tier: 'advanced',
          },
        ],
      });
    },
  };
  const session = new Session(env);
  const res = await session.request(app, '/api/models', {
    headers: keyringHeaders(token, gatewayToken),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.default, DEFAULT_CAIL_MODEL);
  assert.deepEqual(body.models.map((model) => model.id), [DEFAULT_CAIL_MODEL]);
  assert.equal(calls.length, 1);
});

test('/api/models fails closed when the configured default is absent or lacks function calling', async () => {
  const { env } = makeEnv();
  const { token, gatewayToken, jwks } = await makeRouteCredential();
  configureRequiredIdentity(env, jwks);
  const session = new Session(env);
  for (const data of [
    [{ id: 'model', object: 'model', capabilities: ['text-generation', 'function-calling'] }],
    [{ id: DEFAULT_CAIL_MODEL, object: 'model', capabilities: ['text-generation'] }],
  ]) {
    env.GATEWAY = { fetch: async () => Response.json({ object: 'list', data }) };
    const res = await session.request(app, '/api/models', {
      headers: keyringHeaders(token, gatewayToken),
    });
    assert.equal(res.status, 502);
    assert.equal((await readError(res)).code, 'model_unavailable');
  }
});
test('/api/models surfaces direct catalog auth and quota failures without fallback', async () => {
  const { env } = makeEnv();
  const { token, gatewayToken, jwks } = await makeRouteCredential();
  configureRequiredIdentity(env, jwks);
  const session = new Session(env);
  for (const [status, expectedStatus, code] of [
    [401, 502, 'authentication_required'],
    [429, 429, 'quota_exceeded'],
  ]) {
    env.GATEWAY = { fetch: async () => new Response('failure', { status }) };
    const res = await session.request(app, '/api/models', {
      headers: keyringHeaders(token, gatewayToken),
    });
    assert.equal(res.status, expectedStatus);
    assert.equal((await readError(res)).code, code);
  }
});

// ---------------------------------------------------------------------------
// Export / import
// ---------------------------------------------------------------------------

test('export: returns a v1 bundle with a download disposition', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Exportable');
  await session.request(app, `/api/workspaces/${workspace.id}/files/a.md`, {
    method: 'PUT',
    headers: { 'content-type': 'text/markdown; charset=utf-8' },
    body: '# A',
  });

  const res = await session.request(app, `/api/workspaces/${workspace.id}/export`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') || '', /attachment; filename="Exportable\.agent-studio\.json"/);
  const bundle = await res.json();
  assert.equal(bundle.version, 1);
  assert.equal(bundle.workspace.id, workspace.id);
  assert.deepEqual(bundle.files.map((f) => f.path), ['a.md']);
  assert.equal(bundle.files[0].content, '# A');
});

test('export/import preserves valid BOM and invalid UTF-8 file bytes', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session, 'Byte Roundtrip');
  const originalFiles = new Map([
    ['bom.txt', Uint8Array.from([0xef, 0xbb, 0xbf, 0x48, 0x69])],
    ['invalid.txt', Uint8Array.from([0xff, 0xfe, 0x00, 0x61])],
  ]);

  for (const [filePath, bytes] of originalFiles) {
    const upload = await session.request(app, `/api/workspaces/${workspace.id}/files/${filePath}`, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: bytes,
    });
    assert.equal(upload.status, 200);
  }

  const exported = await (
    await session.request(app, `/api/workspaces/${workspace.id}/export`)
  ).json();
  assert.equal(exported.files.find((file) => file.path === 'bom.txt').encoding, 'utf8');
  assert.equal(exported.files.find((file) => file.path === 'bom.txt').content, '\ufeffHi');
  assert.equal(exported.files.find((file) => file.path === 'invalid.txt').encoding, 'base64');

  const form = new FormData();
  form.append('bundle', new File([JSON.stringify(exported)], 'byte-roundtrip.json', {
    type: 'application/json',
  }));
  const imported = await session.request(app, '/api/workspaces/import', {
    method: 'POST',
    body: form,
  });
  assert.equal(imported.status, 201);
  const importedWorkspace = await imported.json();

  for (const [filePath, expected] of originalFiles) {
    const response = await session.request(
      app,
      `/api/workspaces/${importedWorkspace.workspaceId}/files/${filePath}`,
    );
    assert.equal(response.status, 200);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [...expected]);
  }
});

test('import: a valid bundle creates a workspace and its files (round-trip)', async () => {
  const { env, agents } = makeEnv();
  const { session, sessionId } = await openSession(app, env);

  const bundle = makeImportBundle({
    workspace: {
      id: 'ignored',
      name: 'Roundtrip',
      model: '@cf/deepseek-ai/deepseek-v4-flash-0731',
      description: 'imported desc',
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    },
    files: [
      { path: 'docs/hello.md', contentType: 'text/markdown; charset=utf-8', encoding: 'utf8', content: '# Imported' },
    ],
  });
  const form = new FormData();
  form.append('bundle', new File([JSON.stringify(bundle)], 'b.json', { type: 'application/json' }));

  const res = await session.request(app, '/api/workspaces/import', { method: 'POST', body: form });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.workspace.name, 'Roundtrip');
  assert.equal(body.workspace.model, undefined, 'a saved default from an old export follows the current one');
  assert.match(body.workspaceId, /\S/);

  // File landed in the agent, and the workspace is listable.
  const agent = agents.get(`${sessionId}-${body.workspaceId}`);
  assert.equal(agent.files.get('docs/hello.md').contentType, 'text/markdown; charset=utf-8');
  const list = await (await session.request(app, '/api/workspaces')).json();
  assert.ok(list.workspaces.some((w) => w.id === body.workspaceId));

  // Export of the imported workspace preserves the file content.
  const exported = await (
    await session.request(app, `/api/workspaces/${body.workspaceId}/export`)
  ).json();
  assert.equal(exported.files.find((f) => f.path === 'docs/hello.md').content, '# Imported');
});

test('import: workspace remains undiscoverable until files and state are committed', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const realGet = env.WorkspaceAgent.get.bind(env.WorkspaceAgent);
  let releaseWrite;
  let signalWriteStarted;
  const writeStarted = new Promise((resolve) => {
    signalWriteStarted = resolve;
  });
  const writeGate = new Promise((resolve) => {
    releaseWrite = resolve;
  });
  env.WorkspaceAgent.get = (id) => {
    const agent = realGet(id);
    if (!agent.commitMarkerTestInstalled) {
      agent.commitMarkerTestInstalled = true;
      const realWrite = agent.writeWorkspaceFileContent.bind(agent);
      agent.writeWorkspaceFileContent = async (...args) => {
        signalWriteStarted();
        await writeGate;
        return realWrite(...args);
      };
    }
    return agent;
  };

  const form = new FormData();
  form.append('bundle', new File([JSON.stringify(makeImportBundle({
    workspace: {
      id: 'ignored',
      name: 'Not visible early',
      description: '',
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    },
    files: [
      {
        path: 'pending.md',
        contentType: 'text/markdown',
        encoding: 'utf8',
        content: 'pending',
      },
    ],
  }))], 'pending.json', { type: 'application/json' }));

  const importing = session.request(app, '/api/workspaces/import', {
    method: 'POST',
    body: form,
  });
  await writeStarted;
  const duringImport = await (await session.request(app, '/api/workspaces')).json();
  assert.deepEqual(duringImport.workspaces, []);

  releaseWrite();
  const result = await importing;
  assert.equal(result.status, 201);
  const afterImport = await (await session.request(app, '/api/workspaces')).json();
  assert.equal(afterImport.workspaces.length, 1);
});

test('import rollback removes an ambiguously written record even if its final delete fails', async () => {
  const { env, r2 } = makeEnv();
  const { session } = await openSession(app, env);
  const realPut = r2.put.bind(r2);
  const realDelete = r2.delete.bind(r2);
  let recordKey;
  r2.put = async (key, value, options) => {
    const result = await realPut(key, value, options);
    if (key.endsWith('/workspace.json')) {
      recordKey = key;
      throw new Error('injected post-write failure');
    }
    return result;
  };
  r2.delete = async (keys) => {
    if (keys === recordKey) {
      throw new Error('injected explicit metadata deletion failure');
    }
    return realDelete(keys);
  };
  const form = new FormData();
  form.append('bundle', new File([JSON.stringify(makeImportBundle())], 'rollback.json', { type: 'application/json' }));
  const result = await session.request(app, '/api/workspaces/import', { method: 'POST', body: form });
  assert.equal(result.status, 500);
  assert.equal((await result.json()).error.code, 'internal_error');
  const list = await (await session.request(app, '/api/workspaces')).json();
  assert.deepEqual(list.workspaces, []);
});

test('import: no bundle part -> 400', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const res = await session.request(app, '/api/workspaces/import', {
    method: 'POST',
    body: new FormData(),
  });
  assert.equal(res.status, 400);
  assert.match((await readError(res)).message, /No workspace bundle/);
});

test('import: a malformed bundle -> 400 and no orphan workspace', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);

  const form = new FormData();
  form.append('bundle', new File(['{"not":"a bundle"}'], 'b.json', { type: 'application/json' }));
  const res = await session.request(app, '/api/workspaces/import', { method: 'POST', body: form });
  assert.equal(res.status, 400);

  // No workspace was left behind by the failed import.
  const list = await (await session.request(app, '/api/workspaces')).json();
  assert.equal(list.workspaces.length, 0);
});

test('import: runtime failures use the private canonical error envelope', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const realGet = env.WorkspaceAgent.get.bind(env.WorkspaceAgent);
  env.WorkspaceAgent.get = (id) => {
    const agent = realGet(id);
    agent.writeWorkspaceFileContent = async () => {
      throw new Error('private runtime path detail');
    };
    return agent;
  };
  const form = new FormData();
  form.append('bundle', new File([JSON.stringify(makeImportBundle({
    workspace: {
      id: 'ignored',
      name: 'Failure',
      description: '',
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    },
    files: [{
      path: 'failure.md',
      contentType: 'text/markdown',
      encoding: 'utf8',
      content: 'synthetic',
    }],
  }))], 'failure.json', { type: 'application/json' }));

  const response = await session.request(app, '/api/workspaces/import', {
    method: 'POST',
    body: form,
  });
  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.equal(payload.error.code, 'import_failed');
  assert.equal(JSON.stringify(payload).includes('private runtime path detail'), false);
});

// ---------------------------------------------------------------------------
// Downloads + runtime (secondary routes)
// ---------------------------------------------------------------------------

test('downloads: GET returns queued items and DELETE acknowledges only those ids', async () => {
  const { env } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  await addWorkspaceDownload(env, sessionId, workspace.id, {
    filename: 'first.txt', format: 'txt', data: 'first',
  });
  const getRes = await session.request(app, `/api/workspaces/${workspace.id}/downloads`);
  assert.equal(getRes.status, 200);
  const first = (await getRes.json()).downloads[0];
  assert.equal(first.filename, 'first.txt');
  assert.match(first.id, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);

  await addWorkspaceDownload(env, sessionId, workspace.id, {
    filename: 'second.txt', format: 'txt', data: 'second',
  });

  const delRes = await session.request(app, `/api/workspaces/${workspace.id}/downloads`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: [first.id] }),
  });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { success: true });

  const remaining = await session.request(app, `/api/workspaces/${workspace.id}/downloads`);
  assert.deepEqual((await remaining.json()).downloads.map((download) => download.filename), ['second.txt']);
});

test('downloads: duplicate acknowledgement is harmless', async () => {
  const { env } = makeEnv();
  const { session, sessionId } = await openSession(app, env);
  const workspace = await createWorkspace(session);
  await addWorkspaceDownload(env, sessionId, workspace.id, {
    filename: 'one.txt', format: 'txt', data: 'one',
  });
  const queued = (await (await session.request(app, `/api/workspaces/${workspace.id}/downloads`)).json()).downloads[0];

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await session.request(app, `/api/workspaces/${workspace.id}/downloads`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [queued.id] }),
    });
    assert.equal(response.status, 200);
  }
  assert.deepEqual(
    (await (await session.request(app, `/api/workspaces/${workspace.id}/downloads`)).json()).downloads,
    [],
  );
});

test('downloads: acknowledgement ids cannot cross workspace namespaces', async () => {
  const { env } = makeEnv();
  const ownerA = await openSession(app, env);
  const ownerB = await openSession(app, env);
  const workspaceA = await createWorkspace(ownerA.session, 'Owner A');
  const workspaceB = await createWorkspace(ownerB.session, 'Owner B');
  await addWorkspaceDownload(env, ownerA.sessionId, workspaceA.id, {
    filename: 'owner-a.txt', format: 'txt', data: 'owner-a',
  });
  await addWorkspaceDownload(env, ownerB.sessionId, workspaceB.id, {
    filename: 'owner-b.txt', format: 'txt', data: 'owner-b',
  });
  const ownerAItem = (await (await ownerA.session.request(app, `/api/workspaces/${workspaceA.id}/downloads`)).json()).downloads[0];

  const response = await ownerB.session.request(app, `/api/workspaces/${workspaceB.id}/downloads`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: [ownerAItem.id] }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    (await (await ownerA.session.request(app, `/api/workspaces/${workspaceA.id}/downloads`)).json()).downloads.map((download) => download.filename),
    ['owner-a.txt'],
  );
  assert.deepEqual(
    (await (await ownerB.session.request(app, `/api/workspaces/${workspaceB.id}/downloads`)).json()).downloads.map((download) => download.filename),
    ['owner-b.txt'],
  );
});

test('downloads: DELETE requires explicit scalar ids', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  for (const body of [
    undefined,
    {},
    { ids: ['../escape.json'] },
    { ids: ['nested/id.json'] },
    { ids: [123] },
  ]) {
    const request = {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
    };
    if (body !== undefined) request.body = JSON.stringify(body);
    const response = await session.request(app, `/api/workspaces/${workspace.id}/downloads`, request);
    assert.equal(response.status, 400);
  }
});

test('runtime: execute route responds via the agent', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  const execRes = await session.request(
    app,
    `/api/workspaces/${workspace.id}/runtime/execute`,
    jsonInit('POST', { code: '1 + 1' }),
  );
  assert.equal(execRes.status, 200);
  assert.equal((await execRes.json()).execution.stdout, 'ran:1 + 1');
});

function malformedInit(method) {
  return { method, headers: { 'content-type': 'application/json' }, body: 'not json{{' };
}

test('malformed JSON is rejected consistently without creating a workspace', async () => {
  const { env } = makeEnv();
  const { session } = await openSession(app, env);
  const workspace = await createWorkspace(session);

  const cases = [
    ['/api/workspaces', 'POST'],
    [`/api/workspaces/${workspace.id}`, 'PATCH'],
    [`/api/workspaces/${workspace.id}/layout`, 'PATCH'],
    [`/api/workspaces/${workspace.id}/runtime/execute`, 'POST'],
    [`/api/workspaces/${workspace.id}/publish`, 'POST'],
    [`/api/workspaces/${workspace.id}/panels`, 'POST'],
  ];

  for (const [path, method] of cases) {
    const response = await session.request(app, path, malformedInit(method));
    assert.equal(response.status, 400, `${method} ${path}`);
    assert.equal((await readError(response)).code, 'invalid_request');
  }

  const list = await session.request(app, '/api/workspaces');
  assert.equal((await list.json()).workspaces.length, 1);
});
