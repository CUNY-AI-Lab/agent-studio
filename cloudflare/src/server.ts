import { getAgentByName, routeAgentRequest } from 'agents';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { WorkspaceAgent } from './agent/workspace-agent';
import { MigrationRegistry } from './migration-registry';
import { AgentStudioReadiness } from './lib/readiness';
import type { WorkspaceFileInfo, WorkspaceRecord, WorkspaceState } from './domain/workspace';
import { validateAgentStudioConfig, type Env } from './env';
import {
  GalleryError,
  getGalleryItem,
  listGalleryItemsPage,
  unpublishGalleryItem,
} from './lib/gallery';
import { createWorkspaceExportBundle } from './lib/export';
import { decodeWorkspaceImportFile, panelSchema, parseWorkspaceImportBundle } from './lib/import';
import { collectMessageStream, createMessageStream } from './lib/message-stream';
import {
  clearWorkspaceDownloads,
  downloadIdSchema,
  getWorkspaceDownloads,
} from './lib/downloads';
import {
  deleteByPrefix,
  deleteWorkspaceFiles,
  getGalleryPrefix,
  getMimeType,
  getRuntimeFilesPrefix,
  listGalleryFilesRecursive,
  readGalleryFile,
  resolveMimeType,
  sanitizeRelativePath,
} from './lib/files';
import {
  createOpaqueId,
  createWorkspaceAgentName,
  isValidGalleryId,
  isValidWorkspaceId,
} from './lib/ids';
import {
  fetchCailModels,
  ModelCatalogAuthError,
  ModelCatalogDefaultError,
  ModelCatalogCapabilityError,
  requireFunctionCallingModel,
  ModelCatalogQuotaError,
  supportsFunctionCalling,
} from './lib/cail-models';
import { currentDefaultModel } from './lib/cail-model';
import { migrateWorkspaceModel, withCurrentModel } from './lib/model-migration';
import { cailAuthRequiredResponse } from './lib/cail-identity';
import {
  layoutPatchSchema,
  patchWorkspaceSchema,
  runtimeCodeSchema,
} from './lib/workspace-validation';
import {
  cailGatewayJwt,
  requireSession,
  sessionMiddleware,
  type SessionVariables,
} from './lib/session';
import {
  csrfMiddleware,
  csrfReadMiddleware,
  mintCsrfToken,
  setCsrfCookie,
  wsAgentCsrfValid,
  wsAgentSessionIdFromPath,
  wsOriginAllowed,
} from './lib/csrf';
import { rateLimitMiddleware } from './lib/rate-limit';
import { stripBasePath } from './lib/base-path';
import { canonicalError } from './lib/error-envelope';
import { correlationFromHeaders } from '@cuny-ai-lab/cail-log';
import {
  completeRequestLogging,
  createAgentStudioLogger,
  createRequestLoggingContext,
  emitRequestReceived,
  parseLoggingEnvironment,
  reportLoggingConfigurationInvalid,
  requestIdForError,
  routeTemplateForContext,
  routeTemplateForPath,
  withResponseCorrelation,
  type RequestLoggingBindings,
  type RequestLoggingContext,
} from './lib/request-logging';
import { isAllowedUpload } from './lib/upload-validation';
import { fileServingHeaders, previewServingHeaders } from './lib/file-serving';
import {
  createDefaultWorkspace,
  deleteWorkspace,
  getWorkspace,
  listWorkspaces,
  putWorkspace,
  type StoredWorkspaceRecord,
  updateWorkspaceWithRetry,
} from './lib/workspaces';

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(200).default('Untitled Workspace'),
  description: z.string().max(2000).optional(),
});


const publishWorkspaceSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(2000),
  operationId: z.uuid().optional(),
});

const runtimeExecuteSchema = z.object({ code: runtimeCodeSchema });
const downloadAcknowledgementSchema = z.object({ ids: z.array(downloadIdSchema) }).strict();

const MAX_IMPORT_BUNDLE_BYTES = 50 * 1024 * 1024;
const MAX_IMPORT_FILE_COUNT = 500;
const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_FILE_COUNT = 50;
const MAX_UPLOAD_TOTAL_BYTES = 50 * 1024 * 1024;

type AppBindings = Env & RequestLoggingBindings;

const app = new Hono<{
  Bindings: AppBindings;
  Variables: AppVariables;
}>();

type AppVariables = SessionVariables & { workspace?: StoredWorkspaceRecord };

type AppContext = Context<{
  Bindings: AppBindings;
  Variables: AppVariables;
}>;

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 502 | 503;

function canonicalErrorOptions(
  c: AppContext,
  options: Parameters<typeof canonicalError>[2] = {},
) {
  const requestId = requestIdForError(c.env);
  return requestId && options.requestId === undefined
    ? { ...options, requestId }
    : options;
}

function jsonError(
  c: AppContext,
  status: ErrorStatus,
  code: string,
  message: string,
  options: Parameters<typeof canonicalError>[2] = {},
) {
  return c.json(canonicalError(code, message, canonicalErrorOptions(c, options)), status);
}

// Validation failures are client errors: routes validate with zod .parse and
// rely on this mapping instead of try/catch at every call site. The outer
// Worker boundary adds the request correlation and emits the terminal event
// after this mapping has produced the response.
app.onError((error, c) => {
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return c.json(canonicalError(
      'invalid_request',
      "That didn't work.",
      canonicalErrorOptions(c),
    ), 400);
  }
  if (error instanceof Error && (
    error.message === 'workspace is frozen for migration'
    || error.message === 'workspace has an active mutation; retry migration'
  )) {
    return c.json(canonicalError(
      'conflict',
      'Workspace is busy. Try again shortly.',
      canonicalErrorOptions(c, { type: 'api_error', retryable: true }),
    ), 409);
  }
  if (error instanceof GalleryError) {
    return c.json(canonicalError(
      error.status === 404 ? 'not_found' : 'forbidden',
      error.message,
      canonicalErrorOptions(c),
    ), error.status);
  }
  if (error instanceof ModelCatalogAuthError) {
    return cailAuthRequiredResponse('/agent-studio', 502, "Couldn't load the model list.");
  }
  if (error instanceof ModelCatalogQuotaError) {
    return c.json(canonicalError(
      'quota_exceeded',
      error.message,
      canonicalErrorOptions(c, { type: 'rate_limit_error', retryable: false }),
    ), 429);
  }
  if (error instanceof ModelCatalogDefaultError) {
    return c.json(canonicalError(
      'model_unavailable',
      'Agent Studio’s default model is unavailable.',
      canonicalErrorOptions(c, { type: 'api_error', retryable: true }),
    ), 502);
  }
  return c.json(canonicalError(
    'internal_error',
    'Something went wrong.',
    canonicalErrorOptions(c, { type: 'api_error', retryable: true }),
  ), 500);
});

// AS-3-6 boundary checks. `import` is a literal POST sub-route of
// /api/workspaces, not a workspace id, so it is exempt from id-shape validation.
async function validateWorkspaceIdParam(
  c: AppContext,
  next: () => Promise<void>,
): Promise<Response | void> {
  const id = c.req.param('id') ?? '';
  if (id === 'import') return next();
  if (!isValidWorkspaceId(id)) {
    return jsonError(c, 400, 'invalid_workspace_id', 'Invalid workspace id');
  }
  return next();
}

async function validateGalleryIdParam(
  c: AppContext,
  next: () => Promise<void>,
): Promise<Response | void> {
  if (!isValidGalleryId(c.req.param('id') ?? '')) {
    return jsonError(c, 400, 'invalid_gallery_id', 'Invalid gallery id');
  }
  return next();
}

function getWorkspaceAgent(env: Env, sessionId: string, workspaceId: string) {
  return getAgentByName<Env, WorkspaceAgent>(
    env.WorkspaceAgent,
    createWorkspaceAgentName(sessionId, workspaceId)
  );
}

/**
 * Push the caller's verified gateway JWT into the workspace DO so its model
 * calls (which run over the client WebSocket, where request headers are
 * unavailable) can authenticate to the model proxy. No-op when anonymous.
 */
async function primeAgentCredential(
  c: AppContext,
  agent: Awaited<ReturnType<typeof getWorkspaceAgent>>
): Promise<void> {
  const jwt = cailGatewayJwt(c);
  if (jwt) {
    await agent.setCailCredential(jwt);
  }
}

async function requireWorkspace(
  c: AppContext,
  next: () => Promise<void>,
): Promise<Response | void> {
  const sessionId = requireSession(c);
  const workspaceId = c.req.param('id') ?? '';
  if (workspaceId === 'import' && c.req.method === 'POST') return next();
  let workspace = await getWorkspace(c.env, sessionId, workspaceId);
  if (!workspace) {
    return jsonError(c, 404, 'not_found', 'Workspace not found');
  }
  if (workspace.deleting && c.req.method !== 'DELETE') {
    return jsonError(c, 404, 'not_found', 'Workspace not found');
  }
  if (withCurrentModel(workspace)) {
    const migration = await migrateWorkspaceModel(c.env, sessionId, workspaceId);
    if (!migration.ok) {
      return migration.reason === 'not-found'
        ? jsonError(c, 404, 'not_found', 'Workspace not found')
        : jsonError(c, 409, 'conflict', 'Someone else changed this. Reload and try again.', { retryable: true });
    }
    workspace = migration.workspace;
  }
  if (workspace.deleting && c.req.method !== 'DELETE') {
    return jsonError(c, 404, 'not_found', 'Workspace not found');
  }
  c.set('workspace', workspace);
  return next();
}

async function syncedWorkspaceAgent(
  c: AppContext,
  workspace: WorkspaceRecord,
  options: { primeCredential?: boolean } = {},
): Promise<{
  sessionId: string;
  workspaceId: string;
  agent: Awaited<ReturnType<typeof getWorkspaceAgent>>;
}> {
  const sessionId = requireSession(c);
  const workspaceId = workspace.id;
  const agent = await getWorkspaceAgent(c.env, sessionId, workspaceId);
  await agent.syncWorkspace(workspace, sessionId);
  // Every HTTP route is already behind verified session middleware. Prime by
  // default so an authenticated first request can use a mutation RPC without
  // relying on an earlier workspace GET to have initialized the DO identity.
  if (options.primeCredential !== false) {
    await primeAgentCredential(c, agent);
  }
  return { sessionId, workspaceId, agent };
}

function loadedWorkspace(c: AppContext): StoredWorkspaceRecord {
  const workspace = c.get('workspace');
  if (!workspace) {
    throw new Error('loadedWorkspace: workspace not loaded');
  }
  return workspace;
}

function listDirectoryEntries(files: WorkspaceFileInfo[], relativeDir = ''): WorkspaceFileInfo[] {
  return files
    .filter((file) => {
      const parent = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
      return parent === relativeDir;
    })
    .sort((left, right) => {
      if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
      return left.path.localeCompare(right.path);
    });
}

app.use('*', async (c, next) => {
  const logging = c.env.requestLogging;
  if (!logging) return next();

  emitRequestReceived(logging, routeTemplateForContext(c));
  await next();
});

app.use('*', async (c, next) => {
  await next();
  c.header('Referrer-Policy', 'no-referrer');
});

app.use('/api/*', sessionMiddleware);
// CSRF enforcement runs after sessionMiddleware (it keys the fallback token by
// the session id that middleware sets) and before rate limiting / handlers, so
// a forged state-changing request is rejected with 403 before it does any work.
// Safe methods pass through this mutation gate — sensitive workspace GET/HEAD
// requests are covered by the path-specific read gate immediately below.
app.use('/api/*', csrfMiddleware);
app.use('/api/workspaces', csrfReadMiddleware);
app.use('/api/workspaces/:id', csrfReadMiddleware);
app.use('/api/workspaces/:id/*', csrfReadMiddleware);
// Rate limiting runs after sessionMiddleware because it keys by the session id
// that middleware sets. /health stays outside /api/* and is never limited.
app.use('/api/*', rateLimitMiddleware);

// AS-3-6: validate the :id path param shape at the route boundary before it is
// interpolated into any R2 key. No traversal risk (R2 does not normalize ".."),
// but a malformed id still yields a malformed key and a wasted round-trip.
// `/api/workspaces/import` is a literal sub-route, not an :id, so exempt it.
app.use('/api/workspaces/:id', validateWorkspaceIdParam);
app.use('/api/workspaces/:id/*', validateWorkspaceIdParam);
app.use('/api/workspaces/:id', requireWorkspace);
app.use('/api/workspaces/:id/*', requireWorkspace);
app.use('/api/gallery/:id', validateGalleryIdParam);
app.use('/api/gallery/:id/*', validateGalleryIdParam);

app.get('/health', async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  const config = await validateAgentStudioConfig(c.env);
  if (!config.ok) {
    return c.json(
      {
        ok: false,
        service: 'agent-studio',
        ...canonicalError(
          config.errorCode,
          'Service unavailable: invalid configuration',
          canonicalErrorOptions(c, { type: 'api_error', retryable: false }),
        ),
      },
      503
    );
  }
  return c.json({
    ok: true,
    service: 'agent-studio',
    version_id: c.env.CF_VERSION_METADATA?.id ?? null,
  });
});

// The session bootstrap the frontend hits first also delivers the per-session
// CSRF token (rule 3). Per the 2026-07-05 delivery amendment the token is
// delivered ONLY via a path-scoped Set-Cookie (cail_csrf_agentstudio) — never
// in the response body, because a same-origin sibling / user-content script
// could `fetch()` this endpoint and read a body-delivered token. The page reads
// the cookie (scoped to our path) and echoes it in X-CSRF-Token on every mutation
// and as the WebSocket connect token. The body carries only the session id.
app.get('/api/session', async (c) => {
  const sessionId = requireSession(c);
  const csrfToken = await mintCsrfToken(
    sessionId,
    c.env.SESSION_SECRET,
    c.get('cailIdentity') ? 'subject' : 'anonymous',
  );
  setCsrfCookie(c, csrfToken);
  return c.json({ sessionId });
});

app.get('/api/models', async (c) => {
  requireSession(c);
  const [{ models }, defaultModel] = await Promise.all([
    fetchCailModels({ env: c.env, identityJwt: cailGatewayJwt(c) }),
    currentDefaultModel(c.env),
  ]);
  const defaultEntry = models.find((model) => model.id === defaultModel);
  if (!defaultEntry || !supportsFunctionCalling(defaultEntry)) {
    throw new ModelCatalogDefaultError();
  }
  const functionCallingModels = models.filter(supportsFunctionCalling);
  return c.json({
    models: functionCallingModels,
    default: defaultEntry.id,
  });
});

app.get('/api/workspaces', async (c) => {
  const sessionId = requireSession(c);
  const workspaces = await listWorkspaces(c.env, sessionId);
  return c.json({ workspaces });
});

app.get('/api/gallery', async (c) => {
  const cursor = c.req.query('cursor') || undefined;
  if (cursor && cursor.length > 2048) {
    return jsonError(c, 400, 'invalid_cursor', 'Invalid gallery cursor');
  }
  const requestedLimit = Number(c.req.query('limit') || 50);
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
    return jsonError(c, 400, 'invalid_limit', 'Gallery page limit must be between 1 and 100');
  }
  return c.json(await listGalleryItemsPage(c.env, { cursor, limit: requestedLimit }));
});

app.get('/api/gallery/:id', async (c) => {
  const item = await getGalleryItem(c.env, c.req.param('id'));
  if (!item) {
    return jsonError(c, 404, 'not_found', 'Gallery item not found');
  }
  return c.json({ item });
});

async function servePreviewPanel(
  c: AppContext,
  state: WorkspaceState,
  readFile: (filePath: string) => Promise<BodyInit | null>,
  panelId: string,
): Promise<Response> {
  const panel = state.panels.find((candidate) => candidate.id === panelId);
  if (!panel || panel.type !== 'preview') {
    return jsonError(c, 404, 'not_found', 'Preview panel not found');
  }

  if (panel.filePath) {
    const file = await readFile(panel.filePath);
    if (!file) return jsonError(c, 404, 'not_found', 'Preview file not found');
    return new Response(file, {
      status: 200,
      headers: new Headers(Object.entries(previewServingHeaders())),
    });
  }

  if (!panel.content) return jsonError(c, 404, 'not_found', 'Preview panel not found');

  return new Response(panel.content, {
    status: 200,
    headers: new Headers(Object.entries(previewServingHeaders())),
  });
}

app.get('/api/gallery/:id/panels/:panelId/preview', async (c) => {
  const item = await getGalleryItem(c.env, c.req.param('id'));
  if (!item) {
    return jsonError(c, 404, 'not_found', 'Gallery item not found');
  }
  return servePreviewPanel(
    c,
    item.state,
    async (filePath) => (await readGalleryFile(c.env, item.id, filePath))?.body ?? null,
    c.req.param('panelId'),
  );
});

app.get('/api/gallery/:id/files/*', async (c) => {
  const galleryId = c.req.param('id');
  const filePath = c.req.path.split(`/api/gallery/${galleryId}/files/`)[1] || '';
  const object = await readGalleryFile(c.env, galleryId, filePath);
  if (!object) {
    return jsonError(c, 404, 'not_found', 'Gallery file not found');
  }

  const contentType = resolveMimeType(filePath, object.httpMetadata?.contentType);
  return new Response(object.body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': object.size.toString(),
      'Cache-Control': 'private, max-age=3600',
      ...fileServingHeaders(contentType),
    },
  });
});

app.post('/api/gallery/:id', async (c) => {
  const sessionId = requireSession(c);
  const sourceGalleryId = c.req.param('id');
  const workspaceId = createOpaqueId();
  const item = await getGalleryItem(c.env, sourceGalleryId);
  if (!item) {
    return jsonError(c, 404, 'not_found', 'Gallery item not found');
  }

  const now = new Date().toISOString();
  const workspace = createDefaultWorkspace({
    id: workspaceId,
    name: item.title,
    description: `Cloned from gallery: ${item.description}`,
  });
  workspace.createdAt = now;
  workspace.updatedAt = now;

  let agent: Awaited<ReturnType<typeof getWorkspaceAgent>> | null = null;

  try {
    agent = await getWorkspaceAgent(c.env, sessionId, workspaceId);
    await agent.syncWorkspace(workspace, sessionId);
    await primeAgentCredential(c, agent);

    // Copy only the published file OBJECTS (a listed file that is missing from
    // R2 is a genuine integrity failure). Panel `filePath`s that dangle — a
    // reference to a file deleted before publish — are tolerated: the panel
    // simply won't resolve its file, exactly as on the source workspace.
    // Consume each R2 body before the next read so at most one connection is
    // open at a time (Workers caps ~6 simultaneous open connections).
    const galleryFiles = await listGalleryFilesRecursive(c.env, sourceGalleryId);
    const missingPaths: string[] = [];
    for (const file of galleryFiles) {
      if (file.isDirectory) continue;
      const filePath = sanitizeRelativePath(file.path);
      const object = await readGalleryFile(c.env, sourceGalleryId, filePath);
      if (!object) {
        missingPaths.push(filePath);
        continue;
      }
      await agent.writeWorkspaceFileContent(
        filePath,
        await object.arrayBuffer(),
        object.httpMetadata?.contentType || getMimeType(filePath)
      );
    }
    if (missingPaths.length > 0) {
      throw new Error(`Gallery item ${sourceGalleryId} is missing file(s): ${missingPaths.join(', ')}`);
    }
    await agent.replaceWorkspaceState(item.state, workspace, sessionId);
    // Commit marker last: list/get routes cannot observe a half-cloned
    // workspace while files and state are still being copied.
    await putWorkspace(c.env, sessionId, workspace);
  } catch (error) {
    if (agent) {
      await agent.destroyWorkspaceState().catch(() => undefined);
    }
    await deleteWorkspaceFiles(c.env, sessionId, workspaceId).catch(() => undefined);
    await deleteByPrefix(c.env, getRuntimeFilesPrefix(sessionId, workspaceId))
      .catch(() => undefined);
    await deleteWorkspace(c.env, sessionId, workspaceId).catch(() => undefined);
    throw error;
  }

  return c.json({ workspaceId, workspace }, 201);
});

app.post('/api/workspaces', async (c) => {
  const sessionId = requireSession(c);
  // Empty/malformed body -> `{}` -> name.default() -> 201 "Untitled Workspace".
  const body = createWorkspaceSchema.parse(await c.req.json());
  const workspace = createDefaultWorkspace({
    id: createOpaqueId(),
    name: body.name,
    description: body.description,
  });

  let agent: Awaited<ReturnType<typeof getWorkspaceAgent>> | null = null;
  try {
    agent = await getWorkspaceAgent(c.env, sessionId, workspace.id);
    await agent.syncWorkspace(workspace, sessionId);
    await primeAgentCredential(c, agent);
    await putWorkspace(c.env, sessionId, workspace);
  } catch (error) {
    if (agent) await agent.destroyWorkspaceState().catch(() => undefined);
    await deleteByPrefix(c.env, getRuntimeFilesPrefix(sessionId, workspace.id))
      .catch(() => undefined);
    throw error;
  }

  return c.json({ workspace }, 201);
});

app.post('/api/workspaces/import', async (c) => {
  const sessionId = requireSession(c);
  const form = await c.req.formData();
  const bundleFile = form.get('bundle');
  if (!(bundleFile instanceof File)) {
    return jsonError(c, 400, 'invalid_request', 'No workspace bundle provided');
  }
  if (bundleFile.size > MAX_IMPORT_BUNDLE_BYTES) {
    return jsonError(c, 400, 'payload_too_large', 'Workspace bundle exceeds the 50 MB import limit');
  }

  let bundle;
  try {
    bundle = parseWorkspaceImportBundle(JSON.parse(await bundleFile.text()));
  } catch {
    return jsonError(c, 400, 'invalid_bundle', "That file isn't a workspace export from Agent Studio. Choose a .agent-studio.json export and try again.");
  }
  if (bundle.files.length > MAX_IMPORT_FILE_COUNT) {
    return jsonError(c, 400, 'payload_too_large', `Workspace bundle exceeds the ${MAX_IMPORT_FILE_COUNT} file import limit`);
  }
  let decodedFiles: Array<{
    path: string;
    data: string | Uint8Array;
    contentType: string;
  }>;
  try {
    decodedFiles = bundle.files.map((file) => ({
      path: sanitizeRelativePath(file.path),
      data: decodeWorkspaceImportFile(file),
      contentType: file.contentType,
    }));
  } catch {
    return jsonError(c, 400, 'invalid_bundle', 'Workspace bundle contains an invalid file');
  }

  const workspaceId = createOpaqueId();
  const now = new Date().toISOString();
  const imported: WorkspaceRecord = {
    id: workspaceId,
    name: bundle.workspace.name.trim() || 'Imported Workspace',
    description: bundle.workspace.description,
    createdAt: now,
    updatedAt: now,
    model: bundle.workspace.model,
    modelChosen: bundle.workspace.modelChosen,
  };
  const workspace = withCurrentModel(imported) ?? imported;
  let agent: Awaited<ReturnType<typeof getWorkspaceAgent>> | null = null;

  try {
    agent = await getWorkspaceAgent(c.env, sessionId, workspaceId);
    await agent.syncWorkspace(workspace, sessionId);
    await primeAgentCredential(c, agent);
    // Consume writes sequentially: RuntimeWorkspace/R2 has a bounded
    // connection budget, and Promise.all over the 500-file import ceiling can
    // otherwise produce a partial, ambiguous fan-out failure.
    for (const file of decodedFiles) {
      await agent.writeWorkspaceFileContent(file.path, file.data, file.contentType);
    }

    await agent.replaceWorkspaceState(bundle.state, workspace, sessionId);
    await agent.replaceMessagesFromStream(createMessageStream(bundle.messages));
    // The R2 record is the visibility/commit marker for list/get routes.
    await putWorkspace(c.env, sessionId, workspace);
  } catch {
    const cleanupFailures: unknown[] = [];
    if (agent) {
      try {
        await agent.destroyWorkspaceState();
      } catch (cleanupError) {
        cleanupFailures.push(cleanupError);
      }
    }
    try {
      await deleteWorkspaceFiles(c.env, sessionId, workspaceId);
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
    try {
      await deleteByPrefix(c.env, getRuntimeFilesPrefix(sessionId, workspaceId));
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
    try {
      await deleteWorkspace(c.env, sessionId, workspaceId);
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
    if (cleanupFailures.length > 0) {
      throw new Error('import_outcome_unknown: workspace rollback was not confirmed', {
        cause: cleanupFailures[0],
      });
    }
    return jsonError(c, 400, 'import_failed', 'Workspace import failed');
  }

  return c.json({ workspaceId, workspace }, 201);
});

app.get('/api/workspaces/:id', async (c) => {
  const workspace = loadedWorkspace(c);
  const sessionId = requireSession(c);
  const workspaceId = workspace.id;
  const agentName = createWorkspaceAgentName(sessionId, workspaceId);
  const { agent } = await syncedWorkspaceAgent(c, workspace, { primeCredential: true });
  const [state, messages, files] = await Promise.all([
    agent.getSnapshot(),
    agent.streamMessages().then(collectMessageStream),
    agent.getWorkspaceFiles(),
  ]);
  const downloads = await getWorkspaceDownloads(c.env, sessionId, workspaceId);

  return c.json({
    workspace,
    state,
    messages,
    files,
    downloads,
    agent: {
      className: 'WorkspaceAgent',
      name: agentName,
    },
  });
});

/**
 * Refresh the gateway credential held by the workspace Durable Object. The
 * session middleware has already verified the app identity and its optional
 * keyring gateway leg before this route runs; a missing leg is still an auth
 * failure, and we must reject it before obtaining the DO stub.
 */
app.post('/api/workspaces/:id/model-credential', async (c) => {
  const gatewayJwt = cailGatewayJwt(c);
  if (!gatewayJwt) return cailAuthRequiredResponse();

  const refreshRequest = c.req.header('content-type')?.includes('application/json')
    ? z.strictObject({ requestId: z.uuid() }).parse(await c.req.json())
    : null;

  const workspace = loadedWorkspace(c);
  const agent = await getWorkspaceAgent(c.env, requireSession(c), workspace.id);
  if (refreshRequest) {
    const completed = await agent.completeModelCredentialRefresh(refreshRequest.requestId, gatewayJwt);
    if (!completed) return jsonError(c, 409, 'credential_refresh_not_pending', 'This credential request is no longer pending.');
  } else {
    await primeAgentCredential(c, agent);
  }

  return new Response(null, {
    status: 204,
    headers: { 'Cache-Control': 'no-store' },
  });
});

app.get('/api/workspaces/:id/panels/:panelId/preview', async (c) => {
  const workspace = loadedWorkspace(c);
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const state = await agent.getSnapshot();
  return servePreviewPanel(
    c,
    state,
    async (filePath) => (await agent.readWorkspaceFileContent(filePath))?.data ?? null,
    c.req.param('panelId'),
  );
});

app.delete('/api/workspaces/:id/downloads', async (c) => {
  const { ids } = downloadAcknowledgementSchema.parse(await c.req.json());
  const sessionId = requireSession(c);
  const workspaceId = loadedWorkspace(c).id;

  await clearWorkspaceDownloads(c.env, sessionId, workspaceId, ids);
  return c.json({ success: true });
});

app.get('/api/workspaces/:id/downloads', async (c) => {
  const sessionId = requireSession(c);
  const workspaceId = loadedWorkspace(c).id;

  const downloads = await getWorkspaceDownloads(c.env, sessionId, workspaceId);
  return c.json({ downloads });
});

app.post('/api/workspaces/:id/runtime/execute', async (c) => {
  const workspace = loadedWorkspace(c);

  // Empty/malformed body -> `{}` -> zod (code required) -> 400.
  const body = runtimeExecuteSchema.parse(await c.req.json());
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const execution = await agent.executeCode(body.code);

  return c.json({ execution });
});

app.patch('/api/workspaces/:id', async (c) => {
  const sessionId = requireSession(c);
  const workspace = loadedWorkspace(c);

  // Empty/malformed body -> `{}` -> all-optional patch -> 200 no-op.
  const parsed = patchWorkspaceSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_request', "That didn't work.");
  }
  const patch = parsed.data;
  let defaultModel: string | undefined;
  if (patch.model !== undefined) {
    const { models } = await fetchCailModels({ env: c.env, identityJwt: cailGatewayJwt(c) });
    defaultModel = await currentDefaultModel(c.env);
    try {
      requireFunctionCallingModel(models, patch.model);
    } catch (error) {
      if (!(error instanceof ModelCatalogCapabilityError)) throw error;
      return jsonError(c, 400, 'model_capability_required', 'Choose an available model that supports tools.');
    }
  }

  // CAS retry so two concurrent field edits don't clobber each other (A12).
  const result = await updateWorkspaceWithRetry(c.env, sessionId, workspace.id, (current) => {
    const next: WorkspaceRecord = { ...current, updatedAt: new Date().toISOString() };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.model !== undefined) {
      // Choosing the default means following it, so only another model is saved.
      const follows = patch.model === defaultModel;
      next.model = follows ? undefined : patch.model;
      next.modelChosen = follows ? undefined : true;
    }
    return next;
  });
  if (!result.ok) {
    return result.reason === 'not-found'
      ? jsonError(c, 404, 'not_found', 'Workspace not found')
      : jsonError(c, 409, 'conflict', 'Someone else changed this. Reload and try again.', { retryable: true });
  }
  await syncedWorkspaceAgent(c, result.workspace);

  return c.json({ workspace: result.workspace });
});

app.get('/api/workspaces/:id/export', async (c) => {
  const workspace = loadedWorkspace(c);
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const [state, messages, files] = await Promise.all([
    agent.getSnapshot(),
    agent.streamMessages().then(collectMessageStream),
    agent.getWorkspaceFiles(),
  ]);

  const bundle = await createWorkspaceExportBundle({
    workspace,
    state,
    messages,
    files,
    readFile: (filePath) => agent.readWorkspaceFileContent(filePath),
  });

  const filename = `${workspace.name || 'workspace'}`
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'workspace';

  return new Response(JSON.stringify(bundle, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}.agent-studio.json"`,
      'Cache-Control': 'no-store',
    },
  });
});

app.post('/api/workspaces/:id/publish', async (c) => {
  const sessionId = requireSession(c);
  const workspace = loadedWorkspace(c);

  // Empty/malformed body -> `{}` -> zod (title required) -> 400.
  const body = publishWorkspaceSchema.parse(await c.req.json());
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const result = await agent.publishGalleryWorkspace({
    sessionId,
    workspace,
    title: body.title,
    description: body.description,
    // A missing operation id is a new publish intent; never derive identity
    // from user-controlled title or description text.
    operationId: body.operationId ?? crypto.randomUUID(),
  });
  if (!result.ok) {
    return result.reason === 'not-found'
      ? jsonError(c, 404, 'not_found', 'Workspace not found')
      : jsonError(c, 409, 'conflict', 'Someone else changed this. Reload and try again.', { retryable: true });
  }

  return c.json({ item: result.item, workspace: result.workspace }, 201);
});

app.delete('/api/workspaces/:id/publish', async (c) => {
  const sessionId = requireSession(c);
  const workspace = loadedWorkspace(c);
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const result = await agent.unpublishGalleryWorkspace({
    workspace,
    sessionId,
  });
  if (!result.ok) {
    return jsonError(c, 404, 'not_found', 'Gallery item not found');
  }
  return c.json({ success: true });
});

app.delete('/api/workspaces/:id', async (c) => {
  const sessionId = requireSession(c);
  const workspace = loadedWorkspace(c);
  const workspaceId = workspace.id;

  // Freeze the DO before marking the R2 record. An in-flight publish must
  // either finish and expose its galleryId for this deletion, or fail before
  // the deleting marker is written; otherwise a failed publish cleanup can
  // leave a gallery manifest with no workspace-owned id to retry.
  const agent = await getWorkspaceAgent(c.env, sessionId, workspaceId);
  await agent.freezeForMigration();

  const releaseFreezeIfUnmarked = async (): Promise<StoredWorkspaceRecord | null> => {
    const current = await getWorkspace(c.env, sessionId, workspaceId);
    if (!current?.deleting) {
      await agent.unfreezeAfterMigration();
    }
    return current;
  };
  let marked;
  try {
    marked = await updateWorkspaceWithRetry(c.env, sessionId, workspaceId, (current) =>
      current.deleting
        ? null
        : { ...current, deleting: true, updatedAt: new Date().toISOString() }
    );
  } catch (error) {
    // R2 may have committed the marker before surfacing an ambiguous failure.
    // Re-read before releasing the DO freeze; a committed deleting record must
    // remain fenced so a retry can finish destructive cleanup safely.
    try {
      await releaseFreezeIfUnmarked();
    } catch {
      // Keep the freeze when marker status is itself unknown. The original
      // operation remains retryable and no writer can enter a half-deleted DO.
    }
    throw error;
  }
  if (!marked.ok) {
    try {
      await releaseFreezeIfUnmarked();
    } catch (error) {
      throw new Error('workspace deletion freeze could not be released', { cause: error });
    }
    return marked.reason === 'not-found'
      ? jsonError(c, 404, 'not_found', 'Workspace not found')
      : jsonError(c, 409, 'conflict', 'Someone else changed this. Reload and try again.', { retryable: true });
  }

  // The DO is frozen, so no publish/unpublish operation can race this
  // owner-checked gallery cleanup. A missing manifest means an earlier delete
  // removed its commit marker before failing; the exact workspace-owned prefix
  // is still safe to finish here.
  if (marked.workspace.galleryId) {
    try {
      await unpublishGalleryItem(c.env, marked.workspace.galleryId, sessionId);
    } catch (error) {
      if (!(error instanceof GalleryError && error.status === 404)) throw error;
      await deleteByPrefix(c.env, getGalleryPrefix(marked.workspace.galleryId));
    }
  }
  await agent.destroyWorkspaceState();
  await deleteWorkspaceFiles(c.env, sessionId, workspaceId, { preserveMetadata: true });
  // Runtime files live under a separate prefix the sessions-prefix delete
  // misses. This authoritative cleanup fails loud so deletion stays retryable.
  await deleteByPrefix(c.env, getRuntimeFilesPrefix(sessionId, workspaceId));
  await deleteWorkspace(c.env, sessionId, workspaceId);
  return c.json({ success: true });
});

app.get('/api/workspaces/:id/files', async (c) => {
  const workspace = loadedWorkspace(c);

  let relativeDir = '';
  try {
    relativeDir = sanitizeRelativePath(c.req.query('dir') || '');
  } catch {
    return jsonError(c, 400, 'invalid_request', 'Invalid directory');
  }
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const files = listDirectoryEntries(await agent.getWorkspaceFiles(), relativeDir);
  return c.json({ files });
});

app.get('/api/workspaces/:id/files/*', async (c) => {
  const workspace = loadedWorkspace(c);
  const workspaceId = workspace.id;

  const filePath = c.req.path.split(`/api/workspaces/${workspaceId}/files/`)[1] || '';
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const file = await agent.readWorkspaceFileContent(filePath);
  if (!file) {
    return jsonError(c, 404, 'not_found', 'File not found');
  }

  const contentType = resolveMimeType(filePath, file.contentType);
  return new Response(file.data, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': file.data.byteLength.toString(),
      'Cache-Control': 'no-store',
      ...fileServingHeaders(contentType),
    },
  });
});

app.put('/api/workspaces/:id/files/*', async (c) => {
  const workspace = loadedWorkspace(c);
  const workspaceId = workspace.id;

  const filePath = c.req.path.split(`/api/workspaces/${workspaceId}/files/`)[1] || '';
  // Defense-in-depth: reject active/disallowed types (e.g. .html/.svg) at the
  // write door. Insufficient alone — the agent's write_file tool bypasses this
  // HTTP route — which is why the file-serving sandbox headers are the real
  // containment (see lib/file-serving.ts). Strip any `; charset=` parameter so
  // the bare MIME is matched against the allowlist (mirrors /upload's File.type).
  const putContentType = c.req.header('content-type')?.split(';', 1)[0]?.trim() || undefined;
  const uploadVerdict = isAllowedUpload({ name: filePath, type: putContentType });
  if (!uploadVerdict.allowed) {
    return jsonError(c, 400, 'invalid_upload', uploadVerdict.reason || "Files of this type can't be uploaded. Upload documents, data files, or images instead.");
  }
  const declaredLength = Number(c.req.header('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_FILE_BYTES) {
    return jsonError(c, 413, 'payload_too_large', 'File exceeds the 25 MB upload limit');
  }
  const body = await c.req.arrayBuffer();
  if (body.byteLength > MAX_UPLOAD_FILE_BYTES) {
    return jsonError(c, 413, 'payload_too_large', 'File exceeds the 25 MB upload limit');
  }
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  await agent.writeWorkspaceFileContent(filePath, body, c.req.header('content-type') || undefined);
  return c.json({ success: true, filePath });
});

app.delete('/api/workspaces/:id/files/*', async (c) => {
  const workspace = loadedWorkspace(c);
  const workspaceId = workspace.id;

  const filePath = c.req.path.split(`/api/workspaces/${workspaceId}/files/`)[1] || '';
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  await agent.deleteWorkspaceFileContent(filePath);
  return c.json({ success: true, filePath });
});

app.post('/api/workspaces/:id/upload', async (c) => {
  const workspace = loadedWorkspace(c);

  const form = await c.req.formData();
  const files = form.getAll('files').filter((item): item is File => item instanceof File);
  if (files.length === 0) {
    return jsonError(c, 400, 'invalid_request', 'No files provided');
  }
  if (files.length > MAX_UPLOAD_FILE_COUNT) {
    return jsonError(c, 400, 'payload_too_large', `Upload limit is ${MAX_UPLOAD_FILE_COUNT} files per request`);
  }
  if (files.reduce((total, file) => total + file.size, 0) > MAX_UPLOAD_TOTAL_BYTES) {
    return jsonError(c, 400, 'payload_too_large', 'Upload request exceeds the 50 MB total limit');
  }

  // Phase 1: validate all files before writing any of them.
  const paths: string[] = [];
  for (const file of files) {
    if (file.size > MAX_UPLOAD_FILE_BYTES) {
      return jsonError(c, 400, 'payload_too_large', `${file.name} exceeds the 25 MB upload limit`);
    }
    const verdict = isAllowedUpload(file);
    if (!verdict.allowed) {
      return jsonError(c, 400, 'invalid_upload', `${file.name}: ${verdict.reason}`);
    }
    try {
      paths.push(sanitizeRelativePath(file.name.trim()));
    } catch {
      return jsonError(c, 400, 'invalid_upload', `${file.name}: Invalid file path`);
    }
  }

  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const uploaded = await agent.uploadWorkspaceFiles(
    files.map((file, index) => ({
      path: paths[index],
      body: file.stream(),
      contentType: file.type || undefined,
    })),
  );
  return c.json({ success: true, files: uploaded }, 201);
});

app.post('/api/workspaces/:id/panels', async (c) => {
  const workspace = loadedWorkspace(c);

  // Shape-validate the panel with the same discriminated-union schema the
  // import path uses (lib/import.ts panelSchema) — a single source of truth so a
  // third divergent copy can't drift. Rejects unknown types and unshaped fields
  // (400) instead of the old `typeof id/type === 'string'` check, which let an
  // attacker plant an arbitrary `type:'preview'` panel with a `<script>` content
  // body. The served CSP (previewServingHeaders) is the real containment; this
  // trims the inject surface as defense-in-depth.
  // Empty/malformed body -> `null` -> `null?.panel` (undefined) -> 400.
  const body = await c.req.json<{ panel?: unknown } | null>();
  const parsed = panelSchema.safeParse(body?.panel);
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_request', "That tile couldn't be saved.");
  }
  const panel = parsed.data;
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const state = await agent.addPanel(panel);

  return c.json({ success: true, state });
});

app.delete('/api/workspaces/:id/panels/:panelId', async (c) => {
  const workspace = loadedWorkspace(c);

  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const state = await agent.removePanel(c.req.param('panelId'));

  return c.json({ success: true, state });
});

app.patch('/api/workspaces/:id/layout', async (c) => {
  const workspace = loadedWorkspace(c);

  // Empty/malformed body -> `{}` -> all-optional patch -> 200 no-op.
  const patch = layoutPatchSchema.parse(await c.req.json());
  const { agent } = await syncedWorkspaceAgent(c, workspace);
  const state = await agent.applyLayoutPatch(patch);

  return c.json({ success: true, state });
});

export { AgentStudioReadiness, MigrationRegistry, WorkspaceAgent };

async function dispatchRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  logging: RequestLoggingContext,
): Promise<Response> {
  const mountedRequest = stripBasePath(request, env.CAIL_BASE_PATH);
  if (!mountedRequest) {
    emitRequestReceived(logging, routeTemplateForPath(new URL(request.url).pathname));
    return new Response('Not Found', { status: 404 });
  }

  request = mountedRequest;
  const pathname = new URL(request.url).pathname;
  const config = await validateAgentStudioConfig(env);
  if (!config.ok && pathname !== '/health') {
    emitRequestReceived(logging, routeTemplateForPath(pathname));
    return Response.json(
      canonicalError(config.errorCode, "Agent Studio isn't available right now.", {
        type: 'api_error',
        retryable: false,
        requestId: logging.correlation.request_id,
      }),
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  // All external paths enter the Worker first. Static and SPA requests are
  // explicitly delegated only after the configured mount has been stripped;
  // root-absolute sibling paths can never fall through to the asset binding.
  if (
    pathname !== '/health'
    && !pathname.startsWith('/api/')
    && pathname !== '/api'
    && !pathname.startsWith('/agents/')
    && pathname !== '/agents'
  ) {
    emitRequestReceived(logging, routeTemplateForPath(pathname));
    const response = await env.ASSETS.fetch(request);
    return response;
  }

  // Origin-check the /agents/* WebSocket upgrade BEFORE routeAgentRequest
  // accepts it (rule 4): the browser does not enforce same-origin on WS
  // handshakes, and the connection-lifetime identity JWT means an origin
  // mistake at accept time is unrecoverable. A present-but-mismatched Origin
  // is rejected here; the per-connection CSRF token gate then runs inside the
  // Durable Object on connect (see WorkspaceAgent.onConnect).
  if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
    if (!wsOriginAllowed(request, env.CAIL_CANONICAL_ORIGIN)) {
      emitRequestReceived(logging, routeTemplateForPath(pathname));
      return new Response('Forbidden: cross-origin WebSocket upgrade', { status: 403 });
    }
    // Reject an unauthenticated /agents/* socket at the edge, before routeAgentRequest
    // instantiates the DO — the SDK sends the full persisted state on connect BEFORE the
    // DO's onConnect can close the socket, so the token must be checked at the edge.
    const wsPath = pathname;
    if (
      wsAgentSessionIdFromPath(wsPath)
      && !(await wsAgentCsrfValid(request, env.SESSION_SECRET, env.CAIL_REQUIRE_IDENTITY === 'true'))
    ) {
      emitRequestReceived(logging, routeTemplateForPath(pathname));
      return new Response('Forbidden: missing or invalid connection token', { status: 403 });
    }
  }

  const isAgentPath = pathname === '/agents' || pathname.startsWith('/agents/');
  if (isAgentPath) emitRequestReceived(logging, routeTemplateForPath(pathname));
  const agentResponse = await routeAgentRequest(request, env);
  if (agentResponse) {
    return agentResponse;
  }
  return app.fetch(request, { ...env, requestLogging: logging }, ctx);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const originalRequest = request;
    const correlation = correlationFromHeaders(request);
    const logging = createRequestLoggingContext(request, correlation);
    const loggingEnvironment = parseLoggingEnvironment(env.CAIL_LOG_ENV);
    if (!loggingEnvironment) {
      reportLoggingConfigurationInvalid();
    } else {
      try {
        logging.logger = createAgentStudioLogger(env, loggingEnvironment);
      } catch {
        reportLoggingConfigurationInvalid();
      }
    }

    try {
      const response = await dispatchRequest(request, env, ctx, logging);
      completeRequestLogging(logging, response.status);
      return withResponseCorrelation(response, correlation);
    } catch (error) {
      if (originalRequest.signal.aborted) {
        completeRequestLogging(logging, 499, 'cancelled');
        throw error;
      }
      emitRequestReceived(logging, routeTemplateForPath(new URL(request.url).pathname));
      completeRequestLogging(logging, 500);
      return withResponseCorrelation(
        Response.json(
          canonicalError('internal_error', 'Something went wrong.', {
            type: 'api_error',
            retryable: true,
            requestId: logging.correlation.request_id,
          }),
          { status: 500, headers: { 'Cache-Control': 'no-store' } },
        ),
        correlation,
      );
    }
  },
};
