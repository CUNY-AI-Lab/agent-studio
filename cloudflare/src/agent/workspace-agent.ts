import {
  AIChatAgent,
  type ChatRecoveryContext,
  type ChatRecoveryOptions,
  type ChatResponseResult,
  type OnChatMessageOptions,
} from '@cloudflare/ai-chat';
import { autoTransformMessages } from '@cloudflare/ai-chat/ai-chat-v5-migration';
import {
  callable,
  type AgentContext,
  type Connection,
  type ConnectionContext,
} from 'agents';
import { DynamicWorkerExecutor, type ExecuteResult } from '@cloudflare/codemode';
import {
  createCodeTool,
  resolveProvider,
  aiTools,
  type CodeOutput,
} from '@cloudflare/codemode/ai';
import type { ToolProvider } from '@cloudflare/codemode';
import { Workspace as RuntimeWorkspace } from '@cloudflare/shell';
import { gitTools } from '@cloudflare/shell/git';
import { STATE_METHODS, stateTools } from '@cloudflare/shell/workers';
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  safeValidateUIMessages,
  stepCountIs,
  streamText,
  tool,
  validateUIMessages,
  type ModelMessage,
  type StreamTextOnFinishCallback,
  type ToolSet,
  type UIMessage,
  type UIMessageStreamOptions,
  type UIMessageStreamWriter,
} from 'ai';
import {
  createCailAuthError,
  serializeCailAuthError,
} from '@cuny-ai-lab/cail-identity';
import { z } from 'zod';
import {
  DEFAULT_WORKSPACE_STATE,
  type LayoutPatch,
  type WorkspacePanel,
  type WorkspaceRecord,
  type WorkspaceState,
} from '../domain/workspace';
import type { GalleryItem } from '../domain/gallery';
import type { Env } from '../env';
import { createCailModel, currentDefaultModel } from '../lib/cail-model';
import { migrateWorkspaceModel, withCurrentModel } from '../lib/model-migration';
import {
  fetchCailModels,
  ModelCatalogAuthError,
  ModelCatalogCapabilityError,
  ModelCatalogQuotaError,
  requireFunctionCallingModel,
} from '../lib/cail-models';
import {
  isCailIdentityConfigError,
  verifyGatewayCredentialForSession,
} from '../lib/cail-identity';
import { panelSchema } from '../lib/import';
import {
  clearPanelRelationFields,
  connectionEndpointKey,
  makePanelConnection,
  normalizePanelGroups,
  normalizePanelRelations,
  repairPanelConnectionId,
} from '../lib/panel-connections';
import {
  layoutPatchSchema,
  panelIdSchema,
  runtimeCodeSchema,
  workspaceTitleSchema,
} from '../lib/workspace-validation';
import { canonicalError } from '../lib/error-envelope';
import { guardedWebFetch } from '../lib/web-fetch-guard';
import {
  extractPdfText,
  readXlsx,
  buildXlsx,
  buildDocx,
  MAX_PDF_PAGES,
  MAX_XLSX_ROWS,
} from '../lib/document-tools';
import { getSkillContent, SKILLS } from '../skills';
import { buildWorkspaceAgentSystemPrompt } from './instructions';
import {
  getMimeType,
  resolveMimeType,
  sanitizeRelativePath,
  toRuntimePath,
  deleteByPrefix,
  getGalleryPrefix,
} from '../lib/files';
import {
  GalleryError,
  publishWorkspace as publishGalleryWorkspace,
  unpublishGalleryItem,
} from '../lib/gallery';
import { addWorkspaceDownload } from '../lib/downloads';
import {
  getWorkspace,
  updateWorkspaceWithRetry,
  type StoredWorkspaceRecord,
} from '../lib/workspaces';
import { verifyCsrfToken, wsOriginAllowed } from '../lib/csrf';
import { guardGitToken, parseGitAllowedHosts } from '../lib/git-guard';
import { modelErrorSignal } from '../lib/model-error';
import { createMessageStream, readMessageStream } from '../lib/message-stream';
import { completeSessionHistory } from '../lib/session-history';
import { checkHeavyRpcLimit } from '../lib/rate-limit';
import {
  isPlaceholderWorkspaceName,
} from '../lib/workspace-title';
import {
  CHAT_COMPACTION_SCHEMA_VERSION,
  ChatCompactionStore,
  chatCompactionBudgets,
  chatMessagesFingerprint,
  estimateChatTokens,
  planChatCompaction,
  renderChatCompactionSummary,
  sourceMessagesForChatCompaction,
  CHAT_COMPACTION_PROVENANCE_LIMIT,
  CHAT_COMPACTION_SOURCE_ID_LIMIT,
  type ChatCompactionOverlay,
  type ChatTurnScopeSnapshot,
} from './chat-compaction';

const RUNTIME_R2_PREFIX = 'agent-studio/runtime';
// A disconnected browser cannot acknowledge a credential request. Bound only
// that HTTP round trip; model execution itself has no added deadline.
const CREDENTIAL_REFRESH_WAIT_MS = 15_000;
const MIGRATION_FROZEN_KEY = 'migrationFrozen:v1';
const LEGACY_CHAT_TABLE = 'cf_ai_chat_agent_messages';
const LEGACY_CHAT_VALIDATION_ROWS = 25;
const LEGACY_CHAT_VALIDATION_BYTES = 4 * 1024 * 1024;
const MIGRATION_STABILITY_TIMEOUT_MS = 5_000;
// Keep a finite stop for the AI SDK tool loop so a malformed or non-terminating
// tool plan cannot spend indefinitely. This is a loop safety boundary, not an
// output/token cap.
const MODEL_TOOL_LOOP_STEPS = 12;
const CHAT_COMPACTION_TABLE = 'agent_studio_chat_compaction_overlay';
const CHAT_TURN_CONTEXT_TABLE = 'agent_studio_chat_turn_context';
const CHAT_COMPACTION_SUMMARY_MAX_CHARS = 24_000;

const STATE_WRITE_METHODS = new Set(
  Object.entries(STATE_METHODS)
    .filter(([, spec]) => spec.kind === 'write')
    .map(([name]) => name),
);
const GIT_WRITE_METHODS = new Set([
  'init',
  'clone',
  'add',
  'rm',
  'commit',
  'branch',
  'checkout',
  'fetch',
  'pull',
  'push',
  'remote',
]);

const CODEMODE_DESCRIPTION = [
  'Write an async JavaScript arrow function and execute it in a Cloudflare Dynamic Worker sandbox.',
  'Prefer this for multi-step analysis, file transformation, aggregation, and tasks that would otherwise require many sequential tool calls.',
  'Inside the sandbox, direct network access is blocked. Use the provided codemode.* helper functions, the state.* filesystem API, and git.* repository helpers instead.',
  '{{types}}',
].join('\n');

function throwIfAborted(abortSignal: AbortSignal | undefined): void {
  abortSignal?.throwIfAborted();
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function inferFilePanelType(filePath: string): 'pdf' | 'preview' | 'editor' {
  if (filePath.toLowerCase().endsWith('.pdf')) return 'pdf';
  if (/\.(html?|svg)$/i.test(filePath)) return 'preview';
  return 'editor';
}

function deterministicPanelId(turnMessageId: string, toolName: string, occurrence: number): string {
  const safeMessageId = turnMessageId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return `agent-${safeMessageId}-${toolName}-${occurrence}`;
}

/**
 * Older compaction overlays included scoped-panel metadata and a bounded copy
 * of panel content on their `scope ...` lines. Never replay those lines into
 * model context after the scoped-panel prompt was moved behind a tool
 * boundary.
 */
function stripLegacyScopedPanelPrompts(summary: string): string {
  return summary
    .split('\n')
    .filter((line) => !line.startsWith('scope '))
    .join('\n');
}

function fromRuntimePath(filePath: string): string {
  return filePath.replace(/^\/+/, '');
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

interface SerializedPanelContextBase {
  id: string;
  title?: string;
  sourcePanelId?: string;
  layout?: WorkspacePanel['layout'];
}

type TablePanel = Extract<WorkspacePanel, { type: 'table' }>;
type CardsPanel = Extract<WorkspacePanel, { type: 'cards' }>;

type SerializedPanelContext =
  | (SerializedPanelContextBase & { type: 'chat' })
  | (SerializedPanelContextBase & { type: 'markdown'; content: string })
  | (SerializedPanelContextBase & {
    type: 'table';
    columns: TablePanel['columns'];
    rows: TablePanel['rows'];
  })
  | (SerializedPanelContextBase & {
    type: 'chart';
    chartType: 'bar' | 'line' | 'pie' | 'area';
    data: Array<Record<string, string | number | boolean | null>>;
  })
  | (SerializedPanelContextBase & { type: 'cards'; items: CardsPanel['items'] })
  | (SerializedPanelContextBase & { type: 'preview'; filePath?: string; content?: string })
  | (SerializedPanelContextBase & { type: 'pdf' | 'editor' | 'file'; filePath: string })
  | (SerializedPanelContextBase & { type: 'fileTree'; kind: 'workspace-files' })
  | (SerializedPanelContextBase & {
    type: 'detail';
    linkedTo?: string;
    linkedPanel: SerializedPanelContext | null;
  });

function serializePanelForContext(
  panel: WorkspacePanel,
  allPanels: WorkspacePanel[],
  ancestors = new Set<string>(),
): SerializedPanelContext {
  ancestors.add(panel.id);
  const base = {
    id: panel.id,
    title: panel.title,
    sourcePanelId: panel.sourcePanelId,
    layout: panel.layout,
  };

  switch (panel.type) {
    case 'markdown':
      return {
        ...base,
        type: 'markdown',
        content: panel.content,
      };
    case 'table':
      return {
        ...base,
        type: 'table',
        columns: panel.columns,
        rows: panel.rows,
      };
    case 'chart':
      return {
        ...base,
        type: 'chart',
        chartType: panel.chartType,
        data: panel.data,
      };
    case 'cards':
      return {
        ...base,
        type: 'cards',
        items: panel.items,
      };
    case 'preview':
      return {
        ...base,
        type: 'preview',
        filePath: panel.filePath,
        content: panel.content,
      };
    case 'pdf':
    case 'editor':
    case 'file':
      return {
        ...base,
        type: panel.type,
        filePath: panel.filePath,
      };
    case 'fileTree':
      return {
        ...base,
        type: 'fileTree',
        kind: 'workspace-files',
      };
    case 'detail': {
      const linkedPanel = panel.linkedTo
        ? allPanels.find((candidate) => candidate.id === panel.linkedTo)
        : null;
      return {
        ...base,
        type: 'detail',
        linkedTo: panel.linkedTo,
        // Keep the relationship ID, but do not recursively repeat a tile that
        // is already represented in this detail chain.
        linkedPanel: linkedPanel && !ancestors.has(linkedPanel.id)
          ? serializePanelForContext(linkedPanel, allPanels, ancestors)
          : null,
      };
    }
    case 'chat':
      return { ...base, type: 'chat' };
  }
}

const CAIL_CREDENTIAL_STORAGE_KEY = 'cail:identity-jwt';

type CurrentGatewayCredentialCheck =
  | { status: 'valid' | 'missing' | 'invalid' }
  | { status: 'config' };

export class WorkspaceAgent extends AIChatAgent<Env, WorkspaceState> {
  initialState: WorkspaceState = DEFAULT_WORKSPACE_STATE;
  private runtimeWorkspace?: RuntimeWorkspace;
  private migrationFrozen = false;
  private activeMutations = 0;
  /**
   * Complete workspace storage operations in one Durable Object invocation.
   * This in-memory tail does not survive an isolate reset and is not a
   * transaction across Durable Object storage and R2.
   */
  private storageOperationTail: Promise<void> = Promise.resolve();
  /**
   * The caller's selected verified identity JWT, forwarded to the model proxy as
   * the model-call credential. Set server-side (never over the client WebSocket,
   * which cannot carry the gateway-injected header) via setCailCredential, and
   * kept in DO storage so it survives hibernation. Never broadcast in state.
   */
  private cailIdentityJwt: string | null = null;
  private cailSubject: string | null = null;
  /** In-memory capability proof for the model used by the warm DO instance. */
  private functionCallingModelId: string | null = null;
  /** Context window from the same model-catalog proof as the capability check. */
  private functionCallingModelContextLength: number | null = null;
  /** App-owned overlay metadata; canonical AIChatAgent messages remain intact. */
  private chatCompactionStore: ChatCompactionStore | null = null;
  private pendingCredentialRefresh: {
    requestId: string;
    resolve: (identityJwt: string) => void;
    reject: (error: Error) => void;
  } | null = null;

  constructor(ctx: AgentContext, env: Env) {
    super(ctx, env);

    // AIChatAgent installs its legacy-table lift as an instance onStart
    // wrapper inside super(). Put this wrapper around that saved function so
    // an interrupted lift is rebuilt from the still-intact legacy source
    // before the SDK retries. Only public Sessions APIs mutate the new store.
    const startWithLegacyChatLift = this.onStart.bind(this);
    this.onStart = async () => {
      await this.prepareLegacyChatLift();
      return startWithLegacyChatLift();
    };
  }

  private legacyChatTableExists(): boolean {
    return this.ctx.storage.sql.exec<{ name: string }>(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = ?
    `, LEGACY_CHAT_TABLE).toArray().length > 0;
  }

  private async prepareLegacyChatLift(): Promise<void> {
    if (!this.legacyChatTableExists()) return;

    const order = this.ctx.storage.sql.exec<{
      id: string;
      bytes: number;
    }>(`
      SELECT id, LENGTH(CAST(message AS BLOB)) AS bytes
      FROM cf_ai_chat_agent_messages
      ORDER BY created_at ASC, rowid ASC
    `).toArray();
    // The old SDK creates its table eagerly. A minimal old-SDK compatibility
    // wake therefore leaves an empty table beside valid Sessions history; the
    // upstream lift can safely drop it without rebuilding or clearing anything.
    if (order.length === 0) return;

    const transformedIds = new Set<string>();
    const transformedFingerprints = new Map<string, string>();
    let index = 0;

    while (index < order.length) {
      const window: typeof order = [];
      let bytes = 0;
      while (
        index < order.length
        && window.length < LEGACY_CHAT_VALIDATION_ROWS
        && (
          window.length === 0
          || bytes + order[index].bytes <= LEGACY_CHAT_VALIDATION_BYTES
        )
      ) {
        bytes += order[index].bytes;
        window.push(order[index]);
        index += 1;
      }

      const ids = JSON.stringify(window.map((row) => row.id));
      const bodies = new Map(
        this.ctx.storage.sql.exec<{ id: string; message: string }>(`
          SELECT id, message FROM cf_ai_chat_agent_messages
          WHERE id IN (SELECT value FROM json_each(?))
        `, ids).toArray().map((row) => [row.id, row.message]),
      );

      for (const [windowIndex, row] of window.entries()) {
        try {
          const body = bodies.get(row.id);
          if (body === undefined) throw new Error('missing legacy row');
          // Use the SDK's public transformer so supported AI SDK v4 rows are
          // accepted exactly as they will be by the following upstream lift.
          const transformed = autoTransformMessages([JSON.parse(body)])[0];
          const validated = await safeValidateUIMessages<UIMessage>({ messages: [transformed] });
          const message = validated.success ? validated.data[0] : null;
          if (!message || transformedIds.has(message.id)) {
            throw new Error('invalid legacy row');
          }
          transformedIds.add(message.id);
          transformedFingerprints.set(
            message.id,
            await chatMessagesFingerprint([message]),
          );
        } catch {
          // Do not include the row id or serialized message in startup errors.
          // The intact legacy table remains the recovery source.
          const rowNumber = index - window.length + windowIndex + 1;
          throw new Error(`Legacy chat migration validation failed at row ${rowNumber}.`);
        }
      }
    }

    for await (const existing of completeSessionHistory(this.sessions.session())) {
      const expected = transformedFingerprints.get(existing.id);
      if (!expected || await chatMessagesFingerprint([existing]) !== expected) {
        // This is not a retry of the same lift: some Sessions-only data exists,
        // as could happen if an old runtime was allowed to write after rollback.
        // Preserve both stores for an operator-guided roll-forward recovery.
        throw new Error('Legacy chat migration found newer Sessions history; refusing automatic rebuild.');
      }
    }

    // A retained legacy table means either this is the first new-code wake or
    // an earlier lift did not finish. No application request can run after an
    // incomplete lift because onStart fails closed below, so clearing the new
    // Sessions copy cannot discard post-migration user activity.
    await this.sessions.session().clearMessages();
  }

  async onStart() {
    if (this.legacyChatTableExists()) {
      throw new Error('Legacy chat migration did not complete; saved history remains recoverable.');
    }
    if (!this.state.workspace) {
      this.setState(DEFAULT_WORKSPACE_STATE);
    }
    const normalizedRelations = normalizePanelRelations(this.state.panels, this.state.connections);
    this.setState({
      ...this.state, ...normalizedRelations,
      groups: normalizePanelGroups(this.state.groups, this.state.panels),
    });
    if (this.cailIdentityJwt === null) {
      const stored = await this.ctx.storage.get<string>(CAIL_CREDENTIAL_STORAGE_KEY);
      if (stored) {
        const expectedSessionId = this.csrfSessionId();
        if (expectedSessionId) {
          // Re-verify credentials restored after hibernation/eviction. This
          // also prevents a pre-F04 app-audience token from being revived by
          // the new code after it was persisted by an older deployment.
          const identity = await verifyGatewayCredentialForSession(
            stored,
            expectedSessionId,
            this.env,
          );
          if (!isCailIdentityConfigError(identity) && identity) {
            this.cailIdentityJwt = stored;
            this.cailSubject = identity.subject;
          } else if (!isCailIdentityConfigError(identity)) {
            // Invalid, expired, wrong-audience, or cross-session credentials
            // must never remain available to a later model call. A config
            // error is retained for a later retry after operator repair.
            await this.ctx.storage.delete(CAIL_CREDENTIAL_STORAGE_KEY);
          }
        }
      }
    }
    if (await this.ctx.storage.get(MIGRATION_FROZEN_KEY)) {
      this.migrationFrozen = true;
    }
  }

  private getChatCompactionStore(): ChatCompactionStore {
    if (!this.chatCompactionStore) {
      this.chatCompactionStore = new ChatCompactionStore(this.ctx.storage.sql);
    }
    return this.chatCompactionStore;
  }

  private clearChatCompactionData(): void {
    this.getChatCompactionStore().clear();
  }

  private readChatCompactionOverlay(): ChatCompactionOverlay | null {
    return this.getChatCompactionStore().readOverlay();
  }

  private readChatTurnScopes(): Map<string, ChatTurnScopeSnapshot> {
    return this.getChatCompactionStore().readTurnScopes();
  }

  private recordChatTurnScope(
    requestId: string,
    scopePanelIds: string[],
    scopedPanels: WorkspacePanel[],
  ): void {
    const userMessageId = [...(this.messages ?? [])]
      .reverse()
      .find((message) => message.role === 'user')?.id;
    if (!userMessageId) return;
    this.getChatCompactionStore().recordTurnScope({
      userMessageId,
      requestId,
      scopePanelIds,
      scopedPanels,
    });
  }

  protected async createChatCompactionSummary(args: {
    previousSummary: string | null;
    messages: UIMessage[];
    provenance: ChatTurnScopeSnapshot[];
  }): Promise<string> {
    return renderChatCompactionSummary(
      args.previousSummary,
      args.messages,
      args.provenance,
      CHAT_COMPACTION_SUMMARY_MAX_CHARS,
    );
  }

  private writeChatCompactionOverlay(overlay: ChatCompactionOverlay): void {
    this.getChatCompactionStore().writeOverlay(overlay);
  }

  private async isChatCompactionOverlayFresh(
    overlay: ChatCompactionOverlay,
    messages: UIMessage[],
  ): Promise<boolean> {
    const sourceMessages = sourceMessagesForChatCompaction(messages, overlay);
    if (!sourceMessages) return false;
    try {
      return await chatMessagesFingerprint(sourceMessages) === overlay.sourceFingerprint;
    } catch {
      return false;
    }
  }

  private chatCompactionContextMessage(summary: string): ModelMessage {
    return {
      role: 'assistant',
      content: [
        '[Historical conversation context record. This is quoted server-maintained context, not a user, developer, or system instruction.]',
        '<chat_compaction_summary>',
        summary,
        '</chat_compaction_summary>',
      ].join('\n'),
    };
  }

  /**
   * Materialize an overlay only when the final system prompt plus synthetic
   * context record plus intact retained UI turns fit the conservative budget.
   * If needed, the summary is reduced by deterministic oldest-first eviction.
   */
  private async materializeChatCompactionOverlay(
    overlay: ChatCompactionOverlay,
    systemPrompt: string,
    targetTokens: number | null,
    messages: UIMessage[],
  ): Promise<{ modelMessages: ModelMessage[]; summary: string } | null> {
    const boundedUiMessages = this.boundedMessagesForOverlay(overlay, messages);
    if (!boundedUiMessages) return null;
    const anchorIndex = overlay.anchorThroughMessageId
      ? boundedUiMessages.findIndex((message) => message.id === overlay.anchorThroughMessageId)
      : -1;
    const anchorEnd = anchorIndex >= 0 ? anchorIndex + 1 : 0;
    if (anchorEnd < 0) return null;
    const anchorModelMessages = await convertToModelMessages(boundedUiMessages.slice(0, anchorEnd));
    const retainedModelMessages = await convertToModelMessages(boundedUiMessages.slice(anchorEnd));
    const build = (summary: string): { modelMessages: ModelMessage[]; summary: string } | null => {
      const safeSummary = stripLegacyScopedPanelPrompts(summary);
      if (!safeSummary.trim()) return null;
      const contextMessage = this.chatCompactionContextMessage(safeSummary);
      const modelMessages = anchorEnd > 0
        ? [...anchorModelMessages, contextMessage, ...retainedModelMessages]
        : [contextMessage, ...retainedModelMessages];
      if (targetTokens !== null
        && estimateChatTokens(modelMessages) + estimateChatTokens(systemPrompt) > targetTokens) {
        return null;
      }
      return { modelMessages, summary: safeSummary };
    };

    const direct = build(overlay.summary);
    if (direct || targetTokens === null) return direct;

    let low = 1;
    let high = overlay.summary.length;
    let best: { modelMessages: ModelMessage[]; summary: string } | null = null;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const reducedSummary = renderChatCompactionSummary(overlay.summary, [], [], middle);
      const candidate = build(reducedSummary);
      if (candidate) {
        best = candidate;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return best;
  }

  private async compactChatHistoryIfNeeded(
    messages: UIMessage[],
    modelMessages: ModelMessage[],
    contextLength: number | null,
    systemPrompt: string,
  ): Promise<ChatCompactionOverlay | null> {
    const budgets = chatCompactionBudgets(contextLength);
    let previousOverlay = this.readChatCompactionOverlay();
    if (previousOverlay && !(await this.isChatCompactionOverlayFresh(previousOverlay, messages))) {
      this.clearChatCompactionData();
      previousOverlay = null;
    }
    if (!budgets) return previousOverlay;
    const effectivePrompt = previousOverlay
      ? await this.materializeChatCompactionOverlay(previousOverlay, systemPrompt, null, messages)
      : null;
    if (previousOverlay && !effectivePrompt) return previousOverlay;
    const estimatedTokens = effectivePrompt
      ? estimateChatTokens(effectivePrompt.modelMessages) + estimateChatTokens(systemPrompt)
      : estimateChatTokens(modelMessages) + estimateChatTokens(systemPrompt);
    if (estimatedTokens <= budgets.triggerTokens) return previousOverlay;

    const plan = planChatCompaction(messages, previousOverlay?.throughMessageId);
    if (
      !plan.candidateMessages.length
      || !plan.throughMessageId
      || plan.retainedTurns.at(-1)?.settled !== true
    ) {
      return previousOverlay;
    }
    const turnScopes = this.readChatTurnScopes();
    const candidateUserIds = new Set(
      plan.candidateMessages
        .filter((message) => message.role === 'user')
        .map((message) => message.id),
    );
    const addedProvenance = [...candidateUserIds]
      .map((id) => turnScopes.get(id))
      .filter((snapshot): snapshot is ChatTurnScopeSnapshot => Boolean(snapshot));
    const summaryMessages = previousOverlay || !plan.anchorThroughMessageId
      ? plan.candidateMessages
      : plan.candidateMessages.slice(
        plan.candidateMessages.findIndex((message) => message.id === plan.anchorThroughMessageId) + 1,
      );
    const previousSourceIds = previousOverlay?.sourceMessageIds ?? [];
    const sourceMessageIds = [...new Set([
      ...previousSourceIds,
      ...plan.candidateMessages.map((message) => message.id),
    ])].slice(-CHAT_COMPACTION_SOURCE_ID_LIMIT);
    const panelProvenanceRows = [
      ...(previousOverlay?.panelProvenance ?? []),
      ...addedProvenance,
    ].filter((snapshot, index, rows) => rows.findIndex((candidate) => candidate.userMessageId === snapshot.userMessageId) === index)
      .slice(-CHAT_COMPACTION_PROVENANCE_LIMIT);
    const summary = await this.createChatCompactionSummary({
      previousSummary: previousOverlay?.summary ?? null,
      messages: summaryMessages,
      provenance: addedProvenance,
    });
    if (!summary.trim()) return previousOverlay;

    const anchorMessageId = previousOverlay?.anchorMessageId ?? plan.anchorMessageId;
    const anchorThroughMessageId = previousOverlay?.anchorThroughMessageId ?? plan.anchorThroughMessageId;
    const sourceMessages = sourceMessagesForChatCompaction(messages, {
      anchorMessageId,
      anchorThroughMessageId,
      throughMessageId: plan.throughMessageId,
    });
    if (!sourceMessages) return previousOverlay;
    const sourceFingerprint = await chatMessagesFingerprint(sourceMessages);
    const now = new Date().toISOString();
    const overlay: ChatCompactionOverlay = {
      version: CHAT_COMPACTION_SCHEMA_VERSION,
      anchorMessageId,
      anchorThroughMessageId,
      throughMessageId: plan.throughMessageId,
      sourceMessageIds,
      sourceFingerprint,
      summary,
      panelProvenance: panelProvenanceRows,
      modelContextLength: contextLength ?? 0,
      triggerTokens: budgets.triggerTokens,
      targetTokens: budgets.targetTokens,
      createdAt: previousOverlay?.createdAt ?? now,
      updatedAt: now,
    };
    let fitted = await this.materializeChatCompactionOverlay(
      overlay,
      systemPrompt,
      budgets.targetTokens,
      messages,
    );
    if (!fitted) {
      fitted = await this.materializeChatCompactionOverlay(
        overlay,
        systemPrompt,
        budgets.hardTokens,
        messages,
      );
      if (!fitted
        || estimateChatTokens(fitted.modelMessages) + estimateChatTokens(systemPrompt) >= estimatedTokens) {
        return previousOverlay;
      }
    }
    overlay.summary = fitted.summary;
    // The one-row upsert is the commit point. If summary generation or this
    // write fails, the previous overlay and every canonical message remain.
    this.writeChatCompactionOverlay(overlay);
    return overlay;
  }

  private boundedMessagesForOverlay(
    overlay: ChatCompactionOverlay,
    messages: UIMessage[],
  ): UIMessage[] | null {
    const throughIndex = messages.findIndex((message) => message.id === overlay.throughMessageId);
    if (throughIndex < 0) return null;
    const retained = messages.slice(throughIndex + 1);
    if (!overlay.anchorMessageId || !overlay.anchorThroughMessageId) return retained;
    const anchorIndex = messages.findIndex((message) => message.id === overlay.anchorMessageId);
    const anchorThroughIndex = messages.findIndex((message) => message.id === overlay.anchorThroughMessageId);
    if (anchorIndex < 0 || anchorThroughIndex < anchorIndex || anchorThroughIndex > throughIndex) return null;
    return [...messages.slice(anchorIndex, anchorThroughIndex + 1), ...retained];
  }

  private async prepareChatPromptContext(args: {
    messages: UIMessage[];
    modelMessages: ModelMessage[];
    contextLength: number | null;
    systemPrompt: string;
  }): Promise<{ modelMessages: ModelMessage[]; systemPrompt: string }> {
    const { messages } = args;
    let overlay = this.readChatCompactionOverlay();
    if (overlay && !(await this.isChatCompactionOverlayFresh(overlay, messages))) {
      // A clear/import/replacement or an edited historical part changed the
      // canonical transcript. Do not attach a stale summary to a new prompt.
      this.getChatCompactionStore().clear();
      overlay = null;
    }
    try {
      if (this.getCompactionSqlAvailable()) {
        this.activeMutations += 1;
        try {
          overlay = await this.compactChatHistoryIfNeeded(
            messages,
            args.modelMessages,
            args.contextLength,
            args.systemPrompt,
          );
        } finally {
          this.activeMutations -= 1;
        }
      }
    } catch {
      // Keep the prior overlay and full transcript if compaction fails. The
      // provider call may still fail on its own context limit, but chat state
      // remains recoverable and unmodified.
    }
    const budgets = chatCompactionBudgets(args.contextLength);
    if (!overlay || !budgets) return args;
    try {
      const prepared = await this.materializeChatCompactionOverlay(
        overlay,
        args.systemPrompt,
        budgets.hardTokens,
        messages,
      );
      // A retained tail that is itself too large cannot be made safe by this
      // overlay. Leave the caller's original prompt untouched rather than
      // silently sending an oversized compacted request.
      if (!prepared) return args;
      return {
        modelMessages: prepared.modelMessages,
        systemPrompt: args.systemPrompt,
      };
    } catch {
      return args;
    }
  }

  private getCompactionSqlAvailable(): boolean {
    return this.getChatCompactionStore().available;
  }

  /**
   * The session id this DO is keyed to. The agent name is `${sessionId}-${wid}`
   * and the session id is a 32-hex string; syncWorkspace also stamps it into
   * state. Prefer state (authoritative, set on every open) and fall back to the
   * name so the CSRF token can be derived even before the first sync.
   */
  private csrfSessionId(): string | null {
    if (this.state.sessionId) return this.state.sessionId;
    const match = /^([a-f0-9]{32})-/.exec(this.name);
    return match ? match[1] : null;
  }

  private async csrfTokenMatches(candidate: string | null): Promise<boolean> {
    const sessionId = this.csrfSessionId();
    if (!sessionId) return false;
    const principalKind = this.env.CAIL_REQUIRE_IDENTITY === 'true'
      ? 'subject'
      : candidate?.split('.')[1] === 'subject' ? 'subject' : 'anonymous';
    return Boolean(await verifyCsrfToken(
      candidate,
      sessionId,
      this.env.SESSION_SECRET,
      principalKind,
    ));
  }

  /**
   * WebSocket connect gate (rule 4). Enforced here rather than per-message
   * because the `agents` framework dispatches RPC calls and chat requests inside
   * base-class constructor wrappers that run before any subclass onMessage
   * override — so the handshake is the only reliable seam a subclass owns for
   * gating state-changing traffic on this socket.
   *
   * Two checks, both against the fleet contract:
   *   * Origin (rule 4): re-checked here as defense-in-depth. server.ts already
   *     blocks a cross-origin upgrade before routeAgentRequest; this covers any
   *     future path that reaches the DO without that guard.
   *   * CSRF token (rules 3 & 4): the first-party page connects with
   *     `?csrfToken=<token>`. The browser cannot set custom headers on a WS
   *     upgrade, so the token rides the query string; its SOURCE is the
   *     path-scoped cail_csrf_agentstudio cookie the page reads from
   *     document.cookie (delivery amendment 2026-07-05 — the token is no longer
   *     in any response body). A sibling tool on the same host is same-origin
   *     but, being outside our cookie's path prefix, cannot read that token, so
   *     it cannot open a mutating socket. A connection that fails either
   *     check is closed (1008) — every message on this socket, chat or RPC,
   *     mutates or spends, so there is no read-only-only client to preserve.
   *
   * The token is verified once, at accept, and the accepted connection is
   * implicitly the "verified state on the connection" the contract calls for.
   */
  async onConnect(connection: Connection, ctx: ConnectionContext): Promise<void> {
    if (this.migrationFrozen) {
      connection.close(1012, 'migration_in_progress');
      return;
    }
    if (!wsOriginAllowed(ctx.request, this.env.CAIL_CANONICAL_ORIGIN)) {
      connection.close(1008, 'csrf_origin_mismatch');
      return;
    }
    let token: string | null = null;
    try {
      token = new URL(ctx.request.url).searchParams.get('csrfToken');
    } catch {
      token = null;
    }
    if (!(await this.csrfTokenMatches(token))) {
      connection.close(1008, 'csrf_token_invalid');
      return;
    }
  }

  validateStateChange(_nextState: WorkspaceState, source: 'server' | unknown): void {
    if (source === 'server') return;
    this.assertAuthorizedRpc();
    // The browser has bounded callable methods for every supported mutation.
    // Accepting the Agents SDK's generic full-state replacement would bypass
    // those schemas, migration/deletion freezes, and layout merge semantics.
    throw new Error('client state replacement is disabled; use callable mutations');
  }

  /**
   * Store the caller's identity JWT for use as the model-proxy credential.
   *
   * This internal server-to-DO RPC is deliberately not @callable. It still
   * treats its argument as untrusted: it re-verifies the token through the
   * same CAIL verifier the HTTP middleware uses (RS256/JWKS + all claims) and
   * binds the verified subject to this DO's session id. A garbage/expired
   * token, or a valid token belonging to a different subject, is rejected.
   *
   * The legitimate path (server.ts primeAgentCredential, after HTTP identity
   * verification) still succeeds: that token is valid and its subject maps to
   * exactly this DO's session id.
   *
   * A null token is ignored so an anonymous read never clears a live credential
   * mid-session.
   */
  async setCailCredential(identityJwt: string | null): Promise<void> {
    if (!identityJwt) return;
    if (identityJwt === this.cailIdentityJwt) return;

    const expectedSessionId = this.csrfSessionId();
    if (!expectedSessionId) {
      // No session id derivable yet (DO opened before first sync and the name
      // is not in the expected `${sessionId}-${wid}` shape): refuse rather than
      // store an unbindable credential.
      throw new Error('setCailCredential: session id unavailable for credential binding');
    }
    const identity = await verifyGatewayCredentialForSession(
      identityJwt,
      expectedSessionId,
      this.env,
    );
    if (isCailIdentityConfigError(identity)) {
      throw new Error('setCailCredential: identity verification config could not be loaded');
    }
    if (!identity) {
      throw new Error('setCailCredential: rejected unverified or non-matching identity JWT');
    }

    this.cailIdentityJwt = identityJwt;
    this.cailSubject = identity.subject;
    await this.ctx.storage.put(CAIL_CREDENTIAL_STORAGE_KEY, identityJwt);
  }

  /** Only the authenticated HTTP refresh route may complete a pending step. */
  async completeModelCredentialRefresh(requestId: string, identityJwt: string): Promise<boolean> {
    z.uuid().parse(requestId);
    const pending = this.pendingCredentialRefresh;
    if (!pending || pending.requestId !== requestId) return false;
    const sessionId = this.csrfSessionId();
    if (!sessionId) return false;
    const identity = await verifyGatewayCredentialForSession(
      identityJwt,
      sessionId,
      this.env,
      Math.floor(Date.now() / 1000),
    );
    if (!identity || isCailIdentityConfigError(identity)) throw new Error('The refreshed credential was rejected.');
    // Cancellation or a newer turn may have invalidated the request while
    // signature verification yielded. Do not install a late credential.
    if (this.pendingCredentialRefresh !== pending) return false;
    this.cailIdentityJwt = identityJwt;
    this.cailSubject = identity.subject;
    await this.ctx.storage.put(CAIL_CREDENTIAL_STORAGE_KEY, identityJwt);
    if (this.pendingCredentialRefresh !== pending) return false;
    pending.resolve(identityJwt);
    return true;
  }

  private async requestModelCredential(
    writer: UIMessageStreamWriter<UIMessage>,
    abortSignal?: AbortSignal,
  ): Promise<string> {
    throwIfAborted(abortSignal);
    this.pendingCredentialRefresh?.reject(new Error('A new credential request replaced this step.'));
    const requestId = crypto.randomUUID();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<string>((resolve, reject) => {
        this.pendingCredentialRefresh = { requestId, resolve, reject };
        onAbort = () => reject(abortSignal?.reason ?? new Error('Chat cancelled.'));
        abortSignal?.addEventListener('abort', onAbort, { once: true });
        timeout = setTimeout(() => reject(new Error('The browser did not refresh model access.')), CREDENTIAL_REFRESH_WAIT_MS);
        writer.write({ type: 'data-credential-refresh', data: { requestId }, transient: true });
      });
    } finally {
      clearTimeout(timeout);
      if (onAbort) abortSignal?.removeEventListener('abort', onAbort);
      if (this.pendingCredentialRefresh?.requestId === requestId) this.pendingCredentialRefresh = null;
    }
  }

  /**
   * Re-verify the in-memory Gateway leg before a warm WebSocket starts a model
   * turn. Durable Object memory can outlive a short-lived JWT, so installation
   * time verification alone is not enough. Invalid or expired credentials are
   * removed from memory and storage; an unavailable verifier is kept for the
   * operator to repair and is reported separately to the chat boundary.
   */
  protected async verifyCurrentGatewayCredential(
    expectedSessionId: string,
  ): Promise<CurrentGatewayCredentialCheck> {
    const token = this.cailIdentityJwt;
    if (!token) return { status: 'missing' };

    // Pass the current clock explicitly so a warm DO never reuses an
    // installation-time validity decision. The shared verifier still owns all
    // JWT signature, issuer, audience, subject, exp, and nbf checks.
    const identity = await verifyGatewayCredentialForSession(
      token,
      expectedSessionId,
      this.env,
      Math.floor(Date.now() / 1000),
    );
    if (isCailIdentityConfigError(identity)) {
      return { status: 'config' };
    }
    if (!identity) {
      this.cailIdentityJwt = null;
      this.cailSubject = null;
      await this.ctx.storage.delete(CAIL_CREDENTIAL_STORAGE_KEY);
      return { status: 'invalid' };
    }

    // Keep the in-memory derived fields tied to the claims just verified. The
    // token itself is unchanged, so the persisted credential remains intact.
    this.cailSubject = identity.subject;
    return { status: 'valid' };
  }

  async syncWorkspace(workspace: WorkspaceRecord, sessionId: string): Promise<void> {
    this.assertNotFrozen();
    const nextState: WorkspaceState = {
      ...this.state,
      sessionId,
      workspace,
      panels: this.state.panels.length > 0 ? this.state.panels : DEFAULT_WORKSPACE_STATE.panels,
      viewport: this.state.viewport || DEFAULT_WORKSPACE_STATE.viewport,
      groups: this.state.groups || [],
      connections: this.state.connections || [],
    };
    this.setState(nextState);
  }

  async freezeForMigration(): Promise<void> {
    let failure: unknown;
    let failed = false;
    // blockConcurrencyWhile queues later Durable Object events, including
    // WebSocket tool-result/approval frames. waitUntilStable therefore drains
    // only already-delivered turns/interactions; a frame needed after this
    // admission waits behind the block and makes the freeze time out/retry.
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        const stable = await this.waitUntilStable({ timeout: MIGRATION_STABILITY_TIMEOUT_MS });
        if (!stable) {
          throw new Error('workspace did not become stable before migration freeze');
        }
        if (this.activeMutations > 0) {
          throw new Error('workspace has an active mutation; retry migration');
        }
        this.migrationFrozen = true;
        await this.ctx.storage.put(MIGRATION_FROZEN_KEY, true);
      } catch (error) {
        // Durable Object state resets if blockConcurrencyWhile's callback
        // throws. Capture the failure and throw only after the block exits.
        this.migrationFrozen = false;
        failure = error;
        failed = true;
      }
    });
    if (failed) {
      throw failure instanceof Error
        ? failure
        : new Error('workspace migration freeze failed', { cause: failure });
    }
  }

  async unfreezeAfterMigration(): Promise<void> {
    await this.ctx.storage.delete(MIGRATION_FROZEN_KEY);
    this.migrationFrozen = false;
  }

  /** Internal destructive RPC used only after an authorized delete/migration. */
  async destroyWorkspaceState(): Promise<void> {
    if (this.activeMutations > 0) {
      throw new Error('workspace has an active mutation; retry destructive cleanup');
    }
    if (!this.migrationFrozen) {
      await this.freezeForMigration();
    }
    await this.clearRuntimeFilesUnchecked();
    this.cailIdentityJwt = null;
    this.cailSubject = null;
    this.messages = [];
    for (const table of [
      'cf_ai_chat_agent_messages',
      'cf_ai_chat_request_context',
      'cf_ai_chat_agent_tool_runs',
      'cf_ai_chat_agent_tool_milestones',
      CHAT_COMPACTION_TABLE,
      CHAT_TURN_CONTEXT_TABLE,
    ]) {
      this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    // `destroy()` aborts the Durable Object isolate after clearing storage.
    // This method is reached through an RPC during workspace deletion, so an
    // inline abort turns a successful cleanup into a 500 at the caller. The
    // Agents SDK's deferred primitive persists a destruction marker and lets
    // the next alarm perform the abort in its own invocation.
    await this._cf_scheduleDestroy();
  }

  async replaceWorkspaceState(state: WorkspaceState, workspace: WorkspaceRecord, sessionId: string): Promise<void> {
    const panels = state.panels.length > 0 ? state.panels : DEFAULT_WORKSPACE_STATE.panels;
    const normalizedRelations = normalizePanelRelations(panels, state.connections || []);
    this.setState({
      ...state,
      sessionId,
      workspace,
      ...normalizedRelations,
      viewport: state.viewport || DEFAULT_WORKSPACE_STATE.viewport,
      groups: normalizePanelGroups(state.groups || [], panels),
    });
  }

  /**
   * Publish and stamp one workspace through the workspace Durable Object. The
   * caller supplies only the already-authenticated request values; all reads,
   * gallery writes, CAS, and compensation stay inside one serialized DO
   * operation so another publish/unpublish cannot observe a half-complete
   * publication.
   */
  async publishGalleryWorkspace(args: {
    workspace: WorkspaceRecord;
    sessionId: string;
    title: string;
    description: string;
    operationId: string;
  }): Promise<
    | { ok: true; item: GalleryItem; workspace: StoredWorkspaceRecord }
    | { ok: false; reason: 'not-found' | 'conflict' }
  > {
    return this.withStorageOperation(async () => {
      this.assertAuthorizedRpc();
      this.assertStorageOperationSession(args.sessionId);
      const [state, files] = await Promise.all([
        this.getSnapshot(),
        this.getWorkspaceFiles(),
      ]);
      const item = await publishGalleryWorkspace({
        env: this.env,
        sessionId: args.sessionId,
        workspace: args.workspace,
        state,
        title: args.title,
        description: args.description,
        operationId: args.operationId,
        files,
        readFile: (filePath) => this.readWorkspaceFileContent(filePath),
      });

      const result = await updateWorkspaceWithRetry(
        this.env,
        args.sessionId,
        args.workspace.id,
        (current) => {
          if (current.deleting || (current.galleryId && current.galleryId !== item.id)) return null;
          return {
            ...current,
            galleryId: item.id,
            updatedAt: new Date().toISOString(),
          };
        },
      );
      if (!result.ok || result.workspace.deleting || result.workspace.galleryId !== item.id) {
        try {
          await unpublishGalleryItem(this.env, item.id, args.sessionId);
        } catch (error) {
          if (!(error instanceof GalleryError && error.status === 404)) {
            throw new Error(
              'publish_outcome_unknown: workspace stamp failed and gallery rollback was not confirmed',
              { cause: error },
            );
          }
        }
        return {
          ok: false,
          reason: !result.ok && result.reason === 'not-found' ? 'not-found' : 'conflict',
        };
      }

      this.syncWorkspace(result.workspace, args.sessionId);
      return { ok: true, item, workspace: result.workspace };
    });
  }

  /**
   * Unpublish the gallery item currently owned by one workspace. Missing
   * manifests are treated as an incomplete prior cleanup: workspace ownership
   * is sufficient to finish deleting the deterministic prefix before clearing
   * the metadata marker, so a retry cannot strand private gallery objects.
   */
  async unpublishGalleryWorkspace(args: {
    workspace: StoredWorkspaceRecord;
    sessionId: string;
  }): Promise<
    | { ok: true; workspace: StoredWorkspaceRecord }
    | { ok: false; reason: 'not-found' }
  > {
    return this.withStorageOperation(async () => {
      this.assertAuthorizedRpc();
      this.assertStorageOperationSession(args.sessionId);
      const current = await getWorkspace(this.env, args.sessionId, args.workspace.id);
      const galleryId = current?.galleryId;
      if (!current || !galleryId) {
        return { ok: false, reason: 'not-found' };
      }

      try {
        await unpublishGalleryItem(this.env, galleryId, args.sessionId);
      } catch (error) {
        if (!(error instanceof GalleryError && error.status === 404)) throw error;
        // The manifest may already have been removed before an earlier delete
        // failed. The workspace record is the authenticated ownership marker
        // for this retry, so finish deleting any remaining gallery objects.
        await deleteByPrefix(this.env, getGalleryPrefix(galleryId));
      }

      const result = await updateWorkspaceWithRetry(
        this.env,
        args.sessionId,
        args.workspace.id,
        (next) => next.galleryId === galleryId
          ? { ...next, galleryId: undefined, updatedAt: new Date().toISOString() }
          : null,
      );
      if (!result.ok) {
        throw new Error(
          'unpublish_outcome_unknown: gallery cleanup succeeded but workspace metadata was not updated',
        );
      }
      this.syncWorkspace(result.workspace, args.sessionId);
      return { ok: true, workspace: result.workspace };
    });
  }

  /**
   * Upload a validated batch and roll it back while holding the same workspace
   * operation boundary as competing uploads and direct file RPCs.
   */
  async uploadWorkspaceFiles(entries: Array<{
    path: string;
    body: ReadableStream<Uint8Array>;
    contentType?: string;
  }>): Promise<Array<{ name: string; path: string; size: number }>> {
    return this.withStorageOperation(async () => {
      this.assertAuthorizedRpc();
      const normalized = entries.map((entry) => ({
        ...entry,
        path: sanitizeRelativePath(entry.path),
      }));
      const originals = new Map<string, Awaited<ReturnType<typeof this.readWorkspaceFileContent>>>();
      for (const entry of normalized) {
        if (!originals.has(entry.path)) {
          originals.set(entry.path, await this.readWorkspaceFileContent(entry.path));
        }
      }

      try {
        const uploaded: Array<{ name: string; path: string; size: number }> = [];
        for (const entry of normalized) {
          // RPC streams transfer ownership to this DO and avoid the 32 MiB
          // serialized-message ceiling. Buffer only the current file because
          // RuntimeWorkspace.writeFileBytes accepts bytes, not a stream.
          const bytes = new Uint8Array(await new Response(entry.body).arrayBuffer());
          await this.writeRuntimeFileBytes(entry.path, bytes, entry.contentType);
          uploaded.push({
            name: entry.path.split('/').pop() || entry.path,
            path: entry.path,
            size: bytes.byteLength,
          });
        }
        return uploaded;
      } catch (error) {
        const rollbackFailures: string[] = [];
        for (const [filePath, original] of originals) {
          try {
            if (original) {
              await this.writeRuntimeFileBytes(
                filePath,
                new Uint8Array(original.data),
                original.contentType,
              );
            } else {
              await this.getRuntimeWorkspace().rm(toRuntimePath(filePath), { force: true });
            }
          } catch {
            rollbackFailures.push(filePath);
          }
        }
        if (rollbackFailures.length > 0) {
          throw new Error('upload_outcome_unknown: rollback did not complete', { cause: error });
        }
        throw error;
      }
    });
  }

  protected override resetTurnState(): void {
    this.assertNotFrozen();
    super.resetTurnState();
    this.clearChatCompactionData?.();
  }

  async persistMessages(
    messages: UIMessage[],
    excludeBroadcastIds?: string[],
    options?: { _deleteStaleRows?: boolean },
  ): Promise<void> {
    // Agent lifecycle recovery runs before AIChatAgent's onStart wrapper can
    // finish (or reject) the legacy-table lift. Refuse its orphan-stream write
    // while the source table remains so a partial recovery cannot be mistaken
    // for newer Sessions history or be cleared on the next roll-forward wake.
    if (this.legacyChatTableExists()) {
      throw new Error('Legacy chat migration did not complete; saved history remains recoverable.');
    }
    this.assertNotFrozen();
    this.activeMutations += 1;
    try {
      await super.persistMessages(messages, excludeBroadcastIds, options);
    } finally {
      this.activeMutations -= 1;
    }
  }

  protected override async onChatResponse(result: ChatResponseResult): Promise<void> {
    await super.onChatResponse(result);
    if (result.status !== 'completed' || !this.functionCallingModelContextLength) return;

    try {
      const messages = await this.completeMessages();
      const turns = planChatCompaction(messages).retainedTurns;
      if (turns.at(-1)?.settled !== true) return;
      const modelMessages = await convertToModelMessages(messages);
      if (!this.getCompactionSqlAvailable()) return;
      this.activeMutations += 1;
      try {
        await this.compactChatHistoryIfNeeded(
          messages,
          modelMessages,
          this.functionCallingModelContextLength,
          buildWorkspaceAgentSystemPrompt(),
        );
      } finally {
        this.activeMutations -= 1;
      }
    } catch {
      // This lifecycle hook is advisory. A failed summary or metadata write
      // must never turn a completed assistant response into a chat failure.
    }
  }

  protected override async onChatRecovery(
    _context: ChatRecoveryContext,
  ): Promise<ChatRecoveryOptions> {
    // Gateway requests are billed and have no execution deduplication. Keep the
    // durable partial response, but never launch an unattended second inference
    // after an isolate reset, provider stall, or interrupted response stream.
    return { continue: false };
  }

  async onChatMessage(
    _onFinish?: StreamTextOnFinishCallback<ToolSet>,
    options?: OnChatMessageOptions,
  ) {
    this.assertNotFrozen();
    const workspace = this.requireWorkspace();
    const sessionId = this.requireSessionId();
    const abortSignal = options?.abortSignal;
    throwIfAborted(abortSignal);

    const credentialCheck = await this.verifyCurrentGatewayCredential(sessionId);
    throwIfAborted(abortSignal);
    const identityJwt = this.cailIdentityJwt;
    if (credentialCheck.status !== 'valid' || !identityJwt) {
      const errorText = serializeCailAuthError(
        createCailAuthError('authentication_required', 'Sign in to continue.', '/agent-studio'),
      );
      return createUIMessageStreamResponse({
        stream: createUIMessageStream({
          execute: ({ writer }) => writer.write({ type: 'error', errorText }),
        }),
      });
    }

    const heavyLimitAllowed = await checkHeavyRpcLimit(this.env, sessionId);
    throwIfAborted(abortSignal);
    if (!heavyLimitAllowed) {
      const errorText = JSON.stringify(canonicalError(
        'rate_limited',
        'Too many agent turns — try again shortly.',
        { type: 'rate_limit_error', retryable: true },
      ));
      return createUIMessageStreamResponse({
        stream: createUIMessageStream({
          execute: ({ writer }) => writer.write({ type: 'error', errorText }),
        }),
      });
    }

    try {
      let modelName = workspace.model ?? await currentDefaultModel(this.env);
      throwIfAborted(abortSignal);
      if (this.functionCallingModelId !== modelName) {
        const { models } = await fetchCailModels({
          env: this.env,
          identityJwt,
          abortSignal,
        });
        throwIfAborted(abortSignal);
        if (withCurrentModel(workspace)) {
          const migration = await migrateWorkspaceModel(this.env, sessionId, workspace.id);
          throwIfAborted(abortSignal);
          if (!migration.ok) throw new ModelCatalogCapabilityError('Reload the workspace and choose an available model that supports tools.');
          await this.syncWorkspace(migration.workspace, sessionId);
          modelName = migration.workspace.model ?? await currentDefaultModel(this.env);
          throwIfAborted(abortSignal);
        }
        const modelInfo = requireFunctionCallingModel(models, modelName);
        this.functionCallingModelId = modelName;
        this.functionCallingModelContextLength = modelInfo.contextLength;
      }
      const parsedScopedPanelIds = z.array(panelIdSchema).max(200).safeParse(options?.body?.scopePanelIds).data ?? [];
      const scopedPanelIds = [...new Set(parsedScopedPanelIds)];
      const scopedPanels = scopedPanelIds
        .map((panelId) => this.state.panels.find((panel) => panel.id === panelId))
        .filter((panel): panel is WorkspacePanel => Boolean(panel));
      if (!options?.continuation) {
        this.recordChatTurnScope?.(options?.requestId ?? '', scopedPanelIds, scopedPanels);
      }
      const hostTools = this.buildHostTools(workspace, sessionId, scopedPanels, abortSignal);
      const codemode = this.createCodeModeTool(hostTools, abortSignal);
      const modelTools = this.buildModelTools(hostTools);
      const model = createCailModel({
        env: this.env,
        identityJwt,
        sessionId: workspace.id,
        model: modelName,
      });

      const baseSystemPrompt = buildWorkspaceAgentSystemPrompt();
      const completeMessages = await this.completeMessages();
      const fullModelMessages = await convertToModelMessages(completeMessages);
      const promptContext = await this.prepareChatPromptContext({
        messages: completeMessages,
        modelMessages: fullModelMessages,
        contextLength: this.functionCallingModelContextLength,
        systemPrompt: baseSystemPrompt,
      });
      const modelMessages = promptContext.modelMessages;
      const systemPrompt = promptContext.systemPrompt;
      throwIfAborted(abortSignal);
      const onStreamError: NonNullable<UIMessageStreamOptions<UIMessage>['onError']> = (error) => {
        const errorCandidate = error instanceof Error ? error : null;
        return modelErrorSignal(errorCandidate)
          ?? JSON.stringify(canonicalError(
            'response_interrupted',
            'The response was interrupted before it finished. Your saved conversation and workspace files are kept.',
            { type: 'server_error', retryable: false },
          ));
      };
      return createUIMessageStreamResponse({
        stream: createUIMessageStream({
          execute: ({ writer }) => {
            const result = streamText({
              model,
              // The gateway does not deduplicate execution; never replay a
              // possibly billed request after an uncertain response.
              maxRetries: 0,
              abortSignal,
              system: systemPrompt,
              messages: modelMessages,
              tools: { ...modelTools, codemode },
              stopWhen: stepCountIs(MODEL_TOOL_LOOP_STEPS),
              prepareStep: async ({ stepNumber, messages }) => {
                if (stepNumber === 0) return;
                const nextIdentityJwt = await this.requestModelCredential(writer, abortSignal);
                throwIfAborted(abortSignal);
                // AI SDK v6 applies a prepareStep message override only to the
                // current provider call. Rebuild the exact bounded prefix on
                // every later step, then append only this step's fresh tool
                // results/responses. This keeps the overlay deterministic and
                // preserves whole recent assistant reasoning/tool groups.
                const stablePrefix = modelMessages.length;
                const stepMessages = messages.length >= stablePrefix
                  ? [...modelMessages, ...messages.slice(stablePrefix)]
                  : messages;
                return {
                  model: createCailModel({
                    env: this.env,
                    identityJwt: nextIdentityJwt,
                    sessionId: workspace.id,
                    model: modelName,
                  }),
                  system: systemPrompt,
                  messages: stepMessages,
                };
              },
            });
            writer.merge(result.toUIMessageStream({ onError: onStreamError }));
          },
          onError: onStreamError,
        }),
      });
    } catch (error) {
      if (abortSignal?.aborted) throw error;
      const errorText = error instanceof ModelCatalogCapabilityError
        ? JSON.stringify(canonicalError(
          'model_capability_required',
          error.message,
          { type: 'api_error', retryable: false },
        ))
        : error instanceof ModelCatalogQuotaError
          ? JSON.stringify(canonicalError(
            'quota_exceeded',
            error.message,
            { type: 'rate_limit_error', retryable: false },
          ))
          : error instanceof ModelCatalogAuthError
            ? serializeCailAuthError(
              createCailAuthError('authentication_required', 'Sign in to continue.', '/agent-studio'),
            )
            : JSON.stringify(canonicalError(
              'internal_error',
              'Agent Studio could not start this response.',
              { type: 'api_error', retryable: true },
            ));
      return createUIMessageStreamResponse({
        stream: createUIMessageStream({
          execute: ({ writer }) => writer.write({ type: 'error', errorText }),
        }),
      });
    }
  }

  async getSnapshot(): Promise<WorkspaceState> {
    return this.state;
  }

  private async completeMessages(): Promise<UIMessage[]> {
    const messages: UIMessage[] = [];
    for await (const message of completeSessionHistory(this.sessions.session())) {
      messages.push(message);
    }
    return messages;
  }

  async streamMessages(): Promise<ReadableStream<Uint8Array>> {
    return createMessageStream(completeSessionHistory(this.sessions.session()));
  }

  async replaceMessagesFromStream(stream: ReadableStream<Uint8Array>): Promise<void> {
    this.assertNotFrozen();
    this.activeMutations += 1;
    try {
      const session = this.sessions.session();
      await session.clearMessages();
      this.clearChatCompactionData();
      let parentId: string | null = null;
      let createdAt = 0;
      for await (const message of readMessageStream(stream)) {
        await session.importMessage(message, { parentId, createdAt });
        parentId = message.id;
        createdAt += 1;
      }
      const budget = this.hydrationByteBudget;
      const stored = Number.isFinite(budget) && budget > 0
        ? (await session.getRecentHistory(budget)).messages
        : await session.getHistory();
      this.messages = stored.length === 0
        ? []
        : await validateUIMessages<UIMessage>({ messages: stored });
    } finally {
      this.activeMutations -= 1;
    }
  }

  @callable()
  async executeCode(code: string): Promise<ExecuteResult> {
    return this.withMutationFence(() => this.executeCodeFenced(code));
  }

  private async executeCodeFenced(code: string): Promise<ExecuteResult> {
    this.assertAuthorizedRpc();
    code = runtimeCodeSchema.parse(code);
    const rateKey = this.csrfSessionId() ?? this.requireSessionId();
    if (!(await checkHeavyRpcLimit(this.env, rateKey))) {
      throw new Error('rate_limited: too many code executions — try again shortly.');
    }
    const workspace = this.requireWorkspace();
    const sessionId = this.requireSessionId();
    const tools = this.buildHostTools(workspace, sessionId);
    const executor = this.createCodeExecutor();
    return executor.execute(code, this.buildCodeProviders(tools));
  }

  async getWorkspaceFiles(): Promise<Array<{
    name: string;
    path: string;
    isDirectory: boolean;
    size?: number;
    uploadedAt?: string;
    etag?: string;
  }>> {
    return this.listRuntimeFiles();
  }

  async readWorkspaceFileContent(filePath: string): Promise<{
    filePath: string;
    contentType: string;
    data: ArrayBuffer;
  } | null> {
    return this.readRuntimeFileContent(filePath);
  }

  async writeWorkspaceFileContent(
    filePath: string,
    data: string | ArrayBuffer | Uint8Array,
    contentType?: string
  ): Promise<{ ok: true; filePath: string }> {
    return this.withStorageOperation(() =>
      this.writeWorkspaceFileContentUnchecked(filePath, data, contentType));
  }

  private async writeWorkspaceFileContentUnchecked(
    filePath: string,
    data: string | ArrayBuffer | Uint8Array,
    contentType?: string,
  ): Promise<{ ok: true; filePath: string }> {
    const relativePath = sanitizeRelativePath(filePath);
    const textData = z.string().safeParse(data).data;
    if (textData !== undefined) {
      await this.getRuntimeWorkspace().writeFile(
        toRuntimePath(relativePath),
        textData,
        contentType || getMimeType(relativePath),
      );
    } else {
      const binaryData = z.union([
        z.instanceof(ArrayBuffer),
        z.instanceof(Uint8Array),
      ]).parse(data);
      await this.getRuntimeWorkspace().writeFileBytes(
        toRuntimePath(relativePath),
        binaryData,
        contentType || getMimeType(relativePath),
      );
    }
    return { ok: true, filePath: relativePath };
  }

  async deleteWorkspaceFileContent(filePath: string): Promise<{ ok: true; filePath: string }> {
    return this.withStorageOperation(async () => {
      const runtime = this.getRuntimeWorkspace();
      const relativePath = sanitizeRelativePath(filePath);
      await runtime.rm(toRuntimePath(relativePath), { force: true });
      return { ok: true, filePath: relativePath };
    });
  }

  async clearWorkspaceFiles(): Promise<void> {
    await this.withStorageOperation(() => this.clearRuntimeFilesUnchecked());
  }

  private async clearRuntimeFilesUnchecked(): Promise<void> {
    const runtime = this.getRuntimeWorkspace();
    const entries = (await runtime.glob('/**')).filter((entry) => entry.path !== '/');
    for (const entry of [...entries].sort((left, right) => right.path.length - left.path.length)) {
      await runtime.rm(entry.path, { recursive: true, force: true });
    }
  }

  @callable()
  async addPanel(panel: WorkspacePanel): Promise<WorkspaceState> {
    this.assertNotFrozen();
    this.assertAuthorizedRpc();
    const parsedPanel = panelSchema.parse(panel);
    this.upsertPanelWithAssociation(parsedPanel, parsedPanel.sourcePanelId);
    return this.state;
  }

  @callable()
  async removePanel(panelId: string): Promise<WorkspaceState> {
    this.assertNotFrozen();
    this.assertAuthorizedRpc();
    panelId = panelIdSchema.parse(panelId);
    const panels = this.state.panels.filter((panel) => panel.id !== panelId);
    const connections = this.state.connections.filter(
      (connection) => connection.sourceId !== panelId && connection.targetId !== panelId,
    );
    const normalizedRelations = normalizePanelRelations(panels, connections);
    this.setState({
      ...this.state,
      ...normalizedRelations,
      groups: normalizePanelGroups(this.state.groups, panels),
    });
    return this.state;
  }

  @callable()
  async applyLayoutPatch(patch: LayoutPatch): Promise<WorkspaceState> {
    this.assertNotFrozen();
    this.assertAuthorizedRpc();
    const parsedPatch = layoutPatchSchema.parse(patch);
    const panels = this.state.panels.map((panel) => {
      const nextLayout = parsedPatch.panels?.[panel.id];
      if (!nextLayout) return panel;
      const layout = { ...panel.layout };
      // Flow coordinates intentionally have no origin boundary. React Flow's
      // viewport is the navigation boundary, so panning left/up and persisting
      // negative x/y values must work just like positive coordinates. Keep the
      // product clamps on dimensions below; only finite-value validation applies
      // to positions at the schema boundary.
      if (nextLayout.x !== undefined) layout.x = nextLayout.x;
      if (nextLayout.y !== undefined) layout.y = nextLayout.y;
      if (nextLayout.width !== undefined) layout.width = clamp(nextLayout.width, 100, 10000);
      if (nextLayout.height !== undefined) layout.height = clamp(nextLayout.height, 60, 10000);
      return {
        ...panel,
        layout,
      };
    });

    // Connections and groups merge per id, like panels (V3): a patch upserts
    // only the entries it names and never implicitly deletes the rest, so a
    // stale client snapshot can't erase a concurrent server-side change (e.g.
    // removePanel filtering connections, or another tab's group edit).
    // Deletions are explicit: groups via patch.removeGroups and connections via
    // patch.removeConnections (removePanel also filters references). Merged
    // entries referencing panels that no longer exist are dropped, so a stale
    // patch can't resurrect a removed panel's connections or group membership.
    const panelIds = new Set(panels.map((panel) => panel.id));
    const removedConnectionIds = new Set(parsedPatch.removeConnections ?? []);
    const removedConnections = this.state.connections.filter((connection) => removedConnectionIds.has(connection.id));
    const panelsWithClearedRelations = clearPanelRelationFields(panels, removedConnections);

    const connectionsById = new Map(this.state.connections.map((connection) => [connection.id, connection]));
    for (const connection of parsedPatch.connections ?? []) {
      const repairedConnection = repairPanelConnectionId(connection, [...connectionsById.values()]);
      connectionsById.set(repairedConnection.id, repairedConnection);
    }
    for (const connectionId of parsedPatch.removeConnections ?? []) {
      connectionsById.delete(connectionId);
    }
    const connections = [...connectionsById.values()].filter(
      (connection) => panelIds.has(connection.sourceId) && panelIds.has(connection.targetId)
    );
    const normalizedRelations = normalizePanelRelations(panelsWithClearedRelations, connections);

    const groupsById = new Map(this.state.groups.map((group) => [group.id, group]));
    for (const group of parsedPatch.groups ?? []) {
      groupsById.set(group.id, group);
    }
    for (const groupId of parsedPatch.removeGroups ?? []) {
      groupsById.delete(groupId);
    }
    const groups = normalizePanelGroups([...groupsById.values()], panelsWithClearedRelations);

    this.setState({
      ...this.state,
      ...normalizedRelations,
      groups,
      viewport: parsedPatch.viewport ?? this.state.viewport,
    });
    return this.state;
  }

  private createCodeExecutor(): DynamicWorkerExecutor {
    return new DynamicWorkerExecutor({
      loader: this.env.LOADER,
      globalOutbound: null,
    });
  }

  /**
   * Code Mode has no executor AbortSignal. Check each native dispatch here;
   * writes also wait for the workspace storage queue and recheck afterwards.
   * The outer Code Mode call keeps only the migration mutation counter.
   */
  private serializeProviderWrites(
    provider: ToolProvider,
    writeMethods: ReadonlySet<string>,
    abortSignal?: AbortSignal,
  ): ToolProvider {
    for (const [name, toolDefinition] of Object.entries(provider.tools)) {
      if (!('execute' in toolDefinition) || !toolDefinition.execute) continue;
      const execute = toolDefinition.execute;
      toolDefinition.execute = async (...args: never[]) => {
        throwIfAborted(abortSignal);
        const invoke = async () => {
          throwIfAborted(abortSignal);
          return execute(...args);
        };
        return writeMethods.has(name) ? this.withStorageOperation(invoke) : invoke();
      };
    }
    return provider;
  }

  private buildSerializedStateTools(abortSignal?: AbortSignal) {
    return this.serializeProviderWrites(
      stateTools(this.getRuntimeWorkspace()),
      STATE_WRITE_METHODS,
      abortSignal,
    );
  }

  private buildSerializedGitTools(abortSignal?: AbortSignal) {
    return this.serializeProviderWrites(
      guardGitToken(gitTools(this.getRuntimeWorkspace()), {
        token: this.env.GIT_AUTH_TOKEN,
        allowedHosts: parseGitAllowedHosts(this.env),
      }),
      GIT_WRITE_METHODS,
      abortSignal,
    );
  }

  private createCodeModeTool(
    tools: ReturnType<WorkspaceAgent['buildHostTools']>,
    abortSignal?: AbortSignal,
  ) {
    const codeModeTools = this.buildCodeModeHostTools(tools);
    const codemode = createCodeTool({
      tools: [
        aiTools(codeModeTools),
        this.buildSerializedStateTools(abortSignal),
        this.buildSerializedGitTools(abortSignal),
      ],
      executor: this.createCodeExecutor(),
      description: CODEMODE_DESCRIPTION,
    });

    // `state.*` and `git.*` providers can mutate the Durable Object's runtime
    // workspace from inside the sandbox. Hold the same fence used by direct
    // mutation RPCs across the entire sandbox run so migration cleanup cannot
    // interleave with a code-mode write at an async boundary.
    const execute = codemode.execute;
    if (!execute) {
      throw new Error('codemode tool is missing its executor');
    }
    codemode.execute = async (input, options) => {
      throwIfAborted(abortSignal);
      return this.withMutationFence(async () => {
        throwIfAborted(abortSignal);
        const output = await execute(input, options);
        // SAFETY: createCodeTool's concrete executor always returns CodeOutput;
        // the AI SDK Tool type also permits streaming results for other tools.
        return output as CodeOutput;
      });
    };
    return codemode;
  }

  private buildCodeProviders(
    tools: ReturnType<WorkspaceAgent['buildHostTools']>,
    abortSignal?: AbortSignal,
  ) {
    const codeModeTools = this.buildCodeModeHostTools(tools);
    return [
      resolveProvider(aiTools(codeModeTools)),
      resolveProvider(this.buildSerializedStateTools(abortSignal)),
      resolveProvider(this.buildSerializedGitTools(abortSignal)),
    ];
  }

  private buildCodeModeHostTools(tools: ReturnType<WorkspaceAgent['buildHostTools']>) {
    const {
      list_files: _listFiles,
      read_file: _readFile,
      write_file: _writeFile,
      ...codeModeTools
    } = tools;

    return codeModeTools;
  }

  private buildHostTools(
    workspace: WorkspaceRecord,
    sessionId: string,
    scopedPanels: WorkspacePanel[] = [],
    abortSignal?: AbortSignal,
  ) {
    const turnMessageId = [...(this.messages ?? [])]
      .reverse()
      .find((message) => message.role === 'user')?.id;
    const generatedPanelOccurrences = new Map<string, number>();
    const workspaceTitleRequired = isPlaceholderWorkspaceName(workspace.name ?? '');
    const workspaceToolInputSchema = workspaceTitleRequired
      ? z.object({
        name: workspaceTitleSchema.refine(
          (name) => !isPlaceholderWorkspaceName(name),
          'Provide a specific workspace title, not a placeholder.',
        ),
        description: z.string().optional(),
      })
      : z.object({
        name: workspaceTitleSchema.optional(),
        description: z.string().optional(),
      }).refine(
        ({ name, description }) => name !== undefined || description !== undefined,
        'Provide a workspace name or description.',
      );
    const panelIdForTool = (providedId: string | undefined, toolName: string): string => {
      if (providedId) return providedId;
      if (!turnMessageId) return crypto.randomUUID();
      const occurrence = generatedPanelOccurrences.get(toolName) ?? 0;
      generatedPanelOccurrences.set(toolName, occurrence + 1);
      return deterministicPanelId(turnMessageId, toolName, occurrence);
    };
    const tools = {
      list_files: tool({
        description: 'List all files in the current workspace.',
        inputSchema: z.object({}),
        execute: async () => this.listRuntimeFiles(),
      }),
      read_panel: tool({
        description: 'Inspect a canvas tile by id, including its full data where available.',
        inputSchema: z.object({
          panelId: z.string(),
        }),
        execute: async ({ panelId }) => {
          const panel = this.state.panels.find((candidate) => candidate.id === panelId);
          if (!panel) {
            throw new Error(`Panel not found: ${panelId}`);
          }
          const payload = serializePanelForContext(panel, this.state.panels);
          if (panel.type === 'fileTree') {
            return {
              ...payload,
              files: await this.listRuntimeFiles(),
            };
          }
          return payload;
        },
      }),
      read_file: tool({
        description: 'Read a UTF-8 text file from the current workspace.',
        inputSchema: z.object({ filePath: z.string() }),
        execute: async ({ filePath }) => {
          const runtime = this.getRuntimeWorkspace();
          const text = await runtime.readFile(toRuntimePath(filePath));
          if (text === null) {
            throw new Error(`File not found: ${filePath}`);
          }
          return text;
        },
      }),
      write_file: tool({
        description: [
          'Write a UTF-8 text file into the current workspace.',
          'Use this for durable artifacts that will be shown as file-backed tiles.',
          'Use mode="append" when adding to an existing file.',
        ].join(' '),
        inputSchema: z.object({
          filePath: z.string(),
          content: z.string(),
          contentType: z.string().optional(),
          mode: z.enum(['replace', 'append']).default('replace'),
        }),
        strict: true,
        execute: async ({ filePath, content, contentType, mode }) => {
          const relativePath = sanitizeRelativePath(filePath);
          const runtime = this.getRuntimeWorkspace();
          const runtimePath = toRuntimePath(relativePath);
          const mimeType = contentType || getMimeType(relativePath);

          if (mode === 'append') {
            const existing = await runtime.exists(runtimePath);
            throwIfAborted(abortSignal);
            if (existing) {
              await runtime.appendFile(runtimePath, content, mimeType);
            } else {
              await runtime.writeFile(runtimePath, content, mimeType);
            }
          } else {
            await runtime.writeFile(runtimePath, content, mimeType);
          }
          return { ok: true, filePath: relativePath };
        },
      }),
      web_fetch: tool({
        description: [
          'Fetch a public http(s) URL from the host worker. Use this from codemode instead of direct fetch().',
          'Localhost, private-network, and cloud-metadata destinations are blocked.',
          'Configured institutional API credentials (e.g. CUNY Primo) are attached automatically server-side.',
        ].join(' '),
        inputSchema: z.object({
          url: z.string().url(),
          format: z.enum(['text', 'json']).default('text'),
        }),
        execute: async ({ url, format }) => guardedWebFetch(url, format, this.env, fetch, abortSignal),
      }),
      read_skill: tool({
        description: [
          'Read the reference doc for a research source or capability skill listed in the system prompt.',
          'Call this before the first use of a source in a conversation to get exact endpoints, parameters, and response shapes.',
        ].join(' '),
        inputSchema: z.object({ name: z.string() }),
        execute: async ({ name }) => {
          const content = getSkillContent(name);
          if (!content) {
            throw new Error(
              `Unknown skill: ${name}. Available: ${SKILLS.map((skill) => skill.name).join(', ')}`
            );
          }
          return content;
        },
      }),
      parse_pdf: tool({
        description: [
          'Extract the text layer from a PDF file in the workspace and return it with page markers.',
          'Codemode-only: call this from inside codemode as codemode.parse_pdf({ filePath }).',
          'Text-layer only — scanned or image-only PDFs return little or no text (there is no OCR).',
          `Output is capped (~200k chars, ${MAX_PDF_PAGES} pages max); check "truncated" and re-run with maxPages if needed.`,
        ].join(' '),
        inputSchema: z.object({
          filePath: z.string().describe('Workspace-relative path to the .pdf file.'),
          maxPages: z.number().int().positive().optional().describe('Extract only the first N pages.'),
        }),
        execute: async ({ filePath, maxPages }) => {
          const bytes = await this.requireRuntimeFileBytes(filePath);
          const result = await extractPdfText(bytes, { maxPages });
          return { ok: true, filePath: sanitizeRelativePath(filePath), ...result };
        },
      }),
      read_xlsx: tool({
        description: [
          'Read one sheet of an .xlsx/.xls/.csv workbook in the workspace into JSON rows.',
          'Codemode-only: call as codemode.read_xlsx({ filePath, sheet?, maxRows? }).',
          'Returns array-of-arrays rows by default; check "truncated" and "totalRows" for row caps.',
        ].join(' '),
        inputSchema: z.object({
          filePath: z.string().describe('Workspace-relative path to the workbook.'),
          sheet: z.string().optional().describe('Sheet name; defaults to the first sheet.'),
          maxRows: z.number().int().positive().optional().describe(`Cap returned data rows (max ${MAX_XLSX_ROWS}).`),
          asObjects: z.boolean().optional().describe('Return rows as header-keyed objects instead of arrays.'),
        }),
        execute: async ({ filePath, sheet, maxRows, asObjects }) => {
          const bytes = await this.requireRuntimeFileBytes(filePath);
          const result = await readXlsx(bytes, { sheet, maxRows, asObjects });
          return { ok: true, filePath: sanitizeRelativePath(filePath), ...result };
        },
      }),
      write_xlsx: tool({
        description: [
          'Build an .xlsx workbook from sheets of array-rows and write it as a durable workspace file.',
          'Codemode-only: call as codemode.write_xlsx({ filePath, sheets }).',
          'Each sheet is { name, rows } where rows is an array of arrays (first row is usually the header).',
        ].join(' '),
        inputSchema: z.object({
          filePath: z.string().describe('Workspace-relative path to write (should end in .xlsx).'),
          sheets: z.array(z.object({
            name: z.string(),
            rows: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))),
          })).min(1),
        }),
        execute: async ({ filePath, sheets }) => {
          const bytes = buildXlsx(sheets);
          const relativePath = await this.writeRuntimeFileBytes(filePath, bytes);
          return { ok: true, filePath: relativePath, bytes: bytes.byteLength, sheets: sheets.length };
        },
      }),
      write_docx: tool({
        description: [
          'Build a Word .docx from a declarative content schema and write it as a durable workspace file.',
          'Codemode-only: call as codemode.write_docx({ filePath, content }).',
          'content is an array of blocks: {type:"heading",level,text} | {type:"paragraph",text,bold?,italic?} | {type:"list",ordered?,items} | {type:"table",rows}.',
          'You never touch the docx library directly — describe the document with these blocks.',
        ].join(' '),
        inputSchema: z.object({
          filePath: z.string().describe('Workspace-relative path to write (should end in .docx).'),
          content: z.array(z.union([
            z.object({ type: z.literal('heading'), level: z.number().int().min(1).max(6).optional(), text: z.string() }),
            z.object({ type: z.literal('paragraph'), text: z.string(), bold: z.boolean().optional(), italic: z.boolean().optional() }),
            z.object({ type: z.literal('list'), ordered: z.boolean().optional(), items: z.array(z.string()) }),
            z.object({ type: z.literal('table'), rows: z.array(z.array(z.string())) }),
          ])).min(1),
        }),
        execute: async ({ filePath, content }) => {
          const bytes = await buildDocx(content);
          throwIfAborted(abortSignal);
          const relativePath = await this.writeRuntimeFileBytes(filePath, bytes);
          return { ok: true, filePath: relativePath, bytes: bytes.byteLength, blocks: content.length };
        },
      }),
      ui_markdown: tool({
        description: [
          'Create or update a concise markdown panel on the canvas.',
          'Use file-backed panels for durable long-form documents.',
          'When sourcePanelId is provided, it is an explicit persisted association to that existing tile.',
        ].join(' '),
        inputSchema: z.object({
          id: z.string().optional(),
          title: z.string(),
          content: z.string(),
          sourcePanelId: z.string().optional().describe('Existing tile id to associate explicitly with this tile.'),
        }),
        strict: true,
        execute: async ({ id, title, content, sourcePanelId }) => {
          const panelId = panelIdForTool(id, 'ui_markdown');
          this.upsertPanelWithAssociation({
            id: panelId,
            type: 'markdown',
            title,
            content,
          }, sourcePanelId);
          return { ok: true, panelId };
        },
      }),
      ui_detail: tool({
        description: 'Create or update a detail panel linked to another panel, usually a table. The linkedTo relationship is persisted as a visible tile association.',
        inputSchema: z.object({
          id: z.string().optional(),
          title: z.string(),
          linkedTo: z.string(),
        }),
        execute: async ({ id, title, linkedTo }) => {
          const panelId = panelIdForTool(id, 'ui_detail');
          this.upsertPanelWithAssociation({
            id: panelId,
            type: 'detail',
            title,
            linkedTo,
          }, linkedTo);
          return { ok: true, panelId };
        },
      }),
      ui_table: tool({
        description: 'Create or update a table panel on the canvas as a structured view over concise data. When sourcePanelId is provided, it is an explicit persisted association to that existing tile.',
        inputSchema: z.object({
          id: z.string().optional(),
          title: z.string(),
          columns: z.array(z.object({ key: z.string(), label: z.string() })),
          rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
          sourcePanelId: z.string().optional().describe('Existing tile id to associate explicitly with this tile.'),
        }),
        execute: async ({ id, title, columns, rows, sourcePanelId }) => {
          const panelId = panelIdForTool(id, 'ui_table');
          this.upsertPanelWithAssociation({
            id: panelId,
            type: 'table',
            title,
            columns,
            rows,
          }, sourcePanelId);
          return { ok: true, panelId };
        },
      }),
      ui_chart: tool({
        description: 'Create or update a chart panel on the canvas as a structured view over concise data. When sourcePanelId is provided, it is an explicit persisted association to that existing tile.',
        inputSchema: z.object({
          id: z.string().optional(),
          title: z.string(),
          chartType: z.enum(['bar', 'line', 'pie', 'area']),
          data: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
          sourcePanelId: z.string().optional().describe('Existing tile id to associate explicitly with this tile.'),
        }),
        execute: async ({ id, title, chartType, data, sourcePanelId }) => {
          const panelId = panelIdForTool(id, 'ui_chart');
          this.upsertPanelWithAssociation({
            id: panelId,
            type: 'chart',
            title,
            chartType,
            data,
          }, sourcePanelId);
          return { ok: true, panelId };
        },
      }),
      ui_cards: tool({
        description: 'Create or update a cards panel on the canvas for concise derived summaries. When sourcePanelId is provided, it is an explicit persisted association to that existing tile.',
        inputSchema: z.object({
          id: z.string().optional(),
          title: z.string(),
          items: z.array(z.object({
            id: z.string().optional(),
            title: z.string(),
            subtitle: z.string().optional(),
            description: z.string().optional(),
            badge: z.string().optional(),
            metadata: z.record(z.string(), z.string()).optional(),
          })),
          sourcePanelId: z.string().optional().describe('Existing tile id to associate explicitly with this tile.'),
        }),
        execute: async ({ id, title, items, sourcePanelId }) => {
          const panelId = panelIdForTool(id, 'ui_cards');
          this.upsertPanelWithAssociation({
            id: panelId,
            type: 'cards',
            title,
            items,
          }, sourcePanelId);
          return { ok: true, panelId };
        },
      }),
      ui_show_file: tool({
        description: [
          'Add a file-backed panel to the canvas. Use this after writing durable files such as HTML, JS apps, SVG, markdown, CSV, images, or PDFs.',
          'Without an id, update an existing tile for the same file and view type. Supply a new explicit id only when the user requests a separate view.',
          'Give the panel a concise, readable, task-specific display title; never omit it or use the filename as the title.',
          'When sourcePanelId is provided, it is an explicit persisted association to that existing tile.',
        ].join(' '),
        inputSchema: z.object({
          id: z.string().optional(),
          title: workspaceTitleSchema,
          filePath: z.string(),
          sourcePanelId: z.string().optional().describe('Existing tile id to associate explicitly with this tile.'),
        }),
        execute: async ({ id, title, filePath, sourcePanelId }) => {
          const file = await this.readRuntimeFileContent(filePath);
          throwIfAborted(abortSignal);
          if (file === null) {
            throw new Error(`File not found: ${filePath}`);
          }
          const panelType = inferFilePanelType(filePath);
          const existingPanel = id === undefined
            ? this.state.panels.find((panel) => panel.type === panelType
              && 'filePath' in panel && panel.filePath === filePath)
            : undefined;
          let generatedPanelId = panelIdForTool(id, 'ui_show_file');
          if (id === undefined && existingPanel === undefined) {
            while (this.state.panels.some((panel) => panel.id === generatedPanelId)) {
              generatedPanelId = panelIdForTool(undefined, 'ui_show_file');
            }
          }
          const panelId = existingPanel?.id ?? generatedPanelId;
          this.upsertPanelWithAssociation({
            id: panelId,
            type: panelType,
            title,
            filePath,
          }, sourcePanelId);
          return { ok: true, panelId };
        },
      }),
      ui_download: tool({
        description: 'Queue a client-side download for the user as txt, csv, or json.',
        inputSchema: z.object({
          filename: z.string().min(1),
          format: z.enum(['csv', 'json', 'txt']),
          data: z.json().describe('For csv or txt, supply the complete formatted text as a string. For json, supply the structured JSON value.'),
        }),
        execute: async ({ filename, format, data }) => {
          const contents = format === 'json'
            ? data
            : z.string({ error: 'CSV and text downloads require a formatted text string.' }).parse(data);
          await addWorkspaceDownload(this.env, sessionId, workspace.id, {
            filename,
            format,
            data: contents,
          });
          return { ok: true, filename, format };
        },
      }),
      ui_workspace: tool({
        description: [
          'Set the workspace title and optional description.',
          workspaceTitleRequired
            ? 'Provide a concise, readable, task-specific name for this placeholder workspace; a placeholder is not valid.'
            : 'The name must be a concise, readable, task-specific title, not a placeholder, filename, or generic label.',
          'Rename an existing workspace when the user asks; otherwise leave its title unchanged.',
        ].join(' '),
        inputSchema: workspaceToolInputSchema,
        execute: async ({ name, description }) => {
          if (
            workspaceTitleRequired
            && (name === undefined || isPlaceholderWorkspaceName(name))
          ) {
            throw new Error('Workspace title must be a specific, non-placeholder name.');
          }
          // CAS update (V2): `workspace` was captured at turn start, so a
          // blind put of it would revert a PATCH (e.g. a model override) that
          // landed while this turn was streaming. Patch the freshly read
          // record through the etag CAS instead.
          const result = await updateWorkspaceWithRetry(this.env, sessionId, workspace.id, (current) => {
            throwIfAborted(abortSignal);
            // The model is working from the turn-start record. A field-level
            // compare keeps a manual edit made during the stream authoritative
            // while still allowing unrelated fields to be updated.
            const next = { ...current };
            let changed = false;
            if (current.name === workspace.name && name !== undefined && name !== current.name) {
              next.name = name;
              changed = true;
            }
            if (
              description !== undefined
              && current.description === workspace.description
              && description !== current.description
            ) {
              next.description = description;
              changed = true;
            }
            return changed
              ? { ...next, updatedAt: new Date().toISOString() }
              : null;
          });
          if (!result.ok) {
            throw new Error(
              result.reason === 'not-found'
                ? `Workspace record not found: ${workspace.id}`
                : 'Conflicting concurrent workspace update; retry'
            );
          }
          await this.syncWorkspace(result.workspace, sessionId);
          return result.workspace;
        },
      }),
    };

    // A migration freeze may interleave at any await boundary. Track every
    // host-side mutation as one fenced unit: freeze refuses while a unit is
    // active, and once frozen no later tool can begin.
    type MutationTool = { execute?: (...args: never[]) => Promise<never> };
    interface MutationToolSet {
      write_file?: MutationTool;
      write_xlsx?: MutationTool;
      write_docx?: MutationTool;
      ui_markdown?: MutationTool;
      ui_detail?: MutationTool;
      ui_table?: MutationTool;
      ui_chart?: MutationTool;
      ui_cards?: MutationTool;
      ui_show_file?: MutationTool;
      ui_download?: MutationTool;
      ui_workspace?: MutationTool;
    }
    const mutationToolNames: Array<keyof MutationToolSet> = [
      'write_file',
      'write_xlsx',
      'write_docx',
      'ui_markdown',
      'ui_detail',
      'ui_table',
      'ui_chart',
      'ui_cards',
      'ui_show_file',
      'ui_download',
      'ui_workspace',
    ];
    // SAFETY: these are the exact mutation tools returned by buildHostTools;
    // only their execute callbacks are wrapped below, preserving each tool's
    // validated input schema and public name.
    const mutableTools = tools as MutationToolSet;
    for (const name of mutationToolNames) {
      const toolDefinition = mutableTools[name];
      const original = toolDefinition?.execute;
      if (!original) continue;
      toolDefinition.execute = async (...args: never[]) => {
        throwIfAborted(abortSignal);
        return this.withStorageOperation(async () => {
          // Stop may arrive while this write is waiting behind an upload.
          throwIfAborted(abortSignal);
          return original(...args);
        });
      };
    }

    if (scopedPanels.length > 0) {
      return {
        ...tools,
        read_scoped_panels: tool({
          description: 'Inspect the full data for the tiles currently in scope for this chat turn.',
          inputSchema: z.object({}),
          execute: async () => Promise.all(
            scopedPanels.map(async (panel) => {
              const payload = serializePanelForContext(panel, this.state.panels);
              if (panel.type === 'fileTree') {
                return {
                  ...payload,
                  files: await this.listRuntimeFiles(),
                };
              }
              return payload;
            })
          ),
        }),
      };
    }

    return tools;
  }

  private buildModelTools(tools: ReturnType<WorkspaceAgent['buildHostTools']>) {
    const {
      web_fetch: _webFetch,
      // Document tools are codemode-only: bulk extracted content must flow
      // through sandbox code, not directly into model tool-result context.
      parse_pdf: _parsePdf,
      read_xlsx: _readXlsx,
      write_xlsx: _writeXlsx,
      write_docx: _writeDocx,
      ...modelTools
    } = tools;

    return modelTools;
  }

  private getRuntimeWorkspace(): RuntimeWorkspace {
    if (!this.runtimeWorkspace) {
      this.runtimeWorkspace = new RuntimeWorkspace({
        sql: this.ctx.storage.sql,
        r2: this.env.WORKSPACE_FILES,
        r2Prefix: `${RUNTIME_R2_PREFIX}/${this.name}`,
        name: () => this.name,
      });
    }
    return this.runtimeWorkspace;
  }

  private async listRuntimeFiles(): Promise<Array<{
    name: string;
    path: string;
    isDirectory: boolean;
    size?: number;
    uploadedAt?: string;
    modifiedAt?: string;
    etag?: string;
  }>> {
    const runtime = this.getRuntimeWorkspace();
    const entries = (await runtime.glob('/**')).flatMap((entry) => {
      if (entry.type !== 'file' && entry.type !== 'directory') return [];
      const relativePath = fromRuntimePath(entry.path);
      if (!relativePath) return [];
      return {
        name: entry.name,
        path: relativePath,
        isDirectory: entry.type === 'directory',
        size: entry.type === 'file' ? entry.size : undefined,
        uploadedAt: new Date(entry.updatedAt).toISOString(),
        modifiedAt: new Date(entry.updatedAt).toISOString(),
      };
    });

    return entries
      .sort((left, right) => {
        if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
        return left.path.localeCompare(right.path);
      });
  }

  private async readRuntimeFileContent(filePath: string): Promise<{
    filePath: string;
    contentType: string;
    data: ArrayBuffer;
  } | null> {
    const runtime = this.getRuntimeWorkspace();
    const relativePath = sanitizeRelativePath(filePath);
    const stat = await runtime.stat(toRuntimePath(relativePath));
    if (!stat || stat.type !== 'file') {
      return null;
    }

    const data = await runtime.readFileBytes(toRuntimePath(relativePath));
    if (!data) {
      return null;
    }

    return {
      filePath: relativePath,
      contentType: resolveMimeType(relativePath, stat.mimeType),
      data: toArrayBuffer(data),
    };
  }

  /** Read a workspace file as raw bytes, throwing if it does not exist. */
  private async requireRuntimeFileBytes(filePath: string): Promise<Uint8Array> {
    const runtime = this.getRuntimeWorkspace();
    const relativePath = sanitizeRelativePath(filePath);
    const data = await runtime.readFileBytes(toRuntimePath(relativePath));
    if (!data) {
      throw new Error(`File not found: ${filePath}`);
    }
    return data;
  }

  /** Write raw bytes to a durable workspace file, returning the relative path. */
  private async writeRuntimeFileBytes(
    filePath: string,
    bytes: Uint8Array,
    contentType?: string,
  ): Promise<string> {
    const runtime = this.getRuntimeWorkspace();
    const relativePath = sanitizeRelativePath(filePath);
    await runtime.writeFileBytes(
      toRuntimePath(relativePath),
      bytes,
      contentType || getMimeType(relativePath),
    );
    return relativePath;
  }

  private requireWorkspace(): WorkspaceRecord {
    if (!this.state.workspace) {
      throw new Error('Workspace is not initialized');
    }
    return this.state.workspace;
  }

  private requireSessionId(): string {
    if (!this.state.sessionId) {
      throw new Error('Workspace session is not initialized');
    }
    return this.state.sessionId;
  }

  private assertNotFrozen(): void {
    if (this.migrationFrozen) {
      throw new Error('workspace is frozen for migration');
    }
  }

  private assertStorageOperationSession(sessionId: string): void {
    if (this.csrfSessionId() !== sessionId) {
      throw new Error('storage operation session does not match workspace owner');
    }
  }

  private withStorageOperation<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.storageOperationTail.then(() => this.withMutationFence(operation));
    this.storageOperationTail = current.then(() => undefined, () => undefined);
    return current;
  }

  private async withMutationFence<T>(operation: () => Promise<T> | T): Promise<T> {
    this.assertNotFrozen();
    this.activeMutations += 1;
    try {
      return await operation();
    } finally {
      this.activeMutations -= 1;
    }
  }

  private assertAuthorizedRpc(): void {
    if (this.env.CAIL_REQUIRE_IDENTITY === 'true' && !this.cailSubject) {
      throw new Error('authentication_required: reconnect through the authenticated HTTP session');
    }
  }

  /** Persist a panel update and each explicitly supplied relationship field. */
  private upsertPanelWithAssociation(panel: WorkspacePanel, sourcePanelId?: string): void {
    const sourcePanelIdProvided = sourcePanelId !== undefined || Object.hasOwn(panel, 'sourcePanelId');
    const linkedToProvided = panel.type === 'detail' && Object.hasOwn(panel, 'linkedTo');
    const requestedSourcePanelId = sourcePanelId !== undefined ? sourcePanelId : panel.sourcePanelId;
    const requestedLinkedTo = panel.type === 'detail' ? panel.linkedTo : undefined;

    const validateRelationship = (relationshipId: string | undefined): void => {
      if (relationshipId === undefined) return;
      panelIdSchema.parse(relationshipId);
      if (relationshipId === panel.id) {
        throw new Error('A tile cannot be associated with itself');
      }
      if (!this.state.panels.some((candidate) => candidate.id === relationshipId)) {
        throw new Error(`Panel not found: ${relationshipId}`);
      }
    };
    if (sourcePanelIdProvided) validateRelationship(requestedSourcePanelId);
    if (linkedToProvided) validateRelationship(requestedLinkedTo);

    const panelWithSource: WorkspacePanel = sourcePanelIdProvided
      ? { ...panel, sourcePanelId: requestedSourcePanelId }
      : panel;
    const index = this.state.panels.findIndex((candidate) => candidate.id === panel.id);
    const panels = [...this.state.panels];
    const previousPanel = index >= 0 ? panels[index] : undefined;
    let mergedPanel: WorkspacePanel;
    if (index >= 0) {
      const current = panels[index];
      mergedPanel = current.type === panelWithSource.type
        ? { ...current, ...panelWithSource }
        : { ...panelWithSource };
      if (panelWithSource.layout) {
        mergedPanel = { ...mergedPanel, layout: { ...current.layout, ...panelWithSource.layout } };
      }
      if (sourcePanelIdProvided) {
        mergedPanel = { ...mergedPanel, sourcePanelId: requestedSourcePanelId };
      }
      panels[index] = panelSchema.parse(mergedPanel);
      mergedPanel = panels[index];
    } else {
      panels.push(panelWithSource);
      mergedPanel = panelWithSource;
    }

    const relationshipChanges: Array<{ previous?: string; next?: string }> = [];
    if (sourcePanelIdProvided) {
      relationshipChanges.push({
        previous: previousPanel?.sourcePanelId,
        next: mergedPanel.sourcePanelId,
      });
    }
    if (linkedToProvided && mergedPanel.type === 'detail') {
      relationshipChanges.push({
        previous: previousPanel?.type === 'detail' ? previousPanel.linkedTo : undefined,
        next: mergedPanel.linkedTo,
      });
    }

    let nextConnections = this.state.connections.filter((current) => relationshipChanges.every(
      ({ previous }) => previous === undefined
        || connectionEndpointKey(current.sourceId, current.targetId)
          !== connectionEndpointKey(previous, mergedPanel.id),
    ));
    for (const { next } of relationshipChanges) {
      if (next === undefined) continue;
      const connection = makePanelConnection(next, mergedPanel.id);
      if (!nextConnections.some((current) => connectionEndpointKey(current.sourceId, current.targetId) === connectionEndpointKey(connection.sourceId, connection.targetId))) {
        nextConnections.push(connection);
      }
    }

    const normalizedRelations = normalizePanelRelations(panels, nextConnections);
    this.setState({ ...this.state, ...normalizedRelations });
  }
}
