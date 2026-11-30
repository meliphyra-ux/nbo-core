// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright 2026 Nikita Dovhich

// Merge request (GitLab) and pull request (Bitbucket Cloud) previews: core
// polls the provider's API, as it polls branch heads, so no app or webhook
// is needed. Each tick the poller asks for the open ones once per project
// (sync), keeps one ephemeral environment per open one whose branch is in
// this repository, removes it when the merge request closes or merges, and
// when its build ends posts the preview URL back as a commit status
// (onBuildDone). The API is called with the project's stored HTTPS token
// (the one git uses), in a header only and never logged; a public project
// needs none.
import type { Store } from "../store/store.js";
import type { V2 } from "../v2.js";
import { stageUrlFor } from "../v2.js";
import { previewAddress } from "../domains/preview-domain.js";
import { branchInUse, type Stage, type StageMergeRequest } from "../stages/stages.js";
import { addBranchPreview, liveEphemeralStage } from "../stages/stage-routes.js";
import { removeStage } from "../stages/stage-expiry.js";
import type { GitConfig } from "./git.js";
import { branchNameProblem } from "./gitremote.js";
import { pollerConfig } from "./poller.js";

export type MergeRequestProvider = "gitlab" | "bitbucket";

export interface ProviderRepo {
  provider: MergeRequestProvider;
  // The project's path: group/sub/project on GitLab, workspace/repo on Bitbucket.
  path: string;
}

export interface OpenMergeRequest {
  number: number;
  url: string;
  title: string;
  // The source branch, and its head as the API gives it (Bitbucket's is short).
  branch: string;
  sha: string;
  // From another repository (a fork): never built with this one's credential.
  fork: boolean;
}

// ApiRefused: the provider answered with a status other than 2xx.
export class ApiRefused extends Error {
  constructor(readonly status: number) {
    super(`answered ${status}`);
  }
}

// detectProvider: gitlab.com or bitbucket.org from a repository address
// (https, ssh:// or scp-like git@host:path), else null.
export function detectProvider(repo: string): ProviderRepo | null {
  let host: string;
  let path: string;
  const scp = /^[^@/:]+@([^/:@]+):(.+)$/.exec(repo);
  if (!repo.includes("://") && scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    try {
      const u = new URL(repo);
      host = u.hostname;
      path = u.pathname;
    } catch {
      return null;
    }
  }
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  host = host.toLowerCase();
  if (host === "gitlab.com" && parts.length >= 2) return { provider: "gitlab", path };
  if (host === "bitbucket.org" && parts.length === 2) return { provider: "bitbucket", path };
  return null;
}

// apiHeaders: the Authorization for a provider's API from the stored token.
// GitLab takes any of its tokens as Bearer. Bitbucket: an app password (or
// API token) goes with its user name as Basic; an access token has no user
// name of its own (git uses x-token-auth) and is Bearer.
export function apiHeaders(
  provider: MergeRequestProvider,
  cred: { token: string; username: string } | null,
): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (!cred) return headers;
  const bearer = provider === "gitlab" || ["", "x-token-auth", "x-access-token"].includes(cred.username);
  headers.authorization = bearer
    ? `Bearer ${cred.token}`
    : `Basic ${Buffer.from(`${cred.username}:${cred.token}`).toString("base64")}`;
  return headers;
}

const gitlabApi = (repo: ProviderRepo) => `https://gitlab.com/api/v4/projects/${encodeURIComponent(repo.path)}`;
const bitbucketApi = (repo: ProviderRepo) => `https://api.bitbucket.org/2.0/repositories/${repo.path}`;

async function call(fetchFn: typeof fetch, url: string, init: RequestInit): Promise<[unknown, Headers]> {
  // No redirects: the token must never follow one to another host.
  const res = await fetchFn(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new ApiRefused(res.status);
  return [await res.json(), res.headers];
}

const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const maxPages = 5;

// listOpenMergeRequests: the open merge (pull) requests, following the next
// page up to 5 pages (100 a page on GitLab, 50 on Bitbucket). complete is
// false when more may be open than were listed: past the cap, a next link
// that leaves the API host, or a full last page with no next link.
export async function listOpenMergeRequests(
  fetchFn: typeof fetch,
  repo: ProviderRepo,
  headers: Record<string, string>,
): Promise<{ mergeRequests: OpenMergeRequest[]; complete: boolean }> {
  const out: OpenMergeRequest[] = [];
  const pageSize = repo.provider === "gitlab" ? 100 : 50;
  let url =
    repo.provider === "gitlab"
      ? `${gitlabApi(repo)}/merge_requests?state=opened&per_page=100`
      : `${bitbucketApi(repo)}/pullrequests?state=OPEN&pagelen=50`;
  for (let page = 1; page <= maxPages; page++) {
    const [body, resHeaders] = await call(fetchFn, url, { headers });
    let items: OpenMergeRequest[];
    let next: string;
    if (repo.provider === "gitlab") {
      if (!Array.isArray(body)) throw new Error("GitLab's answer is not a list of merge requests");
      items = body.map(gitlabItem);
      const n = resHeaders.get("x-next-page") ?? "";
      next = /^[0-9]+$/.test(n) ? `${gitlabApi(repo)}/merge_requests?state=opened&per_page=100&page=${n}` : "";
    } else {
      const b = rec(body);
      if (!Array.isArray(b.values)) throw new Error("Bitbucket's answer is not a list of pull requests");
      items = b.values.map(bitbucketItem);
      next = str(b.next);
      // The token goes with the call: never to another host.
      if (next !== "" && !next.startsWith(`${bitbucketApi(repo)}/pullrequests?`))
        return { mergeRequests: [...out, ...items], complete: false };
    }
    out.push(...items);
    if (next === "") return { mergeRequests: out, complete: items.length < pageSize };
    url = next;
  }
  return { mergeRequests: out, complete: false };
}

function gitlabItem(raw: unknown): OpenMergeRequest {
  const m = rec(raw);
  return {
    number: Number(m.iid),
    url: str(m.web_url),
    title: str(m.title),
    branch: str(m.source_branch),
    sha: str(m.sha),
    // An answer missing either project id is taken for a fork.
    fork: typeof m.source_project_id !== "number" || m.source_project_id !== m.target_project_id,
  };
}

function bitbucketItem(raw: unknown): OpenMergeRequest {
  const p = rec(raw);
  const source = rec(p.source);
  const from = str(rec(source.repository).full_name).toLowerCase();
  const to = str(rec(rec(p.destination).repository).full_name).toLowerCase();
  return {
    number: Number(p.id),
    url: str(rec(rec(p.links).html).href),
    title: str(p.title),
    branch: str(rec(source.branch).name),
    sha: str(rec(source.commit).hash),
    // A deleted fork has no source repository at all.
    fork: from === "" || from !== to,
  };
}

// postCommitStatus reports a preview's build on its commit, linking the preview.
export async function postCommitStatus(
  fetchFn: typeof fetch,
  repo: ProviderRepo,
  headers: Record<string, string>,
  sha: string,
  status: { state: "success" | "failed"; url: string },
): Promise<void> {
  const ok = status.state === "success";
  const description = ok ? "Preview ready" : "Preview build failed";
  const [url, body] =
    repo.provider === "gitlab"
      ? [
          `${gitlabApi(repo)}/statuses/${sha}`,
          { state: status.state, name: "nbo/preview", target_url: status.url, description },
        ]
      : [
          `${bitbucketApi(repo)}/commit/${sha}/statuses/build`,
          {
            state: ok ? "SUCCESSFUL" : "FAILED",
            key: "nbo-preview",
            name: "NBO preview",
            url: status.url,
            description,
          },
        ];
  await call(fetchFn, url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// What the project summary shows: the provider (null for other hosts), why
// previews aren't working ("" when they are), and the merge requests skipped.
export interface MergeRequestsView {
  provider: MergeRequestProvider | null;
  note: string;
  skipped: { number: number; url: string; title: string; reason: string }[];
}

const views = new Map<string, { note: string; statusNote: string; skipped: MergeRequestsView["skipped"] }>();

export function mergeRequestsView(projectId: string, git: GitConfig | null): MergeRequestsView {
  const repo = git ? detectProvider(git.repo) : null;
  if (!repo) return { provider: null, note: "", skipped: [] };
  const v = views.get(projectId);
  return { provider: repo.provider, note: v ? v.note || v.statusNote : "", skipped: v?.skipped ?? [] };
}

// Lines about the same project and problem are logged at most once an hour.
const logged = new Map<string, number>();
const logEveryMs = 60 * 60_000;
function logThrottled(key: string, line: string): void {
  const now = Date.now();
  const last = logged.get(key);
  if (last !== undefined && now - last < logEveryMs) return;
  logged.set(key, now);
  console.error(line);
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const names = { gitlab: ["GitLab", "merge requests"], bitbucket: ["Bitbucket", "pull requests"] } as const;
// How each provider writes a merge (pull) request's number: !7, #3.
const refOf = { gitlab: "!", bitbucket: "#" } as const;
const maxBackoffMs = 30 * 60_000;

// refusedNote: what to do about a refused call, by provider and token.
function refusedNote(repo: ProviderRepo, hasToken: boolean, what: "list" | "status", err: unknown): string {
  const [name, items] = names[repo.provider];
  const status = err instanceof ApiRefused ? err.status : 0;
  const scope =
    repo.provider === "gitlab"
      ? what === "list"
        ? "read_api"
        : "api"
      : what === "list"
        ? "Pull requests: Read"
        : "Repositories: Write";
  if (what === "list" && !hasToken && (status === 401 || status === 403 || status === 404))
    return `${name} didn't list the ${items} without a token (${status}): a private repository needs an HTTPS token with the ${scope} scope for previews`;
  if (status === 401 || status === 403)
    return what === "list"
      ? `${name} refused to list the ${items} (${status}): the project's token needs the ${scope} scope`
      : `${name} refused the commit status (${status}): previews work, but the token needs the ${scope} scope to post statuses`;
  return what === "list"
    ? `${name} couldn't list the ${items}: ${errText(err)}`
    : `posting the commit status to ${name} failed: ${errText(err)}`;
}

// previewTtlMs: an open merge request's preview is kept alive this long
// past each tick that sees it open (as a branch preview's time to live).
const previewTtlMs = 168 * 3_600_000;

export interface MergeRequestPreviews {
  // sync runs in the poller's tick for a ready project, after its heads are read.
  sync(projectId: string, git: GitConfig, heads: Map<string, string>): Promise<void>;
  // onBuildDone posts the commit status of a finished merge request preview build.
  onBuildDone(buildId: string): Promise<void>;
}

export function createMergeRequestPreviews(deps: {
  store: Store;
  fetch: typeof fetch;
  // v2: the wired routes' dependencies (late: wireV2 makes this first).
  v2: () => V2;
}): MergeRequestPreviews {
  const { store } = deps;
  // Per project and branch: a preview that couldn't be made, and when to try again.
  const backoff = new Map<string, { fails: number; nextAt: number; note: string }>();

  function credentialOf(projectId: string): { token: string; username: string } | null {
    const c = store.getGitCredential(projectId);
    if (c?.kind !== "token") return null;
    const token = store.openGitCredential(projectId);
    return token === undefined ? null : { token, username: c.username };
  }

  function viewOf(projectId: string) {
    let v = views.get(projectId);
    if (!v) views.set(projectId, (v = { note: "", statusNote: "", skipped: [] }));
    return v;
  }

  return {
    async sync(projectId, git, heads) {
      const repo = detectProvider(git.repo);
      if (!repo) return;
      const project = store.getProject(projectId);
      if (!project.mergeRequestPreviews) {
        views.delete(projectId);
        return;
      }
      const view = viewOf(projectId);
      const cred = credentialOf(projectId);
      let open: OpenMergeRequest[];
      let complete: boolean;
      try {
        ({ mergeRequests: open, complete } = await listOpenMergeRequests(
          deps.fetch,
          repo,
          apiHeaders(repo.provider, cred),
        ));
      } catch (err) {
        view.note = refusedNote(repo, cred !== null, "list", err);
        logThrottled(`${projectId}/list`, `control-plane: ${project.name}: ${view.note}`);
        return;
      }
      view.note = "";
      view.skipped = open
        .filter((m) => m.fork)
        .map((m) => ({
          number: m.number,
          url: m.url,
          title: m.title,
          reason: "from a fork: its code isn't in this repository, so it isn't built with its credential",
        }));
      // One preview per branch: the first open one on it.
      const byBranch = new Map<string, OpenMergeRequest>();
      for (const m of open) if (!m.fork && m.branch !== "" && !byBranch.has(m.branch)) byBranch.set(m.branch, m);
      const v2 = deps.v2();
      const now = v2.now().getTime();
      const asRef = (m: OpenMergeRequest): StageMergeRequest => ({
        provider: repo.provider,
        number: m.number,
        url: m.url,
        title: m.title,
      });

      // A list that may be missing open ones can't say which closed: nothing is removed this tick.
      if (!complete)
        logThrottled(
          `${projectId}/incomplete`,
          `control-plane: ${project.name}: more than ${open.length} ${names[repo.provider][1]} are open, so none of their previews is removed until fewer are`,
        );

      // Closed or merged: remove its preview, once (a stage being removed is no longer live).
      for (const stage of store.listStages(projectId, { includeEphemeral: true })) {
        if (stage.kind !== "ephemeral" || stage.removal !== "" || stage.mergeRequest?.provider !== repo.provider)
          continue;
        const m = byBranch.get(stage.branch);
        if (!m) {
          if (!complete) continue;
          store.updateStage(stage.id, { removal: "removing" });
          void removeStage(v2.stageExpiry, stage.id, "manual").catch((err: unknown) =>
            console.error(`control-plane: removing environment ${stage.name} failed: ${errText(err)}`),
          );
          continue;
        }
        const patch: Partial<Pick<Stage, "mergeRequest" | "expiresAt">> = {};
        if (JSON.stringify(stage.mergeRequest) !== JSON.stringify(asRef(m))) patch.mergeRequest = asRef(m);
        // Kept alive while open: renewed once less than a day is left.
        if (stage.expiresAt !== "" && Date.parse(stage.expiresAt) - now < previewTtlMs - 24 * 3_600_000)
          patch.expiresAt = new Date(now + previewTtlMs).toISOString();
        if (Object.keys(patch).length > 0) store.updateStage(stage.id, patch);
      }

      // Open: make its preview (the poller's stage pass then builds its head).
      for (const m of byBranch.values()) {
        // A deleted branch, a name git's rules refuse (it came from the API), or
        // one Production or a custom environment already builds.
        if (!heads.has(m.branch) || branchNameProblem(m.branch) || branchInUse(store, projectId, m.branch)) continue;
        const live = liveEphemeralStage(store, projectId, m.branch);
        if (live) {
          // A branch preview core made (Deploy) becomes this merge request's; one someone labelled stays theirs.
          if (!live.mergeRequest && live.label === "") store.updateStage(live.id, { mergeRequest: asRef(m) });
          continue;
        }
        const key = `${projectId}\n${m.branch}`;
        const failed = backoff.get(key);
        if (failed && now < failed.nextAt) {
          view.note ||= failed.note;
          continue;
        }
        try {
          const stage = await addBranchPreview(store, v2, projectId, m.branch);
          store.updateStage(stage.id, { mergeRequest: asRef(m) });
          backoff.delete(key);
        } catch (err) {
          // Tried again after 1 tick, then 2, 4 ... up to 30 minutes.
          const fails = (failed?.fails ?? 0) + 1;
          const note = `the preview of ${refOf[repo.provider]}${m.number} could not be made: ${errText(err)}`;
          backoff.set(key, {
            fails,
            note,
            nextAt: now + Math.min(pollerConfig.intervalMs * 2 ** (fails - 1), maxBackoffMs),
          });
          view.note ||= note;
          logThrottled(`${projectId}/create/${m.branch}`, `control-plane: ${project.name}: ${note}`);
        }
      }
      // Forget branches no longer open, so a reopened one is tried at once.
      for (const key of backoff.keys())
        if (key.startsWith(`${projectId}\n`) && !byBranch.has(key.slice(projectId.length + 1))) backoff.delete(key);
    },

    async onBuildDone(buildId) {
      try {
        const build = store.getBuild(buildId);
        if (build.kind === "promote" || (build.status !== "succeeded" && build.status !== "failed") || !build.stageId)
          return;
        const stage = store.getStage(build.stageId);
        if (!stage.mergeRequest) return;
        const project = store.getProject(build.projectId);
        const repo = detectProvider(store.getGitConfig(build.projectId).repo);
        if (!repo || !project.mergeRequestPreviews) return;
        const v2 = deps.v2();
        const url =
          previewAddress(store, stage, project).previewUrl ||
          stageUrlFor(stage, { store, mode: v2.mode, edgePublicPort: v2.edgePublicPort }) ||
          stage.mergeRequest.url;
        const cred = credentialOf(project.id);
        const view = viewOf(project.id);
        try {
          await postCommitStatus(deps.fetch, repo, apiHeaders(repo.provider, cred), build.revision, {
            state: build.status === "succeeded" ? "success" : "failed",
            url,
          });
          view.statusNote = "";
        } catch (err) {
          view.statusNote = refusedNote(repo, cred !== null, "status", err);
          logThrottled(`${project.id}/status`, `control-plane: ${project.name}: ${view.statusNote}`);
        }
      } catch (err) {
        console.error(`control-plane: merge request status for build ${buildId}: ${errText(err)}`);
      }
    },
  };
}
