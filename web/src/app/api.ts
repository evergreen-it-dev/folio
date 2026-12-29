import { setOfflineReaderAccount } from './offline/savedDocuments';
import {
  ACCESS_BULK_MAX_CHANGES,
  OFFLINE_READER_ACCOUNT_HEADER,
  acceptInviteBodySchema,
  accessBulkBodySchema,
  createApiTokenBodySchema,
  createInviteBodySchema,
  createShareLinkBodySchema,
  connectSpaceGitBodySchema,
  createUserBodySchema,
  listBranchesBodySchema,
  saveGitCredentialBodySchema,
  setupBodySchema,
  updateMyPreferencesBodySchema,
  updateSpaceVisibilityBodySchema,
  updateUserBodySchema,
} from '@shared/contracts';
import type {
  CommentThread,
  CommentThreadStatus,
  CreateCommentThreadBody,
  PageComment,
  PageCommentsResponse,
} from '@shared/comments';
import type { NewPageMode } from '@shared/newPageMode';
import type {
  AgentWriteMode,
  DecideProposalBody,
  PageProposalDetail,
  PageProposalsResponse,
  ProposalListResponse,
} from '@shared/proposals';
import type { JournalDayResponse, JournalListResponse, JournalSettings, UpdateJournalSettingsBody } from '@shared/journal';
import type { z } from 'zod';
import { visitorHeaders } from '../analytics';
import { getConnectivity, reportRequest } from './offline/connectivity';
import { sortTreeSiblings } from './sidebar/reorderPages';
import type {
  ArtifactPublishBody,
  ArtifactPublishResult,
  ArtifactState,
  ArtifactStatePut,
  CanvasConversionReport,
  CanvasConvertBody,
  CanvasConvertResult,
  AccessBulkResult,
  AccessLogEntry,
  AccessMatrixResponse,
  AccessRequestSummary,
  CreateAccessRequestResponse,
  ApiTokenInfo,
  AuditLogPage,
  AuditLogQuery,
  SessionInfo,
  OAuthConnectionInfo,
  AdminChatLinkInfo,
  ChatIntegrationsAdminInfo,
  ChatLinkInfo,
  ActiveAssistantRunResponse,
  AdminAssistantAccess,
  AdminAssistantConversationDetail,
  AdminAssistantConversationViews,
  AdminAssistantConversationsResponse,
  AdminAssistantUnansweredResponse,
  AssistantFeedbackRating,
  AssistantFeedbackResponse,
  AssistantSurveyBody,
  AssistantConnectionCheck,
  AssistantCodexLoginState,
  AssistantCredentialProviderId,
  AssistantProviderKeyInfo,
  AssistantApprovalDecision,
  AssistantApprovalDecisionResponse,
  AssistantOpenAiModelsResponse,
  ListOpenAiModelsBody,
  SaveAssistantProviderKeyBody,
  AssistantProviderId,
  AssistantConversation,
  AssistantConversationsResponse,
  AssistantModelsResponse,
  AssistantSettings,
  SharedAssistantKeyInfo,
  AuthState,
  AuthProviderBody,
  AuthProviderInfo,
  AuthProviderPatch,
  ScimStatusInfo,
  ScimTokenCreated,
  SsoDiscoverResult,
  ConfluenceCredentialInfo,
  ConfluenceImportRequest,
  FolioConfig,
  CopyPageBody,
  CreateBlankTemplateBody,
  CreateFromTemplateBody,
  DuplicatePageBody,
  MakeTemplateBody,
  TemplateListItem,
  CreatedApiToken,
  CreatePageBody,
  CreateSavedSearchBody,
  CreateSpaceGitBody,
  DecideAccessRequestBody,
  GitCredentialInfo,
  GitProviderRepos,
  GitRepoTreeResponse,
  ImportJob,
  InviteInfo,
  InvitePublicInfo,
  MentionableUser,
  MovePageBody,
  NotificationListResponse,
  PageDoc,
  PageAccessInfo,
  PageAtShaResponse,
  PageHistoryEntry,
  PageChangeInfo,
  PageMeta,
  PagePropertiesResponse,
  PageTimerActionBody,
  PageTimerResponse,
  PublicAssistantConversation,
  PublicAssistantRunBody,
  PublicAssistantRunStarted,
  PublicPagePayload,
  PublicSiteInfo,
  PutAppearanceBody,
  ReplaceFilePageResponse,
  RenamePageBody,
  RenameTagBody,
  RenameTagResult,
  RepoBranches,
  ResetToRemoteResponse,
  ResolveGitConflictResponse,
  GitConflictChoice,
  SavedSearch,
  SavedSearchesResponse,
  SearchHit,
  SendAssistantMessageBody,
  AssistantWarmBody,
  ShareLinkInfo,
  SharedPagePayload,
  SpaceInfo,
  SpacePropertyTypesResponse,
  SpaceTagsResponse,
  SpaceWithVaultNote,
  UpdateScanSettingsBody,
  SpaceGitInfo,
  SpacePublicSettings,
  SpacePublicSettingsResponse,
  SpaceAppearanceResponse,
  SiteAssetInfo,
  SpaceMemberInfo,
  SpaceMembersResponse,
  SpaceGroupMemberInfo,
  GroupInfo,
  GroupDetail,
  CreateGroupBody,
  UpdateGroupBody,
  SpaceRole,
  SpaceVisibility,
  SpaceAssetMode,
  UploadAssetResponse,
  Stars,
  StartAssistantRunResponse,
  SubmitFormBody,
  SubmitFormResponse,
  TableColumn,
  TableRow,
  TableView,
  TagPagesResponse,
  TrashListResponse,
  TrashRestoreResponse,
  TreeNode,
  UiLanguage,
  UpdatePageBody,
  UpdatePageAccessBody,
  UpdatePagePropertiesBody,
  UpdateVerificationBody,
  VerificationResponse,
  UpdatePropertyTypesBody,
  UndoPageChangeResponse,
  User,
  UserAccessResponse,
  ValidateRecentPagesBody,
} from '@shared/contracts';

// contracts.ts exports these body shapes as zod schemas only (no `z.infer`
// type alias, unlike e.g. CreatePageBody) — deriving the types here keeps
// them in lockstep with the schema SERVER actually validates against,
// rather than hand-duplicating the shape.
type SetupBody = z.infer<typeof setupBodySchema>;
type CreateUserBody = z.infer<typeof createUserBodySchema>;
type UpdateUserBody = z.infer<typeof updateUserBodySchema>;
type UpdateMyPreferencesBody = z.infer<typeof updateMyPreferencesBodySchema>;
type ListBranchesBody = z.infer<typeof listBranchesBodySchema>;
type ConnectSpaceGitBody = z.infer<typeof connectSpaceGitBodySchema>;
type CreateApiTokenBody = z.infer<typeof createApiTokenBodySchema>;
type CreateShareLinkBody = z.infer<typeof createShareLinkBodySchema>;
type CreateInviteBody = z.infer<typeof createInviteBodySchema>;
type AcceptInviteBody = z.infer<typeof acceptInviteBodySchema>;
type SaveGitCredentialBody = z.infer<typeof saveGitCredentialBodySchema>;
type AccessBulkBody = z.infer<typeof accessBulkBodySchema>;
type UpdateSpaceVisibilityBody = z.infer<typeof updateSpaceVisibilityBodySchema>;

export class ApiError extends Error {
  status: number;
  /**
   * The full parsed JSON error body, when there was one — added for forms'
   * submit (`{ error, fields }`, per-column validation messages); every
   * existing catch site only ever read `.message`/`.status`, so this is a
   * purely additive, optional field.
   */
  body?: unknown;
  /** Seconds from the response's `Retry-After` header, when the server sent one (public routes only; see publicRequest). */
  retryAfter?: number;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/**
 * Fired on window whenever any request comes back 401 (no/invalid session —
 * distinct from 403, insufficient role, which is just a normal error). This
 * is a plain DOM event rather than an imported callback specifically so
 * markdown/'s own standalone fetch (see index.tsx's click handler) can raise
 * it too without creating an app/ <-> markdown/ import edge — see that
 * file's comment for why that edge would be a real circular-import risk.
 */
export const UNAUTHORIZED_EVENT = 'folio:unauthorized';
/** Tells the sidebar that a successful structural mutation may have changed the personal undo stack. */
export const PAGE_CHANGES_EVENT = 'folio:page-changes';

function notifyPageChanges(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(PAGE_CHANGES_EVENT));
}

/**
 * Statuses worth retrying: the PaaS proxy's own transient failures while a
 * container restarts mid-deploy (~30–60s window), not anything the app
 * server itself returned deliberately. Exported for the retry unit test.
 */
export function shouldRetry(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/**
 * Pause before each retry attempt (index 0 = before the 2nd attempt, etc.),
 * chosen to span a typical redeploy restart window: 400ms + 1s + 2.5s ≈
 * 3.9s of retrying on top of the original attempt, 4 attempts total.
 * Exported for the retry unit test.
 */
export const retryDelays = [400, 1000, 2500];

const IDEMPOTENT_METHODS = new Set(['GET', 'PUT', 'DELETE']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A network-level failure (offline, DNS, connection reset) — fetch rejects with this rather than resolving with a bad status. */
function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError;
}

/** Filters shared by the admin assistant-analytics lists; empty values are left out of the query string. */
export interface AdminAssistantFilters {
  space?: string;
  userId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

function queryString(filters?: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters ?? {})) if (value !== undefined && value !== '') params.set(key, String(value));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/** `?space=<slug>` for the assistant routes that can resolve a space's shared key; empty without a space. */
function spaceQuery(space?: string | null): string {
  return space ? `?space=${encodeURIComponent(space)}` : '';
}

function pageTimerUrl(target: { pageId?: string; space: string }): string {
  return target.pageId ? `/api/pages/${encodeURIComponent(target.pageId)}/timer` : `/api/spaces/${encodeURIComponent(target.space)}/timer`;
}

/** The body of an artifact import: JSON, or multipart when a file rides along (the scalar fields become form fields). */
function artifactBody(fields: Partial<ArtifactPublishBody>, file?: File): BodyInit {
  if (!file) return JSON.stringify(fields);
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    body.append(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  body.append('file', file, file.name);
  return body;
}

async function request<T>(input: string, init?: RequestInit, offlineAccount?: string): Promise<T> {
  if (offlineAccount !== undefined) {
    init = { ...init, cache: 'no-store', redirect: 'error', headers: { ...init?.headers, [OFFLINE_READER_ACCOUNT_HEADER]: offlineAccount } };
  }
  // FormData (asset upload) must NOT get a hand-set content-type — fetch
  // sets its own `multipart/form-data; boundary=...` from the FormData body,
  // and overriding it to application/json would break the upload server-side.
  const isFormData = typeof FormData !== 'undefined' && init?.body instanceof FormData;
  const headers = init?.body && !isFormData ? { 'content-type': 'application/json', ...init.headers } : init?.headers;
  // Retry only idempotent methods (a retried POST could create a duplicate)
  // with a replayable body (a FormData body may have already been consumed
  // by the failed attempt's upload stream).
  const retryEligible = IDEMPOTENT_METHODS.has((init?.method ?? 'GET').toUpperCase()) && !isFormData;

  let res: Response;
  let attempt = 0;
  for (;;) {
    try {
      res = await fetch(input, { ...init, headers });
      // Any answer at all — a 403 included — proves the server is reachable;
      // only a 5xx from the proxy says otherwise (offline/connectivity.ts).
      reportRequest(res.status < 500);
    } catch (error) {
      if (isNetworkError(error)) reportRequest(false);
      // Retrying is for a hiccup. With the connection known to be down it is
      // four seconds of «Loading…» in front of an answer that is already
      // known (the owner, 29.09.2026: "if a page is not available offline,
      // say so, not 'loading'").
      if (retryEligible && isNetworkError(error) && attempt < retryDelays.length && getConnectivity() !== 'offline') {
        await sleep(retryDelays[attempt]);
        attempt++;
        continue;
      }
      throw error;
    }
    // A 503 with Retry-After is the app's own deliberate answer (a page still saving), not the proxy's restart hiccup.
    const deliberate = res.headers?.get?.('Retry-After') != null;
    if (!res.ok && retryEligible && shouldRetry(res.status) && !deliberate && attempt < retryDelays.length) {
      await sleep(retryDelays[attempt]);
      attempt++;
      continue;
    }
    break;
  }
  if (!res.ok) {
    let message = res.statusText || `HTTP ${res.status}`;
    let parsedBody: unknown;
    try {
      parsedBody = (await res.json()) as { error?: string };
      const errorField = (parsedBody as { error?: string } | undefined)?.error;
      if (errorField) message = errorField;
    } catch {
      // Response wasn't JSON (or was empty) — keep the statusText fallback.
    }
    if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new ApiError(res.status, message, parsedBody);
  }
  if (offlineAccount !== undefined && res.headers.get(OFFLINE_READER_ACCOUNT_HEADER) !== offlineAccount) {
    // A server that predates account-bound reads cannot provide a verifiable snapshot.
    throw new Error('The server could not confirm the offline reader account.');
  }
  if (res.status === 204) return undefined as T;
  try {
    return (await res.json()) as T;
  } catch {
    // 2xx with an empty/non-JSON body (e.g. a bare "OK" from login/logout) —
    // callers that need data re-fetch the canonical GET afterward anyway.
    return undefined as T;
  }
}

/**
 * GET for the anonymous `/api/public/**` routes (published spaces). Deliberately NOT
 * request(): a visitor of a public site has no session, so a 401/404 here means "this
 * is not (or no longer) a public site", not "log in again" — request() would fire
 * UNAUTHORIZED_EVENT and, on a surface inside AuthProvider, bounce to the login screen.
 * No retries either: a 404 is an answer, and the pages are cheap to ask for again.
 */
async function publicGet<T>(input: string): Promise<T> {
  return publicRequest<T>(input, { credentials: 'same-origin' });
}

/**
 * POST for the anonymous `/api/public/**` routes (the visitors' Ask AI): publicGet's rules — no
 * UNAUTHORIZED_EVENT, no retries (a retried POST could start a second run) — plus the 429's `Retry-After`
 * on the thrown ApiError, so the panel can say when to come back.
 */
async function publicPost<T>(input: string, body: unknown): Promise<T> {
  return publicRequest<T>(input, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function publicRequest<T>(input: string, init: RequestInit): Promise<T> {
  const res = await fetch(input, init);
  if (!res.ok) {
    let message = res.statusText || `HTTP ${res.status}`;
    let parsedBody: unknown;
    try {
      parsedBody = await res.json();
      const errorField = (parsedBody as { error?: string } | undefined)?.error;
      if (errorField) message = errorField;
    } catch {
      // Not JSON — keep the status fallback.
    }
    const error = new ApiError(res.status, message, parsedBody);
    const retryAfter = Number(res.headers?.get?.('Retry-After'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfter = retryAfter;
    throw error;
  }
  return (await res.json()) as T;
}

/** GET /api/pages/:id/properties (`etag` — sha1 of the front matter block, null for a file without one — goes back as the PUT's lock). */
export type PagePropertiesPayload = PagePropertiesResponse;

/**
 * Tree response, loosely typed: the DEV-PLAN leaves it up to the server
 * whether the space-root index page is exposed as `tree[0]` or as a
 * separate `home` field, so the sidebar handles both shapes defensively.
 */
export interface TreeResponse {
  tree: TreeNode[];
  home?: TreeNode;
}

/**
 * GET /api/admin/spaces row shape (round 22, SERVER item 3 — not yet in
 * shared/contracts.ts). `username` mirrors User's own optional @handle field.
 */
export interface AdminSpaceMember {
  userId: string;
  name: string;
  email: string;
  username?: string;
  role: SpaceRole;
}

export interface AdminSpaceInfo {
  slug: string;
  name: string;
  kind: 'local' | 'remote';
  pageCount: number;
  members: AdminSpaceMember[];
  /** Round 27 (access and rights): mirrors server/routes.ts's AdminSpaceInfo — see docs/spec-access.md §8. */
  visibility: SpaceVisibility;
  /** Round 27: members.filter(m => m.role === 'admin').length, precomputed server-side. */
  adminCount: number;
  git: SpaceGitInfo;
  /** The upgrade to file owners failed here: the space follows the older rule until a retry. */
  fileUpgradeFailed?: boolean;
}

/**
 * Round 26 (DATA TABLES) — `GET /api/tables/:pageId`'s response, mirroring
 * server/tables/service.ts's own `TableSnapshot`. Not in shared/contracts.ts:
 * the round's brief keeps the table REST envelopes in server/tables/routes.ts
 * (only the table DOMAIN types — TableDoc/TableColumn/TableView/TableRow —
 * are contract-level), so this follows AdminSpaceInfo's precedent above.
 *
 * Note `meta` is the PAGE's meta (id/space/path/title/icon/kind), NOT
 * TableDoc['meta']; the table's own head/tail prose isn't in this envelope,
 * which is why the live surface reads the document from the CRDT and uses
 * this only for page identity — see routes/PageContent.tsx.
 */
export interface TableSnapshot {
  meta: PageMeta;
  columns: TableColumn[];
  views: TableView[];
  rows: TableRow[];
}

export const api = {
  /**
   * Instance-wide config (create-space prefill, whether "Connect with GitHub"
   * is configured). Callers must degrade silently on a 404/error (no toast:
   * no prefill, no GitHub button), so every field is treated as optional.
   */
  getConfig: () => request<Partial<FolioConfig>>('/api/config'),

  listSpaces: () => request<{ spaces: SpaceInfo[] }>('/api/spaces'),
  listOfflineSpaces: (account: string) => request<{ spaces: SpaceInfo[] }>('/api/spaces', undefined, account),

  /** Round 3: empty space (name only) or git-backed (repoUrl/branch/rootPath/token) — same endpoint, richer body. */
  createSpace: (body: CreateSpaceGitBody) =>
    request<SpaceWithVaultNote>('/api/spaces', { method: 'POST', body: JSON.stringify(body) }),

  getSpaceImportProgress: (id: string) =>
    request<import('@shared/contracts').SpaceImportProgress>(`/api/spaces/import-progress/${encodeURIComponent(id)}`),

  /**
   * Round 5 follow-up: branch autocomplete for the create-space git tab.
   * Caller must degrade to free-text silently on a 404/error — this
   * endpoint is new (SERVER adding it alongside the contract).
   */
  listBranches: (body: ListBranchesBody) =>
    request<RepoBranches>('/api/git/branches', { method: 'POST', body: JSON.stringify(body) }),

  /**
   * The page tree, re-sorted per level by sidebar/reorderPages' own
   * `sortTreeSiblings` — see its doc comment for why the server's `(order,
   * title)` sort is not the final word (a directory with no index.md has
   * nowhere to persist an order, so it must not be flushed to the end of its
   * level the moment a sibling page gets one). Done HERE, at the single
   * fetch point every caller shares, rather than per-consumer: the sidebar,
   * the folder listing and the reorder/drag math must all index into the
   * same sibling arrays or "one slot down" means different things to each.
   */
  getTree: async (space: string): Promise<TreeResponse> => {
    const data = await request<TreeResponse>(`/api/spaces/${encodeURIComponent(space)}/tree`);
    return { ...data, tree: sortTreeSiblings(data.tree) };
  },

  validateRecentPages: (body: ValidateRecentPagesBody) =>
    request<{ valid: string[] }>('/api/pages/validate-recents', { method: 'POST', body: JSON.stringify(body) }),

  /** Manual sync (commit+pull+push); 409 while a conflict is unresolved. Body isn't relied on — callers re-fetch ['spaces'] after. */
  syncSpace: (space: string) => request<{ git: SpaceGitInfo }>(`/api/spaces/${encodeURIComponent(space)}/sync`, { method: 'POST' }),

  /**
   * "Take the version from Git" — throws away everything local for the space and
   * matches origin/<branch> exactly, keeping a backup branch server-side.
   * Space-admin-gated (see server/routes.ts's own guard comment). Callers
   * re-fetch ['spaces'] and ['tree', space] after, same as syncSpace/
   * connectGitSpace.
   */
  resetSpaceToRemote: (space: string) =>
    request<ResetToRemoteResponse>(`/api/spaces/${encodeURIComponent(space)}/git/reset-to-remote`, { method: 'POST' }),
  resolveGitConflict: (space: string, path: string, choice: GitConflictChoice) =>
    request<ResolveGitConflictResponse>(`/api/spaces/${encodeURIComponent(space)}/git/resolve-conflict`, {
      method: 'POST',
      body: JSON.stringify({ path, choice }),
    }),

  /**
   * "Connect git" on an already-existing LOCAL space (ConnectGitDialog).
   * 409 when the target repository isn't empty — the space's own local
   * content/history is never touched in that case (see server/storage.ts's
   * connectSpaceToRepo doc comment). Returns the updated SpaceInfo on
   * success — callers re-fetch ['spaces'] regardless, same as syncSpace.
   */
  /** How many restricted pages would stay on the server when the space is connected to git (instance admin). */
  getRestrictedGitCount: (space: string) => request<{ pages: number }>(`/api/spaces/${encodeURIComponent(space)}/git/restricted-count`),
  connectGitSpace: (space: string, body: ConnectSpaceGitBody) =>
    request<SpaceInfo>(`/api/spaces/${encodeURIComponent(space)}/connect-git`, { method: 'POST', body: JSON.stringify(body) }),

  /** Replaces the https token of a connected space (GitTokenDialog); 400 when Folio cannot push to the repository with the token (refused or unreachable), the old token stays. */
  setSpaceGitToken: (space: string, token: string) =>
    request<void>(`/api/spaces/${encodeURIComponent(space)}/git/token`, { method: 'PUT', body: JSON.stringify({ token }) }),
  /** The same with a token saved in "Git access"; 404 when it was saved for another host than the space's repository. */
  applySavedGitToken: (space: string, credentialId: string) =>
    request<void>(`/api/spaces/${encodeURIComponent(space)}/git/token`, { method: 'PUT', body: JSON.stringify({ credentialId }) }),

  /** POST /api/spaces/:space/writing-rules — the starter `.agent/writing-rules.md` (space admins; 409 when it already exists). */
  createWritingRules: async (space: string) => {
    const page = await request<PageMeta>(`/api/spaces/${encodeURIComponent(space)}/writing-rules`, { method: 'POST' });
    notifyPageChanges();
    return page;
  },

  createPage: async (body: CreatePageBody, offlineAccount?: string) => {
    const page = await request<PageMeta>('/api/pages', { method: 'POST', body: JSON.stringify(body) }, offlineAccount);
    notifyPageChanges();
    return page;
  },

  getPage: (id: string, offlineAccount?: string) => request<PageDoc>(`/api/pages/${encodeURIComponent(id)}`, undefined, offlineAccount),

  /** Obsidian canvas: what "Convert to Folio board" would lose (nothing is written). */
  getCanvasConversionReport: (id: string) => request<CanvasConversionReport>(`/api/pages/${encodeURIComponent(id)}/canvas/convert`),

  /** Obsidian canvas: a NEW board made from it, one commit; the canvas stays as it is. */
  convertCanvas: async (id: string, body: CanvasConvertBody) => {
    const result = await request<CanvasConvertResult>(`/api/pages/${encodeURIComponent(id)}/canvas/convert`, { method: 'POST', body: JSON.stringify(body) });
    notifyPageChanges();
    return result;
  },

  /**
   * The only way a pdf/office page is created from the UI (createPage above
   * rejects kind:'pdf'/'office' server-side — see server/storage.ts's
   * createPage doc comment). Same multipart shape as uploadAsset, plus an
   * optional "parentPath" text field the server reads off the file part's
   * own `.fields` (see POST /api/spaces/:space/file's doc comment).
   */
  uploadFile: async (space: string, parentPath: string, file: File) => {
    const body = new FormData();
    if (parentPath) body.append('parentPath', parentPath);
    body.append('file', file, file.name);
    const page = await request<PageMeta>(`/api/spaces/${encodeURIComponent(space)}/file`, { method: 'POST', body });
    notifyPageChanges();
    return page;
  },

  /**
   * Artifacts: POST /api/spaces/:space/artifacts creates a page of kind 'artifact' from JSON (a link, embed code or pasted
   * HTML) or, with a `file`, from multipart (.html/.htm/.zip/.svg/.md; the other fields ride along as form fields).
   * PUT /api/pages/:id/artifact replaces the bundle of an existing one (same bodies, `parentPath` ignored). An import the
   * server refuses answers 422 with `{ code: ArtifactErrorCode, message }` — see ApiError.body.
   */
  publishArtifact: async (space: string, body: ArtifactPublishBody, file?: File) => {
    const result = await request<ArtifactPublishResult>(`/api/spaces/${encodeURIComponent(space)}/artifacts`, { method: 'POST', body: artifactBody(body, file) });
    notifyPageChanges();
    return result;
  },
  replaceArtifact: async (id: string, body: Partial<ArtifactPublishBody>, file?: File) => {
    const result = await request<ArtifactPublishResult>(`/api/pages/${encodeURIComponent(id)}/artifact`, { method: 'PUT', body: artifactBody(body, file) });
    notifyPageChanges();
    return result;
  },
  /** GET /api/pages/:id/artifact/download — the bundle as a .zip. */
  artifactDownloadUrl: (id: string) => `/api/pages/${encodeURIComponent(id)}/artifact/download`,
  /** The reader's saved state of an artifact (signed-in readers only). */
  getArtifactState: (id: string) => request<ArtifactState>(`/api/pages/${encodeURIComponent(id)}/artifact/state`),
  putArtifactState: (id: string, body: ArtifactStatePut) =>
    request<ArtifactState>(`/api/pages/${encodeURIComponent(id)}/artifact/state`, { method: 'PUT', body: JSON.stringify(body) }),

  /**
   * POST /api/pages/:id/file — replaces the file of an existing pdf/office page
   * with a new version (same multipart shape and limits as uploadFile). The
   * page keeps its id, slug and place; the response carries `previousSha`, the
   * commit to restore for an "Undo".
   */
  replacePageFile: async (id: string, file: File) => {
    const body = new FormData();
    body.append('file', file, file.name);
    const page = await request<ReplaceFilePageResponse>(`/api/pages/${encodeURIComponent(id)}/file`, { method: 'POST', body });
    notifyPageChanges();
    return page;
  },

  /**
   * GET /api/pages/:id/file — inline by default; `?download=1` for the toolbar's "Download" button. Serves both pdf and office (docx/xlsx/pptx) pages.
   * `version` (the page's updatedAt) is appended as a cache-buster so a replaced file is never shown from a cached copy of the old one.
   */
  pageFileUrl: (id: string, download?: boolean, version?: string) => {
    const params: string[] = [];
    if (download) params.push('download=1');
    if (version) params.push(`v=${encodeURIComponent(version)}`);
    return `/api/pages/${encodeURIComponent(id)}/file${params.length ? `?${params.join('&')}` : ''}`;
  },

  /** GET /api/pages/:id/history/:sha/file — a file page's bytes as of one commit. */
  pageHistoryFileUrl: (id: string, sha: string, download?: boolean) =>
    `/api/pages/${encodeURIComponent(id)}/history/${encodeURIComponent(sha)}/file${download ? '?download=1' : ''}`,

  /** What restricting the page would leave visible on other pages, and which pages would stop showing its files. */
  previewRestrict: (id: string) => request<{ staysVisible: number; stopsShowing: number }>(`/api/pages/${encodeURIComponent(id)}/files/restrict-preview`),

  /** The page's own files that other pages show. */
  getShownFiles: (id: string) =>
    request<{ files: number; items: Array<{ path: string; pageId: string; title: string }>; hiddenPages: number }>(`/api/pages/${encodeURIComponent(id)}/files/shown`),

  /** Stops page `target` showing a file of page `id`. */
  stopShowingFile: (id: string, href: string, target: string) =>
    request<{ revoked: boolean }>(`/api/pages/${encodeURIComponent(id)}/files`, { method: 'DELETE', body: JSON.stringify({ href, pageId: target }) }),

  getPageAccess: (id: string) => request<PageAccessInfo>(`/api/pages/${encodeURIComponent(id)}/access`),

  /**
   * Fix/share-identity: the caller's own effective role on `id`, straight
   * from the session cookie — `null` if that session grants no access at
   * all (the correct answer for "this page isn't mine", not an error). Lets
   * a share-link board/doc view (which has a real pageId but no other way to
   * ask "does MY session — not the link's own mode — actually let me edit
   * this") match exactly what the collab socket will grant, instead of
   * guessing from the share link's static mode alone.
   */
  /** GET /api/spaces/:space/moved-page/:id - the page of `space` an id that no longer exists used to mean (404 when none). */
  getMovedPage: (space: string, id: string) =>
    request<PageMeta>(`/api/spaces/${encodeURIComponent(space)}/moved-page/${encodeURIComponent(id)}`),

  getMyPageRole: (id: string, offlineAccount?: string, signal?: AbortSignal) => request<{ role: SpaceRole | null }>(`/api/pages/${encodeURIComponent(id)}/my-role`, { signal }, offlineAccount),

  updatePageAccess: (id: string, body: UpdatePageAccessBody) =>
    request<PageAccessInfo>(`/api/pages/${encodeURIComponent(id)}/access`, { method: 'PUT', body: JSON.stringify(body) }),

  updatePage: (id: string, body: UpdatePageBody) =>
    request<PageMeta>(`/api/pages/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),

  /**
   * Round 22 (SHELL-1, tree-order): sets one page's explicit sibling order —
   * used by the tree row "…" menu's Up/Down and by dropping a dragged row
   * (see sidebar/reorderPages.ts for the algorithm that decides which id(s)
   * to call this for). Reuses the plain page PUT rather than a new route,
   * same as icon/cover already do for a partial update.
   *
   * Live for all three page kinds now that boards and tables have somewhere
   * to persist an order: a doc's frontmatter `order`, a board's
   * `<!-- folio-order: N -->` svg comment, a table's own frontmatter `order`
   * key (server/storage.ts's setDocOrder / setBoardOrder / setTableOrder).
   */
  reorderPage: (id: string, order: number) =>
    request<PageMeta>(`/api/pages/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ order }) }),

  movePage: async (id: string, body: MovePageBody) => {
    const page = await request<PageMeta>(`/api/pages/${encodeURIComponent(id)}/move`, { method: 'POST', body: JSON.stringify(body) });
    notifyPageChanges();
    return page;
  },

  copyPage: async (id: string, body: CopyPageBody) => {
    const page = await request<PageMeta>(`/api/pages/${encodeURIComponent(id)}/copy`, { method: 'POST', body: JSON.stringify(body) });
    notifyPageChanges();
    return page;
  },

  /** The page copied next to itself, whole subtree included — see server/storage.ts's duplicatePage. */
  duplicatePage: async (id: string, body: DuplicatePageBody) => {
    const page = await request<PageMeta>(`/api/pages/${encodeURIComponent(id)}/duplicate`, { method: 'POST', body: JSON.stringify(body) });
    notifyPageChanges();
    return page;
  },

  renamePage: async (id: string, body: RenamePageBody) => {
    const page = await request<PageMeta>(`/api/pages/${encodeURIComponent(id)}/rename`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    notifyPageChanges();
    return page;
  },

  /**
   * Round 22 (SHELL-4/SERVER slug-api): renames the page's own file/directory
   * segment (the URL-facing "slug"), distinct from `renamePage`'s H1/display
   * title. `id` never changes. SERVER is building this in parallel — see
   * sidebar/ChangeSlugDialog.tsx for the 409 (slug taken) / 404 (endpoint not
   * live yet) handling this caller does around the call.
   */
  changePageSlug: async (id: string, slug: string) => {
    const page = await request<PageMeta>(`/api/pages/${encodeURIComponent(id)}/slug`, { method: 'POST', body: JSON.stringify({ slug }) });
    notifyPageChanges();
    return page;
  },

  /** The personal stack of structural changes in the current space, newest first. */
  listPageChanges: (space: string) =>
    request<{ changes: PageChangeInfo[] }>(`/api/spaces/${encodeURIComponent(space)}/changes?limit=10`),

  /** Undoes the chosen change of one's own, if its target state has not become incompatible since. */
  undoPageChange: (space: string, id: string) =>
    request<UndoPageChangeResponse>(`/api/spaces/${encodeURIComponent(space)}/changes/${encodeURIComponent(id)}/undo`, { method: 'POST' }),

  deletePage: (id: string) => request<{ ok: true }>(`/api/pages/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /**
   * GET /api/search — `q` may carry the v2 operators (tag:, kind:, status:, in:, prop:, "phrase", -word; see SearchQueryAst in contracts.ts).
   * An empty `space` searches every space the caller can see; `limit`/`offset` page the hits.
   */
  search: (q: string, space: string, options: { limit?: number; offset?: number } = {}) =>
    request<{ hits: SearchHit[] }>(
      `/api/search?q=${encodeURIComponent(q)}&space=${encodeURIComponent(space)}${queryString(options).replace('?', '&')}`,
    ),

  // ---------- Obsidian Bases (16.10.2026): `.base` pages ----------

  /** GET /api/pages/:id/base — one view's rows (viewer+). */
  getBase: (id: string, opts: { view?: string; offset?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.view !== undefined) q.set('view', opts.view);
    if (opts.offset) q.set('offset', String(opts.offset));
    if (opts.limit) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return request<import('@shared/bases/types').BaseQueryResponse>(`/api/pages/${encodeURIComponent(id)}/base${qs ? `?${qs}` : ''}`);
  },
  /** GET /api/pages/:id/base/source — the YAML, its parse and etag (viewer+). */
  getBaseSource: (id: string) => request<import('@shared/bases/types').BaseSourceResponse>(`/api/pages/${encodeURIComponent(id)}/base/source`),
  /** PUT /api/pages/:id/base — editor+; 409 (ApiError.body = the current source) when the file changed since `etag`. */
  updateBase: (id: string, body: import('@shared/bases/types').BaseWriteBody) =>
    request<import('@shared/bases/types').BaseSourceResponse>(`/api/pages/${encodeURIComponent(id)}/base`, { method: 'PUT', body: JSON.stringify(body) }),
  /** POST /api/spaces/:space/base/preview — a ```base block (or a draft) run for the reader; `pageId` is `this`. */
  previewBase: (space: string, body: import('@shared/bases/types').BasePreviewBody) =>
    request<import('@shared/bases/types').BaseQueryResponse>(`/api/spaces/${encodeURIComponent(space)}/base/preview`, { method: 'POST', body: JSON.stringify(body) }),

  // ---------- Obsidian wave 3: properties (front matter), tags, saved searches ----------

  /** PUT /api/pages/:id/verification — editor+: the owner, the review date and "Mark as verified" (shared/verification.ts). */
  updateVerification: (id: string, body: UpdateVerificationBody) =>
    request<VerificationResponse>(`/api/pages/${encodeURIComponent(id)}/verification`, { method: 'PUT', body: JSON.stringify(body) }),

  /** GET /api/pages/:id/properties — viewer+. */
  getPageProperties: (id: string) => request<PagePropertiesPayload>(`/api/pages/${encodeURIComponent(id)}/properties`),

  /**
   * PUT /api/pages/:id/properties — editor+; replaces the editable keys with `properties` (a missing key is removed, `id` never changes).
   * 409 = the front matter changed since `etag` was read. The answer is the page's new state (same shape as the GET) when the server sends it.
   */
  updatePageProperties: (id: string, body: UpdatePagePropertiesBody) =>
    request<PagePropertiesPayload | undefined>(`/api/pages/${encodeURIComponent(id)}/properties`, { method: 'PUT', body: JSON.stringify(body) }),

  /** GET /api/spaces/:space/property-types — viewer+; the space's typed keys, where they came from, and every key seen in its front matter. */
  getSpacePropertyTypes: (space: string) =>
    request<SpacePropertyTypesResponse>(`/api/spaces/${encodeURIComponent(space)}/property-types`),

  /** PUT /api/spaces/:space/property-types — space admin; writes `.folio/properties.json` (one commit). */
  updateSpacePropertyTypes: (space: string, body: UpdatePropertyTypesBody) =>
    request<SpacePropertyTypesResponse>(`/api/spaces/${encodeURIComponent(space)}/property-types`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  /** GET /api/spaces/:space/tags — viewer+; every tag the caller can see with its page count. */
  getSpaceTags: (space: string) => request<SpaceTagsResponse>(`/api/spaces/${encodeURIComponent(space)}/tags`),

  /**
   * GET /api/spaces/:space/graph — viewer+; the space's link graph (pages the caller can open), with tag/file/ghost
   * nodes and the page tree's edges (shown or not by the client's "Tree structure" toggle, without a refetch).
   */
  getSpaceGraph: (space: string) =>
    request<import('@shared/contracts').GraphResponse>(`/api/spaces/${encodeURIComponent(space)}/graph?tags=1&files=1&unresolved=1&tree=1`),

  /** GET /api/pages/:id/graph — viewer+ on the page; its neighbourhood within `depth` hops (tree neighbours too with `tree`). */
  getPageGraph: (id: string, depth: number, direction: 'both' | 'in' | 'out' = 'both', tree = true) =>
    request<import('@shared/contracts').GraphResponse>(
      `/api/pages/${encodeURIComponent(id)}/graph?depth=${depth}&direction=${direction}&tags=1&files=1&unresolved=1&tree=${tree ? 1 : 0}`,
    ),

  /** GET /api/spaces/:space/tags/:tag/pages — the pages carrying a tag (children included); `/` of the tag stays a path separator. */
  getTagPages: (space: string, tag: string, options: { limit?: number; offset?: number } = {}) =>
    request<TagPagesResponse>(
      `/api/spaces/${encodeURIComponent(space)}/tags/${tag.split('/').map(encodeURIComponent).join('/')}/pages${queryString(options)}`,
    ),

  /** POST /api/spaces/:space/tags/rename — editor+; one commit rewrites `#from` (and `#from/…`) in every page the caller may edit. */
  renameTag: (space: string, body: RenameTagBody) =>
    request<RenameTagResult>(`/api/spaces/${encodeURIComponent(space)}/tags/rename`, { method: 'POST', body: JSON.stringify(body) }),

  /** GET /api/me/saved-searches. */
  listSavedSearches: () => request<SavedSearchesResponse>('/api/me/saved-searches'),

  /** POST /api/me/saved-searches — at most 50 per user. */
  createSavedSearch: (body: CreateSavedSearchBody) =>
    request<SavedSearch>('/api/me/saved-searches', { method: 'POST', body: JSON.stringify(body) }),

  /** DELETE /api/me/saved-searches/:id → 204. */
  deleteSavedSearch: (id: string) => request<void>(`/api/me/saved-searches/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  resolve: (space: string, path: string) =>
    request<PageMeta>(`/api/resolve?space=${encodeURIComponent(space)}&path=${encodeURIComponent(path)}`),

  // ---------- data tables (round 26) ----------

  /**
   * Whole table in one response, up to the hard row limit (spec §8/§13).
   * The live surface edits through the CRDT, not through this — see
   * routes/PageContent.tsx — so this is used for page identity and as the
   * non-collab read path.
   */
  setTableCell: (pageId: string, rowId: string, columnId: string, value: TableRow['values'][string]) =>
    request<TableRow>(`/api/tables/${encodeURIComponent(pageId)}/rows/${encodeURIComponent(rowId)}`, {
      method: 'PATCH', body: JSON.stringify({ values: { [columnId]: value } }),
    }),

  getTable: (pageId: string) => request<TableSnapshot>(`/api/tables/${encodeURIComponent(pageId)}`),

  /**
   * Round FORMS follow-up ("+ Add field"): creates a column on a table from
   * a DIFFERENT page (the paired form's own definition editor), which has no
   * live collab room of its own to piggyback a Y.Doc edit through — the
   * plain REST path (server/tables/service.ts#addColumn) is the right one
   * here, and it's the SAME function the table's own live AddColumnButton
   * reaches when no collab room is open (server/tables/service.ts#applyPatch
   * routes through the live doc automatically when one *is* open elsewhere),
   * so this is still the one writer, never a second one.
   */
  addTableColumn: (tableId: string, name: string, type: TableColumn['type'], options?: TableColumn['options']) =>
    request<TableColumn>(`/api/tables/${encodeURIComponent(tableId)}/columns`, {
      method: 'POST',
      body: JSON.stringify({ name, type, options }),
    }),

  // ---------- forms ----------

  /** "Create a form" on an existing table page — writes a paired `<slug>.form.md` with fields derived from its columns (server/storage.ts#createFormFromTable). */
  createFormFromTable: async (tableId: string) => {
    const page = await request<PageMeta>(`/api/pages/${encodeURIComponent(tableId)}/create-form`, { method: 'POST' });
    notifyPageChanges();
    return page;
  },

  /**
   * The paired table's page id, resolved SERVER-side (server/forms/
   * service.ts#resolvePairedTableId) rather than via a client-side
   * `resolve(space, form.table)` path lookup — that path can go stale (a
   * move/slug rename on either side of the pair, or an ancestor directory of
   * either) and nothing rewrote it; this resolves by the pair's actual tree
   * position when the stored path no longer matches, and self-heals it for
   * next time. A genuine 404 here means the table really is gone.
   */
  resolveFormTable: (formId: string) => request<{ id: string }>(`/api/forms/${encodeURIComponent(formId)}/table`),

  /**
   * POST /api/forms/:id/submit — OUTSIDE the session-required scope on the
   * server (server/forms/routes.ts): a signed-in member's cookie still rides
   * along automatically (credentials: 'include', same as every other call
   * through `request` below), and an anonymous share guest sends
   * `shareToken` instead. A 400 carries `fields` (per-column validation
   * errors) — thrown as `ApiError` like any other failure; callers read
   * `(err as ApiError).body?.fields` for the inline per-field messages.
   */
  submitForm: (formId: string, body: SubmitFormBody) =>
    request<SubmitFormResponse>(`/api/forms/${encodeURIComponent(formId)}/submit`, { method: 'POST', body: JSON.stringify(body) }),

  /**
   * Who can be named in a `user` column (round 26) — the same round-15
   * endpoint the editor's `@` picker reads through its own in-memory cache
   * (editor/mention-index.ts). Fetched here through react-query instead of
   * that cache so app/ doesn't take an import edge on editor/'s internals.
   */
  listMentionable: (space: string) =>
    request<{ users: MentionableUser[] }>(`/api/spaces/${encodeURIComponent(space)}/mentionable`),

  // ---------- auth (round 2) ----------

  /** Public. Drives the client auth gate: needsSetup | logged out | logged in. */
  getAuthState: () => request<AuthState>('/api/auth/state', { cache: 'no-store', headers: visitorHeaders() }),

  /** First-run only (409 once a user exists). The response body isn't relied on — callers re-fetch auth state after. */
  setupInstance: (body: SetupBody) =>
    request<unknown>('/api/auth/setup', { method: 'POST', body: JSON.stringify(body) }),

  /** `local`: from /login?local — an instance admin's break-glass password sign-in where single sign-on is enforced. */
  login: (email: string, password: string, local?: boolean) =>
    request<unknown>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password, ...(local ? { local: true } : {}) }), headers: visitorHeaders() }),

  /** Public: which single sign-on provider an email's domain goes to (email-first login). */
  ssoDiscover: (email: string) => request<SsoDiscoverResult>('/api/auth/sso/discover', { method: 'POST', body: JSON.stringify({ email }) }),

  // ---------- single sign-on providers (instance admin, /admin/auth) ----------

  listAuthProviders: () => request<{ providers: AuthProviderInfo[]; secretConfigured: boolean }>('/api/admin/auth/providers'),
  createAuthProvider: (body: AuthProviderBody) => request<AuthProviderInfo>('/api/admin/auth/providers', { method: 'POST', body: JSON.stringify(body) }),
  updateAuthProvider: (id: string, body: AuthProviderPatch) =>
    request<AuthProviderInfo>(`/api/admin/auth/providers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteAuthProvider: (id: string) => request<{ ok: true }>(`/api/admin/auth/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getScimStatus: (providerId: string) => request<ScimStatusInfo>(`/api/admin/auth/providers/${encodeURIComponent(providerId)}/scim`),
  createScimToken: (providerId: string) =>
    request<ScimTokenCreated>(`/api/admin/auth/providers/${encodeURIComponent(providerId)}/scim/token`, { method: 'POST' }),
  revokeScimToken: (providerId: string) =>
    request<ScimStatusInfo>(`/api/admin/auth/providers/${encodeURIComponent(providerId)}/scim/token`, { method: 'DELETE' }),

  logout: async () => {
    // Revoke the local opt-in even when the network sign-out fails.
    const forget = setOfflineReaderAccount(null).catch(() => {});
    try {
      return await request<unknown>('/api/auth/logout', { method: 'POST' });
    } finally {
      await forget;
    }
  },

  // ---------- users admin (instance admin only) ----------

  listUsers: () => request<{ users: User[] }>('/api/users'),

  createUser: (body: CreateUserBody) =>
    request<User>('/api/users', { method: 'POST', body: JSON.stringify(body) }),

  updateUser: (id: string, body: UpdateUserBody) =>
    request<User>(`/api/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),

  /** `email` is the address on the screen: the server refuses when the account has another one by now. */
  confirmUserEmail: (id: string, email: string) =>
    request<void>(`/api/users/${encodeURIComponent(id)}/confirm-email`, { method: 'POST', body: JSON.stringify({ email }) }),

  // ---------- admin: all spaces (round 22, instance admin only) ----------

  /**
   * A bare array, per the documented response shape (unlike listSpaces/
   * listUsers/listMembers's own `{ spaces }`/`{ users }`/`{ members }`
   * wrapper convention). Round 27: now includes `visibility`/`adminCount`
   * per space (see AdminSpaceInfo above); caller is admin/access/SpacesTab.tsx.
   */
  listAdminSpaces: () => request<AdminSpaceInfo[]>('/api/admin/spaces'),
  retryFileUpgrade: (slug: string) => request<{ ok: boolean; error?: string }>(`/api/admin/spaces/${encodeURIComponent(slug)}/file-upgrade`, { method: 'POST' }),

  renameSpace: (slug: string, name: string) =>
    request<SpaceInfo>(`/api/admin/spaces/${encodeURIComponent(slug)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),

  deleteSpace: (slug: string) =>
    request<{ ok: true }>(`/api/admin/spaces/${encodeURIComponent(slug)}`, { method: 'DELETE' }),

  // ---------- space members (space admin+) ----------

  listMembers: (space: string) =>
    request<SpaceMembersResponse>(`/api/spaces/${encodeURIComponent(space)}/members`),

  /** PUT /api/spaces/:space/groups/:groupId (space admin+) — grant a group a role in the space (or change it). */
  setSpaceGroupRole: (space: string, groupId: string, role: SpaceRole) =>
    request<SpaceGroupMemberInfo>(`/api/spaces/${encodeURIComponent(space)}/groups/${encodeURIComponent(groupId)}`, {
      method: 'PUT',
      body: JSON.stringify({ role }),
    }),

  removeSpaceGroup: (space: string, groupId: string) =>
    request<{ ok: true }>(`/api/spaces/${encodeURIComponent(space)}/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' }),

  // ---------- groups (053, docs/spec-access.md section 15) ----------

  /** Instance admin: every group incl. archived; space admin / group manager: active groups only. */
  listGroups: () => request<{ groups: GroupInfo[] }>('/api/groups'),

  createGroup: (body: Pick<CreateGroupBody, 'slug' | 'name'> & { description?: string }) =>
    request<GroupInfo>('/api/groups', { method: 'POST', body: JSON.stringify(body) }),

  getGroup: (id: string) => request<GroupDetail>(`/api/groups/${encodeURIComponent(id)}`),

  updateGroup: (id: string, body: UpdateGroupBody) =>
    request<GroupInfo>(`/api/groups/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),

  deleteGroup: (id: string) => request<{ ok: true }>(`/api/groups/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  addGroupMembers: (id: string, userIds: string[], isManager?: boolean) =>
    request<GroupDetail>(`/api/groups/${encodeURIComponent(id)}/members`, {
      method: 'POST',
      body: JSON.stringify({ userIds, ...(isManager === undefined ? {} : { isManager }) }),
    }),

  setGroupManager: (id: string, userId: string, isManager: boolean) =>
    request<GroupDetail>(`/api/groups/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      body: JSON.stringify({ isManager }),
    }),

  removeGroupMember: (id: string, userId: string) =>
    request<GroupDetail>(`/api/groups/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' }),

  /** `identifier` is a userId when picked from the instance-admin user list, or a raw email when a plain-email add (server resolves either). */
  setMember: (space: string, identifier: string, role: SpaceRole) =>
    request<unknown>(`/api/spaces/${encodeURIComponent(space)}/members/${encodeURIComponent(identifier)}`, {
      method: 'PUT',
      body: JSON.stringify({ role }),
    }),

  removeMember: (space: string, userId: string) =>
    request<{ ok: true }>(`/api/spaces/${encodeURIComponent(space)}/members/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    }),

  // ---------- stars ----------

  getStars: () => request<Stars>('/api/me/stars'),

  setSpaceStar: (slug: string, starred: boolean) =>
    request<unknown>(`/api/me/stars/space/${encodeURIComponent(slug)}`, {
      method: 'PUT',
      body: JSON.stringify({ starred }),
    }),

  setPageStar: (id: string, starred: boolean) =>
    request<unknown>(`/api/me/stars/page/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ starred }),
    }),

  /**
   * Round 6: emoji favorites, same `kind`-scoped stars shape as space/page
   * (queued behind a P0 on SERVER's side) — 404 until it lands, degraded
   * gracefully by callers (web/src/emoji/useEmojiFavorites.ts), not here.
   */
  setEmojiStar: (emoji: string, starred: boolean) =>
    request<unknown>(`/api/me/stars/emoji/${encodeURIComponent(emoji)}`, {
      method: 'PUT',
      body: JSON.stringify({ starred }),
    }),

  // ---------- page history (round 3, git-native) ----------

  getPageHistory: (id: string) =>
    request<{ history: PageHistoryEntry[] }>(`/api/pages/${encodeURIComponent(id)}/history`).then((d) => d.history),

  /**
   * `{ markdown }` for a doc sha, `{ svg }` for a board sha (coordinator,
   * round-5 follow-up: "history for boards") — same PageDoc-style field
   * naming as the live page fetch, just optional since only one of the two
   * is ever populated depending on the page's kind. Callers branch on
   * whichever is present — see HistoryPanel.tsx's HistoryVersionPreview.
   */
  getPageHistoryVersion: (id: string, sha: string) =>
    request<PageAtShaResponse>(`/api/pages/${encodeURIComponent(id)}/history/${encodeURIComponent(sha)}`),

  restoreVersion: (id: string, sha: string) =>
    request<PageMeta>(`/api/pages/${encodeURIComponent(id)}/restore/${encodeURIComponent(sha)}`, { method: 'POST' }),

  // ---------- assets (round 3b, store) ----------

  /**
   * Multipart upload (editor+) -> content-addressed URL, per DEV-PLAN's
   * asset store section. Field name must stay "file" — matches EDITOR's own
   * uploadAsset in editor/uploads.ts (not imported from here: app/ and
   * editor/ are separate ownership areas, kept independent deliberately).
   */
  uploadAsset: (space: string, file: File, pageId: string) => {
    const body = new FormData();
    body.append('pageId', pageId);
    body.append('file', file, file.name);
    return request<UploadAssetResponse>(`/api/spaces/${encodeURIComponent(space)}/assets`, { method: 'POST', body });
  },

  /**
   * PUT /api/spaces/:space/asset-mode (space admin) — "Store images in the
   * repository": where NEW uploads of this space go ('store' = Folio's object
   * storage, 'repo' = assets/ in the space's repository). Callers re-fetch ['spaces'].
   */
  setSpaceAssetMode: (space: string, assetMode: SpaceAssetMode) =>
    request<{ slug: string; assetMode: SpaceAssetMode }>(`/api/spaces/${encodeURIComponent(space)}/asset-mode`, {
      method: 'PUT',
      body: JSON.stringify({ assetMode }),
    }),

  /**
   * PATCH /api/spaces/:space/scan-settings (space admin) — the space's extra
   * scan-ignore list and its light-footprint flag. A changed list rescans the
   * space before the answer. Callers re-fetch ['spaces'] (and the tree).
   */
  updateScanSettings: (space: string, body: UpdateScanSettingsBody) =>
    request<{ slug: string; pageCount: number; scanIgnore: string[]; lightFootprint: boolean }>(`/api/spaces/${encodeURIComponent(space)}/scan-settings`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  /** PATCH /api/spaces/:space/agent-settings (space admin) — 'direct' (agents write at once) or 'review' (their Markdown edits wait for an editor). Callers re-fetch ['spaces']. */
  updateAgentSettings: (space: string, agentWriteMode: AgentWriteMode) =>
    request<{ slug: string; agentWriteMode: AgentWriteMode }>(`/api/spaces/${encodeURIComponent(space)}/agent-settings`, {
      method: 'PATCH',
      body: JSON.stringify({ agentWriteMode }),
    }),

  /** PATCH /api/spaces/:space/new-page-mode (space admin) — how a page made with «+» or from a template opens; null follows the instance default. Callers re-fetch ['spaces']. */
  updateNewPageMode: (space: string, newPageMode: NewPageMode | null) =>
    request<{ slug: string; newPageModeOverride: NewPageMode | null; newPageMode: NewPageMode }>(`/api/spaces/${encodeURIComponent(space)}/new-page-mode`, {
      method: 'PATCH',
      body: JSON.stringify({ newPageMode }),
    }),
  // ---------- journal / daily notes (migration 072; shared/journal.ts) ----------

  /** PATCH /api/spaces/:space/journal-settings (space admin) — `folder: null` turns the journal off. Callers re-fetch ['spaces']. */
  updateJournalSettings: (space: string, body: UpdateJournalSettingsBody) =>
    request<{ slug: string; journal: JournalSettings | null }>(`/api/spaces/${encodeURIComponent(space)}/journal-settings`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  /** GET /api/spaces/:space/journal — the existing day pages of [from, to] (YYYY-MM-DD). */
  listJournalDays: (space: string, from: string, to: string) =>
    request<JournalListResponse>(`/api/spaces/${encodeURIComponent(space)}/journal?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
  /** POST /api/spaces/:space/journal/:date (editor+) — the day page of a local date, created when missing. Idempotent. */
  openJournalDay: async (space: string, date: string) => {
    const day = await request<JournalDayResponse>(`/api/spaces/${encodeURIComponent(space)}/journal/${encodeURIComponent(date)}`, { method: 'POST' });
    if (day.created) notifyPageChanges();
    return day;
  },

  // ---------- review queue (agent write mode = review; shared/proposals.ts) ----------

  /** GET /api/spaces/:space/proposals — the open proposals the caller may review (editor+); `decided` lists the history. */
  listProposals: (space: string, status: 'open' | 'decided' = 'open') =>
    request<ProposalListResponse>(`/api/spaces/${encodeURIComponent(space)}/proposals${status === 'decided' ? '?status=decided' : ''}`),
  /** GET /api/pages/:id/proposals — the open proposals of one page (empty below editor). */
  listPageProposals: (pageId: string) => request<PageProposalsResponse>(`/api/pages/${encodeURIComponent(pageId)}/proposals`),
  getProposal: (id: string) => request<PageProposalDetail>(`/api/proposals/${encodeURIComponent(id)}`),
  /** POST /api/proposals/:id/decision — 409 `proposal_stale` when the page changed, `proposal_changed` when the proposal was replaced. */
  decideProposal: (id: string, body: DecideProposalBody) =>
    request<PageProposalDetail>(`/api/proposals/${encodeURIComponent(id)}/decision`, { method: 'POST', body: JSON.stringify(body) }),

  // ---------- templates (round 5; any page kind with subpages since 19.10.2026) ----------

  /** The top-level templates of the space (pages of its `_templates/` folder, of any kind): `{ templates: [] }`, the same wrapper-object convention as every other list endpoint. */
  getTemplates: (space: string) => request<{ templates: TemplateListItem[] }>(`/api/spaces/${encodeURIComponent(space)}/templates`),

  /** The contents of the space's `_templates/` folder as a tree (same node shape as the page tree) — the sidebar's Templates section. */
  getTemplatesTree: async (space: string): Promise<TreeNode[]> =>
    (await request<{ tree: TreeNode[] }>(`/api/spaces/${encodeURIComponent(space)}/templates/tree`)).tree,

  /** A template copied under `parentPath` with its subpages; the server fills {{date}}/{{author}}/{{title}}. */
  createFromTemplate: async (body: CreateFromTemplateBody) => {
    const page = await request<PageMeta>('/api/pages/from-template', { method: 'POST', body: JSON.stringify(body) });
    notifyPageChanges();
    return page;
  },

  /** "New template": a blank document in the space's `_templates/` folder, with a name and an optional description. */
  createBlankTemplate: async (space: string, body: CreateBlankTemplateBody) => {
    const page = await request<PageMeta>(`/api/spaces/${encodeURIComponent(space)}/templates`, { method: 'POST', body: JSON.stringify(body) });
    notifyPageChanges();
    return page;
  },

  /** The page copied into the space's `_templates/` folder (its subpages along by default); `title` / `description` name the template. */
  makeTemplate: async (id: string, body: MakeTemplateBody) => {
    const page = await request<PageMeta>(`/api/pages/${encodeURIComponent(id)}/make-template`, { method: 'POST', body: JSON.stringify(body) });
    notifyPageChanges();
    return page;
  },

  // ---------- API tokens + MCP (round 7) ----------

  /** Callers must degrade on a 404 (endpoint landing in parallel on SERVER's side) by hiding the whole section — see app/tokens/ApiTokensModal.tsx. */
  listApiTokens: () => request<{ tokens: ApiTokenInfo[] }>('/api/me/tokens'),

  /** Response includes the plaintext token exactly once — never returned again by any other call. */
  createApiToken: (body: CreateApiTokenBody) =>
    request<CreatedApiToken>('/api/me/tokens', { method: 'POST', body: JSON.stringify(body) }),

  /** Soft revoke. */
  revokeApiToken: (id: string) => request<{ ok: true }>(`/api/me/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // ---------- sign-in sessions and the instance audit log (stage 4) ----------

  /** The signed-in person's own sessions; `current` marks this device. */
  listMySessions: () => request<{ sessions: SessionInfo[] }>('/api/me/sessions'),
  revokeMySession: (id: string) => request<{ ok: true }>(`/api/me/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** "Sign out other devices". */
  revokeOtherSessions: () => request<{ revoked: number }>('/api/me/sessions/revoke-others', { method: 'POST' }),
  /** Instance admin: another person's sessions. */
  listUserSessions: (userId: string) => request<{ sessions: SessionInfo[] }>(`/api/users/${encodeURIComponent(userId)}/sessions`),
  revokeUserSession: (userId: string, sessionId: string) =>
    request<{ ok: true }>(`/api/users/${encodeURIComponent(userId)}/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),
  revokeAllUserSessions: (userId: string) => request<{ revoked: number }>(`/api/users/${encodeURIComponent(userId)}/sessions`, { method: 'DELETE' }),

  /** Instance admin: one page of the audit log, newest first. */
  listAuditEvents: (filters: AuditLogQuery) => request<AuditLogPage>(`/api/admin/audit${queryString(filters)}`),
  /** URL of the CSV export of a filter (a plain link: the browser downloads the stream; no cursor / limit). */
  auditExportUrl: (filters: AuditLogQuery) => `/api/admin/audit/export.csv${queryString({ ...filters, cursor: undefined, limit: undefined })}`,

  /** OAuth connections (claude.ai, ChatGPT, …) the user approved — "Connected apps". */
  listOAuthConnections: () => request<{ connections: OAuthConnectionInfo[] }>('/api/me/oauth-connections'),
  revokeOAuthConnection: (id: string) => request<{ ok: true }>(`/api/me/oauth-connections/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** Chat link previews: the person's own Slack / Teams links ("Chat apps"). */
  listChatLinks: () => request<{ links: ChatLinkInfo[] }>('/api/me/chat-links'),
  deleteChatLink: (id: string) => request<{ ok: true }>(`/api/me/chat-links/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Instance admin: whether Slack / Teams are configured, the URLs to paste, link counts; and every link. */
  getChatIntegrations: () => request<ChatIntegrationsAdminInfo>('/api/admin/integrations/chat'),
  listAdminChatLinks: () => request<{ links: AdminChatLinkInfo[] }>('/api/admin/integrations/chat/links'),
  deleteAdminChatLink: (id: string) => request<{ ok: true }>(`/api/admin/integrations/chat/links/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // ---------- share links (round 8) ----------

  /** Callers must degrade on a 404 (SERVER building this in parallel) by hiding the "Share" button entirely — see app/share/ShareButton.tsx. */
  getPageShares: (pageId: string) => request<{ shares: ShareLinkInfo[] }>(`/api/pages/${encodeURIComponent(pageId)}/shares`),

  createShareLink: (pageId: string, body: CreateShareLinkBody) =>
    request<ShareLinkInfo>(`/api/pages/${encodeURIComponent(pageId)}/shares`, { method: 'POST', body: JSON.stringify(body) }),

  /** PATCH /api/shares/:id — flips includeChildren on a LIVE link; returns the refreshed list. */
  updateShareLink: (id: string, body: { includeChildren: boolean }) =>
    request<{ shares: ShareLinkInfo[] }>(`/api/shares/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  revokeShareLink: (id: string) => request<{ ok: true }>(`/api/shares/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /**
   * Public, session-free — request() still works fine here since it only
   * conditionally attaches a content-type header and inspects the status
   * code, neither of which needs a session. A 401 from this specifically
   * would be a genuine server bug (this route shouldn't require one), but
   * request()'s UNAUTHORIZED_EVENT dispatch on 401 is harmless even then —
   * nothing on the public /share/:token route listens for it (no
   * AuthProvider mounted there to react to it).
   */
  getSharedPage: (token: string) => request<SharedPagePayload>(`/api/share/${encodeURIComponent(token)}`),

  // ---------- git browser via saved PAT (round 11) ----------

  /** Callers must degrade on a 404/error (SERVER building this in parallel) to the plain free-text repo form — see sidebar/CreateSpaceDialog.tsx. Token itself is never returned, only credential metadata. */
  getGitCredentials: () => request<{ credentials: GitCredentialInfo[] }>('/api/me/git-credentials'),

  saveGitCredential: (body: SaveGitCredentialBody) =>
    request<GitCredentialInfo>('/api/me/git-credentials', { method: 'POST', body: JSON.stringify(body) }),

  deleteGitCredential: (id: string) => request<{ ok: true }>(`/api/me/git-credentials/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** Repos reachable with a saved credential for `host`, via that provider's own API (GitLab/GitHub). */
  getGitProviderRepos: (host: string) => request<GitProviderRepos>(`/api/git/repos?host=${encodeURIComponent(host)}`),

  /**
   * Round 19 (#6-ux): one level of a remote repo's directory tree, for the
   * create-space dialog's lazy rootPath picker (sidebar/GitRepoTreePicker.tsx).
   * `credentialId` is optional — SERVER falls back to the same host-based
   * auto-token match POST /api/spaces and POST /api/git/branches already use
   * when it's omitted, so this still works for a public repo with no
   * credential explicitly selected. Callers must degrade to the plain
   * manual rootPath input on ANY failure (400/404/network) — this is a
   * nice-to-have picker, never a blocking requirement.
   */
  getGitTree: (params: { repoUrl: string; branch: string; path: string; credentialId?: string }) =>
    request<GitRepoTreeResponse>(
      `/api/git/tree?credentialId=${encodeURIComponent(params.credentialId ?? '')}&repoUrl=${encodeURIComponent(params.repoUrl)}&branch=${encodeURIComponent(params.branch)}&path=${encodeURIComponent(params.path)}`,
    ),

  // ---------- preferences (round 10, i18n; round 15 adds username; round 28 adds name) ----------

  /**
   * Returns the updated user (server echoes it back — see
   * server/auth/routes.ts's PATCH handler); `username: null` unsets the
   * @mention handle, while `name` (round 28, the personal-settings dialog)
   * has no "unset" form at all — users.name is NOT NULL, and a blank or
   * whitespace-only value is rejected by the contract schema.
   */
  updateMyPreferences: (body: UpdateMyPreferencesBody) =>
    request<User>('/api/me/preferences', { method: 'PATCH', body: JSON.stringify(body) }),

  // ---------- invites by link (round 9) ----------

  listInvites: () => request<{ invites: InviteInfo[] }>('/api/invites'),

  createInvite: (body: CreateInviteBody) => request<InviteInfo>('/api/invites', { method: 'POST', body: JSON.stringify(body) }),

  revokeInvite: (id: string) => request<{ ok: true }>(`/api/invites/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** Public, session-free — see getSharedPage's own comment on why request() is still fine here. */
  getInvite: (token: string) => request<InvitePublicInfo>(`/api/invite/${encodeURIComponent(token)}`),

  acceptInvite: (token: string, body: AcceptInviteBody) =>
    request<AuthState>(`/api/invite/${encodeURIComponent(token)}/accept`, { method: 'POST', body: JSON.stringify(body) }),

  acceptInviteAsCurrentUser: (token: string) =>
    request<AuthState>(`/api/invite/${encodeURIComponent(token)}/accept-existing`, { method: 'POST' }),

  // ---------- saved Confluence credentials (round 22b) ----------

  /**
   * Callers must degrade on a 404/error (mirrors getGitCredentials above) —
   * see import/ConfluenceImportDialog.tsx, which matches these by host
   * against the typed page URL, and git/ConfluenceCredentialsSection.tsx's
   * list/delete UI inside the "Git access" dialog. Token itself is never
   * returned, only credential metadata.
   */
  getConfluenceCredentials: () => request<{ credentials: ConfluenceCredentialInfo[] }>('/api/me/confluence-credentials'),

  deleteConfluenceCredential: (id: string) =>
    request<{ ok: true }>(`/api/me/confluence-credentials/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // ---------- Confluence import (round 12; round 22b adds credentialId/save) ----------

  startConfluenceImport: (body: ConfluenceImportRequest) =>
    request<ImportJob>('/api/import/confluence', { method: 'POST', body: JSON.stringify(body) }),

  getImportJob: (id: string) => request<ImportJob>(`/api/import/jobs/${encodeURIComponent(id)}`),

  // ---------- access & permissions (round 27, instance admin / space admin — see docs/spec-access.md §7) ----------

  /** GET /api/access/matrix — instance-admin only; the full users x spaces grid backing the Access page's Matrix tab (and reused by the People/Spaces tabs for chips/visibility-loss previews). */
  getAccessMatrix: () => request<AccessMatrixResponse>('/api/access/matrix'),

  /** POST /api/access/bulk — chunked to respect the server batch cap; per-row errors and partial results on mid-batch failure are preserved. */
  applyAccessBulk: async (body: AccessBulkBody): Promise<AccessBulkResult> => {
    if (body.changes.length <= ACCESS_BULK_MAX_CHANGES) {
      return request<AccessBulkResult>('/api/access/bulk', { method: 'POST', body: JSON.stringify(body) });
    }
    const applied: AccessBulkResult['applied'] = [];
    const errors: AccessBulkResult['errors'] = [];
    for (let i = 0; i < body.changes.length; i += ACCESS_BULK_MAX_CHANGES) {
      try {
        const part = await request<AccessBulkResult>('/api/access/bulk', {
          method: 'POST',
          body: JSON.stringify({ ...body, changes: body.changes.slice(i, i + ACCESS_BULK_MAX_CHANGES) }),
        });
        applied.push(...part.applied);
        errors.push(...part.errors);
      } catch (err) {
        if (i === 0) throw err;
        const message = err instanceof Error ? err.message : 'request failed';
        for (const remaining of body.changes.slice(i)) {
          errors.push({ userId: remaining.userId, space: remaining.space, error: message });
        }
        break;
      }
    }
    return { applied, errors };
  },

  /** PATCH /api/spaces/:space — visibility only, per updateSpaceVisibilityBodySchema. */
  setSpaceVisibility: (space: string, body: UpdateSpaceVisibilityBody) =>
    request<{ slug: string; visibility: SpaceVisibility }>(`/api/spaces/${encodeURIComponent(space)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  // ---------- public sites (published spaces) ----------

  /** GET /api/spaces/:space/public-settings — space admin or instance admin; the site's URLs, the opt-ins and what this instance offers (sitesDomain). */
  getSpacePublicSettings: (space: string) =>
    request<SpacePublicSettingsResponse>(`/api/spaces/${encodeURIComponent(space)}/public-settings`),

  /** PUT /api/spaces/:space/public-settings — 409 'subdomain is already taken' / 'domain is already in use'; visibility itself goes through setSpaceVisibility. */
  updateSpacePublicSettings: (space: string, body: SpacePublicSettings) =>
    request<SpacePublicSettingsResponse>(`/api/spaces/${encodeURIComponent(space)}/public-settings`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  // ---------- space appearance: `.folio/` in the repository (site.json, site.css, export.css, PDF header/footer, assets/) ----------

  /** GET /api/spaces/:space/appearance — space admin; the five files with their etags, the assets and the repo link base. */
  getSpaceAppearance: (space: string) => request<SpaceAppearanceResponse>(`/api/spaces/${encodeURIComponent(space)}/appearance`),

  /**
   * PUT /api/spaces/:space/appearance — one commit for all changes; each carries the etag the client last saw. A mismatch is a 409
   * `appearance file changed in the repository` whose body holds the current state (read it off `ApiError.body`).
   */
  putSpaceAppearance: (space: string, body: PutAppearanceBody) =>
    request<SpaceAppearanceResponse>(`/api/spaces/${encodeURIComponent(space)}/appearance`, { method: 'PUT', body: JSON.stringify(body) }),

  /** POST /api/spaces/:space/appearance/assets?name=&replace= — the file as the raw body with its own Content-Type; 409 when the name exists and `replace` is not set. */
  uploadSpaceAsset: (space: string, file: Blob & { name?: string }, options: { name?: string; replace?: boolean } = {}) => {
    const name = options.name ?? file.name ?? '';
    const params = new URLSearchParams({ name });
    if (options.replace) params.set('replace', '1');
    return request<SiteAssetInfo>(`/api/spaces/${encodeURIComponent(space)}/appearance/assets?${params.toString()}`, {
      method: 'POST',
      headers: { 'content-type': file.type || 'application/octet-stream' },
      body: file,
    });
  },

  /** DELETE /api/spaces/:space/appearance/assets/:name → 204. */
  deleteSpaceAsset: (space: string, name: string) =>
    request<void>(`/api/spaces/${encodeURIComponent(space)}/appearance/assets/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  /** GET /api/public/spaces/:slug — anonymous; 404 unless the space is public. `mode: 'path'`. */
  getPublicSite: (slug: string) => publicGet<PublicSiteInfo>(`/api/public/spaces/${encodeURIComponent(slug)}`),

  /** GET /api/public/site — anonymous, resolved by the Host header (subdomain / custom domain); 404 when the host is not a published site. `mode: 'host'`. */
  getPublicSiteByHost: () => publicGet<PublicSiteInfo>('/api/public/site'),

  /** GET /api/public/spaces/:slug/tree — the page tree an anonymous visitor sees (restricted, .agent and _templates left out), sorted per level like the sidebar's. */
  getPublicTree: async (slug: string): Promise<{ tree: TreeNode[] }> => {
    const data = await publicGet<{ tree: TreeNode[] }>(`/api/public/spaces/${encodeURIComponent(slug)}/tree`);
    return { ...data, tree: sortTreeSiblings(data.tree) };
  },

  /** GET /api/public/spaces/:slug/pages/:id — the same PageDoc as the session route, plus the space name. */
  getPublicPage: (slug: string, id: string) =>
    publicGet<PublicPagePayload>(`/api/public/spaces/${encodeURIComponent(slug)}/pages/${encodeURIComponent(id)}`),

  /** GET /api/public/spaces/:slug/resolve?path= — a relative .md link (path relative to the space root) to a page id. */
  resolvePublicPath: (slug: string, path: string) =>
    publicGet<{ id: string }>(`/api/public/spaces/${encodeURIComponent(slug)}/resolve?path=${encodeURIComponent(path)}`),

  /** GET /api/public/spaces/:slug/search?q= — this space only. */
  searchPublic: (slug: string, q: string) =>
    publicGet<{ hits: SearchHit[] }>(`/api/public/spaces/${encodeURIComponent(slug)}/search?q=${encodeURIComponent(q)}`),

  // ---------- public sites: Ask Folio AI (anonymous; the guest token is the conversation's bearer secret) ----------

  /** POST /api/public/spaces/:slug/assistant/runs — 202 with the new run (and, for a first question, the conversation and its guest token). 404 site/conversation, 429 + Retry-After, 409 'Folio AI is not configured for this site', 403 in the public demo. */
  startPublicAssistantRun: (slug: string, body: PublicAssistantRunBody) =>
    publicPost<PublicAssistantRunStarted>(`/api/public/spaces/${encodeURIComponent(slug)}/assistant/runs`, body),

  /** The NDJSON event stream of a public run (the same events as the signed-in one), replaying from `since`. Read with subscribeAssistantRun, not fetched here. */
  publicAssistantEventsUrl: (slug: string, runId: string, since: number, guestToken: string) =>
    `/api/public/spaces/${encodeURIComponent(slug)}/assistant/runs/${encodeURIComponent(runId)}/events?since=${since}&guestToken=${encodeURIComponent(guestToken)}`,

  /** POST /api/public/spaces/:slug/assistant/runs/:runId/stop — the only way to cancel a run. */
  stopPublicAssistantRun: (slug: string, runId: string, guestToken: string) =>
    publicPost<{ stopped: boolean }>(`/api/public/spaces/${encodeURIComponent(slug)}/assistant/runs/${encodeURIComponent(runId)}/stop`, { guestToken }),

  /** GET /api/public/spaces/:slug/assistant/conversations/:id?guestToken= — the chat to restore after a reload; 404 for an unknown conversation or a wrong token. */
  getPublicAssistantConversation: (slug: string, conversationId: string, guestToken: string) =>
    publicGet<PublicAssistantConversation>(
      `/api/public/spaces/${encodeURIComponent(slug)}/assistant/conversations/${encodeURIComponent(conversationId)}?guestToken=${encodeURIComponent(guestToken)}`,
    ),

  /** URL of a public export (404 unless the space allows downloads; 429 when rate limited). `children` collates the page's subtree. */
  publicExportUrl: (slug: string, id: string, format: 'md' | 'pdf' | 'docx', children: boolean) =>
    `/api/public/spaces/${encodeURIComponent(slug)}/pages/${encodeURIComponent(id)}/export.${format}?children=${children ? 1 : 0}`,

  /** GET /api/spaces/:space/access-log — `{ entries: [...] }`, per server/access/routes.ts's route handler (NOT a bare array, unlike listAdminSpaces above). */
  getSpaceAccessLog: (space: string) => request<{ entries: AccessLogEntry[] }>(`/api/spaces/${encodeURIComponent(space)}/access-log`),

  /** GET /api/users/:id/access — instance-admin only; one user's explicit memberships + their own access-change log, for the People tab's expandable row. */
  getUserAccess: (id: string) => request<UserAccessResponse>(`/api/users/${encodeURIComponent(id)}/access`),

  // ---------- trash (space admin sees their space, instance admin everything; see server/trash/service.ts) ----------

  /** GET /api/trash — items the caller may administer, newest first, paginated (`limit` default 100, `offset` default 0); every filter is optional (from/to are yyyy-mm-dd, inclusive). */
  listTrash: (filters?: { space?: string; kind?: string; from?: string; to?: string; limit?: number; offset?: number }) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters ?? {})) if (value !== undefined && value !== '') params.set(key, String(value));
    const qs = params.toString();
    return request<TrashListResponse>(`/api/trash${qs ? `?${qs}` : ''}`);
  },

  /** POST /api/trash/:id/restore — the response's restoredPath is the ACTUAL path (a conflict restores alongside with a -restored suffix); UI must show it, not origPath. */
  restoreTrashItem: (id: string) => request<TrashRestoreResponse>(`/api/trash/${encodeURIComponent(id)}/restore`, { method: 'POST' }),

  /** DELETE /api/trash/:id — permanent; callers gate it behind the hard ConfirmDialog. */
  /** How many files purging the item would delete, for the confirmation. */
  previewPurge: (id: string) => request<{ files: number }>(`/api/trash/${encodeURIComponent(id)}/purge-preview`),

  purgeTrashItem: (id: string) => request<{ ok: true }>(`/api/trash/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** DELETE /api/trash — "empty the trash": everything the caller can see, optionally one space. */
  emptyTrash: (space?: string) =>
    request<{ removed: number }>(`/api/trash${space ? `?space=${encodeURIComponent(space)}` : ''}`, { method: 'DELETE' }),

  /** Retention setting (null = no auto-purge, the default). GET is open to any session; PUT is instance-admin only server-side. */
  getTrashSettings: () => request<{ retentionDays: number | null }>('/api/trash/settings'),

  setTrashRetention: (retentionDays: number | null) =>
    request<{ retentionDays: number | null }>('/api/trash/settings', { method: 'PUT', body: JSON.stringify({ retentionDays }) }),

  // ---------- AI assistant (Cursor SDK) — contract at the end of shared/contracts.ts ----------
  // Browser-session only (cookie); PAT auth never reaches these routes. The
  // run-events stream (`GET /api/assistant/runs/:runId/events`, NDJSON) isn't
  // here — it doesn't fit request()'s single-JSON-response shape, see
  // assistant/stream.ts's subscribeAssistantRun.

  /** `space` = the space the chat is opened in, so the server can report that space's shared key as the source. */
  getAssistantSettings: (space?: string | null) => request<AssistantSettings>(`/api/assistant/settings${spaceQuery(space)}`),

  getAssistantModels: (space?: string | null) => request<AssistantModelsResponse>(`/api/assistant/models${spaceQuery(space)}`),

  setAssistantModel: (model: string, space?: string | null) =>
    request<AssistantSettings>(`/api/assistant/settings/model${spaceQuery(space)}`, { method: 'PUT', body: JSON.stringify({ model }) }),

  /** Checks the key against Cursor and stores it encrypted; 400 when Cursor didn't accept it, 403 when personal keys are disabled on this instance. */
  saveAssistantKey: (apiKey: string) =>
    request<AssistantConnectionCheck>('/api/assistant/settings/key', { method: 'PUT', body: JSON.stringify({ apiKey }) }),

  deleteAssistantKey: () => request<void>('/api/assistant/settings/key', { method: 'DELETE' }),

  /** Without `apiKey`, re-checks the key the caller would use (`space` lets a shared space key be found). */
  checkAssistantKey: (apiKey?: string, space?: string | null) =>
    request<AssistantConnectionCheck>(`/api/assistant/settings/check${spaceQuery(space)}`, {
      method: 'POST',
      body: JSON.stringify(apiKey ? { apiKey } : {}),
    }),

  // ---------- Shared assistant keys (instance / space) — contract in shared/contracts.ts ----------
  // The key itself never comes back, only its Cursor name and who set it when.

  /** Instance admin: the instance-wide shared key. */
  getInstanceAssistantKey: () => request<SharedAssistantKeyInfo>('/api/admin/assistant/key'),

  /** Checks the key with Cursor and stores it encrypted; 400 when Cursor didn't accept it, 403 in the public demo. */
  saveInstanceAssistantKey: (apiKey: string) =>
    request<SharedAssistantKeyInfo>('/api/admin/assistant/key', { method: 'PUT', body: JSON.stringify({ apiKey }) }),

  deleteInstanceAssistantKey: () => request<void>('/api/admin/assistant/key', { method: 'DELETE' }),

  /** `false` = the shared key is used for everyone and members' personal keys are ignored. */
  setAssistantKeyPolicy: (personalKeysAllowed: boolean) =>
    request<SharedAssistantKeyInfo>('/api/admin/assistant/key-policy', { method: 'PUT', body: JSON.stringify({ personalKeysAllowed }) }),

  /** Space admin (or instance admin): the shared key of one space. */
  getSpaceAssistantKey: (space: string) => request<SharedAssistantKeyInfo>(`/api/spaces/${encodeURIComponent(space)}/assistant-key`),

  saveSpaceAssistantKey: (space: string, apiKey: string) =>
    request<SharedAssistantKeyInfo>(`/api/spaces/${encodeURIComponent(space)}/assistant-key`, { method: 'PUT', body: JSON.stringify({ apiKey }) }),

  deleteSpaceAssistantKey: (space: string) =>
    request<void>(`/api/spaces/${encodeURIComponent(space)}/assistant-key`, { method: 'DELETE' }),

  // ---------- Other providers (MiniMax, Claude API key, Codex sign-in) ----------

  /** Personal key of a provider; the server verifies it with the provider before storing it encrypted (400 when refused, 403 when personal keys are off). */
  saveAssistantProviderKey: (provider: AssistantCredentialProviderId, apiKey: string, label?: string) =>
    request<AssistantConnectionCheck>(`/api/assistant/settings/providers/${provider}/key`, {
      method: 'PUT',
      body: JSON.stringify(label ? { apiKey, label } : { apiKey }),
    }),

  /** OpenAI-compatible: personal connection (base URL + model ids, key optional). 400 refused address / key / model, 502 unreachable. */
  saveOpenAiPersonal: (body: SaveAssistantProviderKeyBody) =>
    request<AssistantConnectionCheck>('/api/assistant/settings/providers/openai/key', { method: 'PUT', body: JSON.stringify(body) }),

  /** OpenAI-compatible: asks the server at `baseUrl` for its model ids. Without `apiKey` the key saved at this level is reused for the same base URL. */
  listOpenAiModelsPersonal: (body: ListOpenAiModelsBody) =>
    request<AssistantOpenAiModelsResponse>('/api/assistant/settings/providers/openai/models', { method: 'POST', body: JSON.stringify(body) }),

  /** OpenAI-compatible: checks the saved connection, or the one in `body`. */
  checkOpenAiPersonal: (body: Partial<SaveAssistantProviderKeyBody> = {}, space?: string | null) =>
    request<AssistantConnectionCheck>(`/api/assistant/settings/providers/openai/check${spaceQuery(space)}`, { method: 'POST', body: JSON.stringify(body) }),

  saveOpenAiInstance: (body: SaveAssistantProviderKeyBody) =>
    request<AssistantProviderKeyInfo>('/api/admin/assistant/providers/openai/key', { method: 'PUT', body: JSON.stringify(body) }),

  listOpenAiModelsInstance: (body: ListOpenAiModelsBody) =>
    request<AssistantOpenAiModelsResponse>('/api/admin/assistant/providers/openai/models', { method: 'POST', body: JSON.stringify(body) }),

  saveOpenAiSpace: (space: string, body: SaveAssistantProviderKeyBody) =>
    request<AssistantProviderKeyInfo>(`/api/spaces/${encodeURIComponent(space)}/assistant-providers/openai/key`, { method: 'PUT', body: JSON.stringify(body) }),

  listOpenAiModelsSpace: (space: string, body: ListOpenAiModelsBody) =>
    request<AssistantOpenAiModelsResponse>(`/api/spaces/${encodeURIComponent(space)}/assistant-providers/openai/models`, { method: 'POST', body: JSON.stringify(body) }),

  /** POST /api/assistant/runs/:runId/approvals/:approvalId — answers a delete approval. 404 unknown, 409 already decided or expired. */
  decideAssistantApproval: (runId: string, approvalId: string, decision: AssistantApprovalDecision) =>
    request<AssistantApprovalDecisionResponse>(`/api/assistant/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    }),

  /** Forgets the personal key (for Codex: disconnects the ChatGPT sign-in). */
  deleteAssistantProviderKey: (provider: AssistantProviderId) =>
    request<void>(`/api/assistant/settings/providers/${provider}/key`, { method: 'DELETE' }),

  checkAssistantProviderKey: (provider: AssistantCredentialProviderId, apiKey?: string, space?: string | null) =>
    request<AssistantConnectionCheck>(`/api/assistant/settings/providers/${provider}/check${spaceQuery(space)}`, {
      method: 'POST',
      body: JSON.stringify(apiKey ? { apiKey } : {}),
    }),

  startCodexLogin: () => request<AssistantCodexLoginState>('/api/assistant/settings/providers/codex/login', { method: 'POST' }),

  getCodexLogin: () => request<AssistantCodexLoginState>('/api/assistant/settings/providers/codex/login'),

  cancelCodexLogin: () => request<void>('/api/assistant/settings/providers/codex/login', { method: 'DELETE' }),

  getInstanceAssistantProviderKey: (provider: AssistantCredentialProviderId) =>
    request<AssistantProviderKeyInfo>(`/api/admin/assistant/providers/${provider}/key`),

  saveInstanceAssistantProviderKey: (provider: AssistantCredentialProviderId, apiKey: string) =>
    request<AssistantProviderKeyInfo>(`/api/admin/assistant/providers/${provider}/key`, { method: 'PUT', body: JSON.stringify({ apiKey }) }),

  deleteInstanceAssistantProviderKey: (provider: AssistantCredentialProviderId) =>
    request<void>(`/api/admin/assistant/providers/${provider}/key`, { method: 'DELETE' }),

  getSpaceAssistantProviderKey: (space: string, provider: AssistantCredentialProviderId) =>
    request<AssistantProviderKeyInfo>(`/api/spaces/${encodeURIComponent(space)}/assistant-providers/${provider}/key`),

  saveSpaceAssistantProviderKey: (space: string, provider: AssistantCredentialProviderId, apiKey: string) =>
    request<AssistantProviderKeyInfo>(`/api/spaces/${encodeURIComponent(space)}/assistant-providers/${provider}/key`, {
      method: 'PUT',
      body: JSON.stringify({ apiKey }),
    }),

  deleteSpaceAssistantProviderKey: (space: string, provider: AssistantCredentialProviderId) =>
    request<void>(`/api/spaces/${encodeURIComponent(space)}/assistant-providers/${provider}/key`, { method: 'DELETE' }),

  /** Without `conversationId`, returns the caller's most recent conversation. */
  getAssistantConversation: (conversationId?: string | null) =>
    request<AssistantConversation>(
      `/api/assistant/chat${conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ''}`,
    ),

  listAssistantConversations: () => request<AssistantConversationsResponse>('/api/assistant/conversations'),

  /** POST /api/assistant/runs — starts a run (a server-side task) and returns immediately; see assistant/runState.tsx. */
  startAssistantRun: (body: SendAssistantMessageBody) =>
    request<StartAssistantRunResponse>('/api/assistant/runs', { method: 'POST', body: JSON.stringify(body) }),

  /** POST /api/assistant/warm — the panel was opened / the conversation switched: the server prepares for the next message (no model call). Fire and forget. */
  warmAssistant: (body: AssistantWarmBody) => request<unknown>('/api/assistant/warm', { method: 'POST', body: JSON.stringify(body) }),

  /** GET /api/assistant/runs/active — the caller's one in-flight run, if any (drives reconnection after F5/navigation). */
  getActiveAssistantRun: () => request<ActiveAssistantRunResponse>('/api/assistant/runs/active'),

  /** POST /api/assistant/runs/:runId/stop — the only way to cancel a run; disconnecting the events stream does not. */
  stopAssistantRun: (runId: string) =>
    request<{ stopped: boolean }>(`/api/assistant/runs/${encodeURIComponent(runId)}/stop`, { method: 'POST' }),

  /** PUT /api/assistant/messages/:messageId/feedback — one rating per message; `null` removes it. */
  setAssistantFeedback: (messageId: string, rating: AssistantFeedbackRating | null) =>
    request<AssistantFeedbackResponse>(`/api/assistant/messages/${encodeURIComponent(messageId)}/feedback`, {
      method: 'PUT',
      body: JSON.stringify({ rating }),
    }),

  /** POST /api/assistant/conversations/:id/survey — upserts on (conversation, afterMessageId), so a later POST adds the comment. */
  submitAssistantSurvey: (conversationId: string, body: AssistantSurveyBody) =>
    request<{ ok: true }>(`/api/assistant/conversations/${encodeURIComponent(conversationId)}/survey`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // ---------- AI assistant analytics (instance admin, or space admin for their own spaces) ----------

  /** GET /api/admin/assistant/access — the caller's analytics scope; 403 when they are neither an instance admin nor a space admin. */
  getAdminAssistantAccess: () => request<AdminAssistantAccess>('/api/admin/assistant/access'),

  /** GET /api/admin/assistant/conversations — newest activity first; `from`/`to` are yyyy-mm-dd (inclusive). */
  listAdminAssistantConversations: (filters?: AdminAssistantFilters) =>
    request<AdminAssistantConversationsResponse>(`/api/admin/assistant/conversations${queryString(filters)}`),

  /** GET /api/admin/assistant/conversations/:id — the whole dialog, read-only. */
  getAdminAssistantConversation: (conversationId: string) =>
    request<AdminAssistantConversationDetail>(`/api/admin/assistant/conversations/${encodeURIComponent(conversationId)}`),

  /** GET /api/admin/assistant/conversations/:id/views — who opened the dialog in the analytics (audit), newest first. */
  getAdminAssistantConversationViews: (conversationId: string) =>
    request<AdminAssistantConversationViews>(`/api/admin/assistant/conversations/${encodeURIComponent(conversationId)}/views`),

  /** GET /api/admin/assistant/unanswered — questions the assistant could not answer, newest first. */
  listAdminAssistantUnanswered: (filters?: AdminAssistantFilters & { reason?: string }) =>
    request<AdminAssistantUnansweredResponse>(`/api/admin/assistant/unanswered${queryString(filters)}`),

  // ---------- notifications and access requests (round 31) ----------
  // Cookie-only, like the `/events` socket — a PAT does not come here (see the
  // comment above registerNotificationRoutes in server/notifications/routes.ts).
  // The socket itself does not live here: it does not fit a request()-like
  // "one JSON response"; see notifications/socket.ts (the same split as for
  // the assistant's stream).

  /** The shared page timer (server/pageTimerRoutes.ts): a page's own, or — without a page id (a folder listing) — the space's. */
  getPageTimer: (target: { pageId?: string; space: string }) => request<PageTimerResponse>(pageTimerUrl(target)),
  postPageTimer: (target: { pageId?: string; space: string }, body: PageTimerActionBody) =>
    request<PageTimerResponse>(pageTimerUrl(target), { method: 'POST', body: JSON.stringify(body) }),

  // ---------- inline comments (shared/comments.ts, docs/spec.md §4.4) ----------
  // No realtime channel of their own: a client that changed something bumps
  // `commentsRev` in its Yjs awareness state and its peers refetch the list
  // (app/comments/usePageComments.ts). The GET is idempotent, so request()'s retry covers it.

  /** GET /api/pages/:id/comments — every thread with its comments, plus what the caller may do. */
  listPageComments: (pageId: string) => request<PageCommentsResponse>(`/api/pages/${encodeURIComponent(pageId)}/comments`),

  /** POST /api/pages/:id/comments — a new thread anchored to a range of the page's Y.Text. */
  createCommentThread: (pageId: string, body: CreateCommentThreadBody) =>
    request<CommentThread>(`/api/pages/${encodeURIComponent(pageId)}/comments`, { method: 'POST', body: JSON.stringify(body) }),

  /** POST /api/comment-threads/:threadId/comments — a reply. */
  replyToCommentThread: (threadId: string, body: string) =>
    request<PageComment>(`/api/comment-threads/${encodeURIComponent(threadId)}/comments`, { method: 'POST', body: JSON.stringify({ body }) }),

  /** PATCH /api/comments/:id — edit one's own comment. */
  editComment: (commentId: string, body: string) =>
    request<PageComment>(`/api/comments/${encodeURIComponent(commentId)}`, { method: 'PATCH', body: JSON.stringify({ body }) }),

  /** DELETE /api/comments/:id — deleting a thread's opening comment deletes the whole thread. */
  deleteComment: (commentId: string) => request<void>(`/api/comments/${encodeURIComponent(commentId)}`, { method: 'DELETE' }),

  /** PATCH /api/comment-threads/:id — resolve or reopen. */
  setCommentThreadStatus: (threadId: string, status: CommentThreadStatus) =>
    request<CommentThread>(`/api/comment-threads/${encodeURIComponent(threadId)}`, { method: 'PATCH', body: JSON.stringify({ status }) }),

  /** GET /api/notifications — up to 50 rows, newest first; `unread` is counted over ALL rows, not only the returned page. */
  listNotifications: () => request<NotificationListResponse>('/api/notifications'),

  /** POST /api/notifications/read — without `ids` it means "all of mine"; returns the new unread counter. */
  markNotificationsRead: (ids?: string[]) =>
    request<{ unread: number }>('/api/notifications/read', {
      method: 'POST',
      body: JSON.stringify(ids && ids.length > 0 ? { ids } : {}),
    }),

  /**
   * POST /api/access-requests — "let me into this space" (or one page of it). 202 `{ ok: true }` whether or not the
   * space or page exists, so the answer reveals nothing; 409 when access is already there, 429 when rate limited.
   */
  createAccessRequest: (space: string, pageId?: string) =>
    request<CreateAccessRequestResponse>('/api/access-requests', { method: 'POST', body: JSON.stringify(pageId ? { space, pageId } : { space }) }),

  /** POST /api/pages/:id/access/self-grant — an instance admin lets themselves into a restricted page (recorded in the space's access log). */
  selfGrantPageAccess: (pageId: string) =>
    request<{ space: string; pageId: string }>(`/api/pages/${encodeURIComponent(pageId)}/access/self-grant`, { method: 'POST', body: '{}' }),

  /** POST /api/access-requests/:id/decision — `role` is mandatory for `approve`; 403 for a non-admin, 409 for an already decided one. */
  decideAccessRequest: (id: string, body: DecideAccessRequestBody) =>
    request<{ request: AccessRequestSummary }>(`/api/access-requests/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};
