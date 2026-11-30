// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright 2026 Nikita Dovhich

import { execFileSync } from "node:child_process";
import { describe, it, expect, afterEach, vi } from "vitest";
import { startHarness, deployedProject, type Harness } from "../../__tests__/v2-harness.js";
import { bitbucketPr, fakeFetch, gitlabMr } from "./merge-request-fixtures.js";

const gitlabRepo = "https://gitlab.com/acme/storefront.git";
const bitbucketRepo = "https://bitbucket.org/acme/storefront.git";
const previewUrl = "http://feature-cart--storefront.127.0.0.1.sslip.io:9443";

const harnesses: Harness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of harnesses.splice(0)) await h.close();
});

// setup: a deployed project on repo (cloned from the harness's local
// repository) with a feature/cart branch, and the provider API answering
// through api (list: the open merge requests; status: a status POST's status).
async function setup(
  repo: string,
  api: { list: () => unknown; listStatus?: () => number; status?: () => number; now?: () => Date },
) {
  const f = fakeFetch((url, init) =>
    init.method === "POST"
      ? { status: api.status?.() ?? 201 }
      : { status: api.listStatus?.() ?? 200, body: api.list() },
  );
  const h = await startHarness({
    repoAliases: [repo],
    v2: { gitApiFetch: f.fn, ...(api.now ? { now: api.now } : {}) },
  });
  harnesses.push(h);
  const id = await deployedProject(h, { repo });
  execFileSync("git", ["branch", "feature/cart"], { cwd: h.repoPath });
  const poll = async () => {
    await h.v2.poller.pollProject(id);
    await h.v2.queue.idle(id);
  };
  const previews = () =>
    h.store.listStages(id, { includeEphemeral: true }).filter((s) => s.kind === "ephemeral" && s.removal === "");
  const lists = () => f.calls.filter((c) => c.init.method !== "POST");
  const statuses = () => f.calls.filter((c) => c.init.method === "POST");
  return { h, id, f, poll, previews, lists, statuses };
}

describe("GitLab merge request previews", () => {
  it("makes one preview per open merge request, builds its head, posts the preview URL, one list call a tick", async () => {
    const t = await setup(gitlabRepo, { list: () => [gitlabMr()] });
    await t.poll();
    const [pv, ...more] = t.previews();
    expect(more).toEqual([]);
    expect(pv).toMatchObject({
      branch: "feature/cart",
      mergeRequest: {
        provider: "gitlab",
        number: 7,
        url: "https://gitlab.com/acme/storefront/-/merge_requests/7",
        title: "Add the cart",
      },
    });
    const builds = t.h.store.listBuilds(t.id).filter((b) => b.stageId === pv!.id);
    expect(builds.map((b) => [b.revision, b.status])).toEqual([[t.h.head, "succeeded"]]);
    expect(t.lists()).toHaveLength(1);
    await vi.waitFor(() => expect(t.statuses()).toHaveLength(1));
    expect(t.statuses()[0]!.url).toBe(`https://gitlab.com/api/v4/projects/acme%2Fstorefront/statuses/${t.h.head}`);
    expect(JSON.parse(String(t.statuses()[0]!.init.body))).toMatchObject({ state: "success", target_url: previewUrl });

    // The environment listing and the summary say which merge request it is.
    const stages = await t.h.call("GET", `/projects/${t.id}/stages`);
    expect(stages.json.find((s: { id: string }) => s.id === pv!.id).mergeRequest).toEqual({
      provider: "gitlab",
      number: 7,
      url: "https://gitlab.com/acme/storefront/-/merge_requests/7",
      title: "Add the cart",
    });
    const summary = await t.h.call("GET", `/projects/${t.id}/summary`);
    expect(summary.json.project.mergeRequestPreviews).toBe(true);
    expect(summary.json.mergeRequests).toEqual({ provider: "gitlab", note: "", skipped: [] });

    // The next tick: one more list call, nothing new.
    await t.poll();
    expect(t.lists()).toHaveLength(2);
    expect(t.previews().map((s) => s.id)).toEqual([pv!.id]);
    expect(t.h.store.listBuilds(t.id).filter((b) => b.stageId === pv!.id)).toHaveLength(1);
  });

  it("posts the preview-domain URL when the project has a preview domain", async () => {
    const t = await setup(gitlabRepo, { list: () => [gitlabMr()] });
    // Set in the store: the route refuses a preview domain without the public edge.
    t.h.store.updateProject(t.id, { previewDomain: "preview.example.com" });
    await t.poll();
    await vi.waitFor(() => expect(t.statuses()).toHaveLength(1));
    expect(JSON.parse(String(t.statuses()[0]!.init.body))).toMatchObject({
      state: "success",
      target_url: "http://feature-cart.preview.example.com",
    });
  });

  it("removes the preview once when the merge request closes; a reopened one comes back", async () => {
    let open = [gitlabMr()];
    const t = await setup(gitlabRepo, { list: () => open });
    await t.poll();
    const first = t.previews()[0]!;
    open = [];
    await t.poll();
    expect(t.h.store.getStage(first.id).removal).not.toBe("");
    await vi.waitFor(() => expect(t.h.store.getStage(first.id).removal).toBe("removed"));
    const removed = t.h.teardown.removed.length;
    expect(removed).toBeGreaterThan(0);
    await t.poll();
    expect(t.h.teardown.removed).toHaveLength(removed);
    expect(t.previews()).toEqual([]);

    open = [gitlabMr()];
    await t.poll();
    const again = t.previews();
    expect(again).toHaveLength(1);
    expect(again[0]!.id).not.toBe(first.id);
    expect(t.h.store.listBuilds(t.id).filter((b) => b.stageId === again[0]!.id)).toHaveLength(1);
  });

  it("a full page with no next page removes nothing: the list may be incomplete", async () => {
    let open: unknown[] = [gitlabMr()];
    const t = await setup(gitlabRepo, { list: () => open });
    await t.poll();
    const pv = t.previews()[0]!;
    // 100 others, feature/cart's not among them, and no X-Next-Page.
    open = Array.from({ length: 100 }, (_, i) => gitlabMr({ iid: 100 + i, source_branch: `other-${i}` }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await t.poll();
    await t.poll();
    expect(t.h.store.getStage(pv.id).removal).toBe("");
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("more than"))).toHaveLength(1);
  });

  it("a preview that can't be made backs off per branch and says why in the note", async () => {
    let clock = Date.parse("2026-11-30T10:00:00Z");
    const t = await setup(gitlabRepo, { list: () => [gitlabMr()], now: () => new Date(clock) });
    const addCloud = vi.spyOn(t.h.v2.setup, "addCloud").mockRejectedValue(new Error("the cluster is unreachable"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tick = 45_000;
    const attemptsAfter = async (ms: number) => {
      clock += ms;
      await t.poll();
      return addCloud.mock.calls.length;
    };
    expect(await attemptsAfter(0)).toBe(1);
    const summary = await t.h.call("GET", `/projects/${t.id}/summary`);
    expect(summary.json.mergeRequests.note).toContain("!7");
    expect(summary.json.mergeRequests.note).toContain("the cluster is unreachable");
    // Delays of 1, 2, 4 ticks.
    expect(await attemptsAfter(tick - 1)).toBe(1);
    expect(await attemptsAfter(1)).toBe(2);
    expect(await attemptsAfter(tick)).toBe(2);
    expect(await attemptsAfter(tick)).toBe(3);
    expect(await attemptsAfter(3 * tick)).toBe(3);
    expect(await attemptsAfter(tick)).toBe(4);
    // The note stays while it backs off.
    expect((await t.h.call("GET", `/projects/${t.id}/summary`)).json.mergeRequests.note).toContain("unreachable");
    // Capped at 30 minutes: 2^n ticks passes 30 minutes from the 7th failure on.
    for (let i = 5; i <= 12; i++) expect(await attemptsAfter(30 * 60_000)).toBe(i);

    // Once it works, the note clears.
    addCloud.mockRestore();
    clock += 30 * 60_000;
    await t.poll();
    expect(t.previews()).toHaveLength(1);
    expect((await t.h.call("GET", `/projects/${t.id}/summary`)).json.mergeRequests.note).toBe("");
  });

  it("skips a merge request from a fork and lists it as skipped", async () => {
    const t = await setup(gitlabRepo, {
      list: () => [gitlabMr({ iid: 8, title: "From a fork", source_project_id: 77 })],
    });
    await t.poll();
    expect(t.previews()).toEqual([]);
    const summary = await t.h.call("GET", `/projects/${t.id}/summary`);
    expect(summary.json.mergeRequests.skipped).toEqual([
      {
        number: 8,
        url: "https://gitlab.com/acme/storefront/-/merge_requests/7",
        title: "From a fork",
        reason: expect.stringContaining("fork"),
      },
    ]);
  });

  it("a 401 on the status logs once and keeps going", async () => {
    const t = await setup(gitlabRepo, {
      list: () => [gitlabMr(), gitlabMr({ iid: 9, source_branch: "feature/two" })],
      status: () => 401,
    });
    execFileSync("git", ["branch", "feature/two"], { cwd: t.h.repoPath });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await t.poll();
    expect(t.previews()).toHaveLength(2);
    await vi.waitFor(() => expect(t.statuses()).toHaveLength(2));
    await vi.waitFor(() => expect(errors.mock.calls.filter((c) => String(c[0]).includes("status"))).toHaveLength(1));
    const logged = errors.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("storefront");
    const summary = await t.h.call("GET", `/projects/${t.id}/summary`);
    expect(summary.json.mergeRequests.note).toContain("api");
  });

  it("a project with no token whose list is refused gets a note and no previews", async () => {
    const t = await setup(gitlabRepo, { list: () => ({ message: "404 Project Not Found" }), listStatus: () => 404 });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await t.poll();
    await t.poll();
    expect(t.previews()).toEqual([]);
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("merge requests"))).toHaveLength(1);
    const summary = await t.h.call("GET", `/projects/${t.id}/summary`);
    expect(summary.json.mergeRequests.note).toContain("token");
    // Production still built: the poll kept going.
    expect(t.h.store.getProject(t.id).setupStatus).toBe("ready");
  });

  it("with the setting off, makes no API call and no preview", async () => {
    const t = await setup(gitlabRepo, { list: () => [gitlabMr()] });
    const res = await t.h.call("PATCH", `/projects/${t.id}/settings`, { mergeRequestPreviews: false });
    expect(res.status).toBe(200);
    expect(res.json.project.mergeRequestPreviews).toBe(false);
    expect((await t.h.call("PATCH", `/projects/${t.id}/settings`, { mergeRequestPreviews: "no" })).status).toBe(400);
    await t.poll();
    expect(t.f.calls).toEqual([]);
    expect(t.previews()).toEqual([]);
  });
});

describe("Bitbucket pull request previews", () => {
  it("makes the preview and posts FAILED when its build fails", async () => {
    const t = await setup(bitbucketRepo, { list: () => ({ values: [bitbucketPr()] }) });
    t.h.deploys.failTargets.add("kubernetes");
    await t.poll();
    const [pv] = t.previews();
    expect(pv).toMatchObject({ branch: "feature/cart", mergeRequest: { provider: "bitbucket", number: 3 } });
    expect(t.lists()[0]!.url).toBe(
      "https://api.bitbucket.org/2.0/repositories/acme/storefront/pullrequests?state=OPEN&pagelen=50",
    );
    await vi.waitFor(() => expect(t.statuses()).toHaveLength(1));
    expect(t.statuses()[0]!.url).toBe(
      `https://api.bitbucket.org/2.0/repositories/acme/storefront/commit/${t.h.head}/statuses/build`,
    );
    expect(JSON.parse(String(t.statuses()[0]!.init.body))).toMatchObject({ state: "FAILED", url: previewUrl });
  });
});

describe("other repositories", () => {
  it("a GitHub project makes no API call and shows no provider", async () => {
    const f = fakeFetch(() => ({ body: [] }));
    const h = await startHarness({ v2: { gitApiFetch: f.fn } });
    harnesses.push(h);
    const id = await deployedProject(h);
    await h.v2.poller.pollProject(id);
    expect(f.calls).toEqual([]);
    expect((await h.call("GET", `/projects/${id}/summary`)).json.mergeRequests).toEqual({
      provider: null,
      note: "",
      skipped: [],
    });
  });
});
