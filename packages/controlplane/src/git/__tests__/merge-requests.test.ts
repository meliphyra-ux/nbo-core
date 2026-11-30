// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright 2026 Nikita Dovhich

import { describe, it, expect } from "vitest";
import { apiHeaders, detectProvider, listOpenMergeRequests, postCommitStatus, ApiRefused } from "../merge-requests.js";
import { bitbucketPr, fakeFetch, gitlabMr, mrSha } from "./merge-request-fixtures.js";

const sha = mrSha;

describe("detectProvider", () => {
  it("reads gitlab.com and bitbucket.org over https and ssh", () => {
    expect(detectProvider("https://gitlab.com/acme/web/storefront.git")).toEqual({
      provider: "gitlab",
      path: "acme/web/storefront",
    });
    expect(detectProvider("git@gitlab.com:acme/storefront.git")).toEqual({
      provider: "gitlab",
      path: "acme/storefront",
    });
    expect(detectProvider("ssh://git@gitlab.com:22/acme/storefront")).toEqual({
      provider: "gitlab",
      path: "acme/storefront",
    });
    expect(detectProvider("https://bitbucket.org/acme/storefront.git")).toEqual({
      provider: "bitbucket",
      path: "acme/storefront",
    });
    expect(detectProvider("git@bitbucket.org:acme/storefront.git")).toEqual({
      provider: "bitbucket",
      path: "acme/storefront",
    });
  });
  it("is null for any other host or shape", () => {
    expect(detectProvider("https://github.com/acme/storefront.git")).toBeNull();
    expect(detectProvider("https://gitlab.example.com/acme/storefront.git")).toBeNull();
    expect(detectProvider("https://bitbucket.org/acme/web/storefront.git")).toBeNull();
    expect(detectProvider("https://gitlab.com/")).toBeNull();
    expect(detectProvider("not a url")).toBeNull();
  });
});

describe("apiHeaders", () => {
  it("sends no Authorization without a token", () => {
    expect(apiHeaders("gitlab", null).authorization).toBeUndefined();
  });
  it("GitLab: Bearer", () => {
    expect(apiHeaders("gitlab", { token: "glpat-x", username: "oauth2" }).authorization).toBe("Bearer glpat-x");
  });
  it("Bitbucket: Basic for an app password (a user name), Bearer for an access token", () => {
    expect(apiHeaders("bitbucket", { token: "pw", username: "jo" }).authorization).toBe(
      `Basic ${Buffer.from("jo:pw").toString("base64")}`,
    );
    expect(apiHeaders("bitbucket", { token: "at", username: "" }).authorization).toBe("Bearer at");
    expect(apiHeaders("bitbucket", { token: "at", username: "x-token-auth" }).authorization).toBe("Bearer at");
  });
});

describe("listOpenMergeRequests", () => {
  it("GitLab: one call for the open merge requests, the token in a header only, forks flagged", async () => {
    const f = fakeFetch(() => ({
      body: [gitlabMr(), gitlabMr({ iid: 8, source_branch: "fork-work", source_project_id: 77 })],
    }));
    const repo = detectProvider("https://gitlab.com/acme/web/storefront.git")!;
    const out = await listOpenMergeRequests(f.fn, repo, apiHeaders("gitlab", { token: "glpat-secret", username: "" }));
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(
      "https://gitlab.com/api/v4/projects/acme%2Fweb%2Fstorefront/merge_requests?state=opened&per_page=100",
    );
    expect(f.calls[0]!.url).not.toContain("glpat-secret");
    expect((f.calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer glpat-secret");
    expect(out.complete).toBe(true);
    expect(out.mergeRequests).toEqual([
      {
        number: 7,
        url: "https://gitlab.com/acme/storefront/-/merge_requests/7",
        title: "Add the cart",
        branch: "feature/cart",
        sha,
        fork: false,
      },
      expect.objectContaining({ number: 8, branch: "fork-work", fork: true }),
    ]);
  });

  it("Bitbucket: one call for the open pull requests, forks flagged (another repository or none)", async () => {
    const f = fakeFetch(() => ({
      body: {
        pagelen: 50,
        page: 1,
        values: [
          bitbucketPr(),
          bitbucketPr({ id: 4, branch: "x", from: "someone/storefront" }),
          bitbucketPr({ id: 5, branch: "y", from: null }),
          bitbucketPr({ id: 6, branch: "z", from: "ACME/Storefront" }),
        ],
      },
    }));
    const repo = detectProvider("https://bitbucket.org/acme/storefront.git")!;
    const out = await listOpenMergeRequests(f.fn, repo, apiHeaders("bitbucket", null));
    expect(f.calls.map((c) => c.url)).toEqual([
      "https://api.bitbucket.org/2.0/repositories/acme/storefront/pullrequests?state=OPEN&pagelen=50",
    ]);
    expect(out.complete).toBe(true);
    expect(out.mergeRequests.map((m) => [m.number, m.branch, m.fork])).toEqual([
      [3, "feature/cart", false],
      [4, "x", true],
      [5, "y", true],
      [6, "z", false],
    ]);
    expect(out.mergeRequests[0]).toMatchObject({
      url: "https://bitbucket.org/acme/storefront/pull-requests/3",
      title: "Add the cart",
    });
  });

  it("GitLab: a merge request missing either project id counts as a fork", async () => {
    const f = fakeFetch(() => ({
      body: [
        gitlabMr({ iid: 1, source_project_id: undefined, target_project_id: undefined }),
        gitlabMr({ iid: 2, source_project_id: undefined }),
        gitlabMr({ iid: 3, target_project_id: undefined }),
      ],
    }));
    const repo = detectProvider("https://gitlab.com/acme/storefront.git")!;
    const out = await listOpenMergeRequests(f.fn, repo, {});
    expect(out.mergeRequests.map((m) => m.fork)).toEqual([true, true, true]);
  });

  it("GitLab: follows X-Next-Page; a full last page with no next page is incomplete", async () => {
    const page = (n: number) => Array.from({ length: 100 }, (_, i) => gitlabMr({ iid: n * 100 + i }));
    const f = fakeFetch((url) => {
      const p = Number(new URL(url).searchParams.get("page") ?? "1");
      if (p === 1) return { body: page(1), headers: { "x-next-page": "2" } };
      return { body: [gitlabMr({ iid: 999 })], headers: { "x-next-page": "" } };
    });
    const repo = detectProvider("https://gitlab.com/acme/storefront.git")!;
    const out = await listOpenMergeRequests(f.fn, repo, {});
    expect(f.calls.map((c) => new URL(c.url).searchParams.get("page"))).toEqual([null, "2"]);
    expect(out.mergeRequests).toHaveLength(101);
    expect(out.complete).toBe(true);

    const full = await listOpenMergeRequests(fakeFetch(() => ({ body: page(1) })).fn, repo, {});
    expect(full.mergeRequests).toHaveLength(100);
    expect(full.complete).toBe(false);
  });

  it("stops after 5 pages and says the list is incomplete", async () => {
    const f = fakeFetch((url) => {
      const p = Number(new URL(url).searchParams.get("page") ?? "1");
      return { body: [gitlabMr({ iid: p })], headers: { "x-next-page": String(p + 1) } };
    });
    const repo = detectProvider("https://gitlab.com/acme/storefront.git")!;
    const out = await listOpenMergeRequests(f.fn, repo, {});
    expect(f.calls).toHaveLength(5);
    expect(out.complete).toBe(false);
  });

  it("Bitbucket: follows next on api.bitbucket.org only; a full page with no next is incomplete", async () => {
    const repo = detectProvider("https://bitbucket.org/acme/storefront.git")!;
    const second =
      "https://api.bitbucket.org/2.0/repositories/acme/storefront/pullrequests?state=OPEN&pagelen=50&page=2";
    const f = fakeFetch((url) =>
      url === second
        ? { body: { values: [bitbucketPr({ id: 9, branch: "b" })] } }
        : { body: { values: [bitbucketPr()], next: second } },
    );
    const out = await listOpenMergeRequests(f.fn, repo, {});
    expect(f.calls.map((c) => c.url)).toHaveLength(2);
    expect(out.mergeRequests.map((m) => m.number)).toEqual([3, 9]);
    expect(out.complete).toBe(true);

    // A next link to another host is never followed (the token would go with it).
    const away = fakeFetch(() => ({ body: { values: [bitbucketPr()], next: "https://evil.example/x" } }));
    const stopped = await listOpenMergeRequests(away.fn, repo, { authorization: "Bearer t" });
    expect(away.calls).toHaveLength(1);
    expect(stopped.complete).toBe(false);

    const values = Array.from({ length: 50 }, (_, i) => bitbucketPr({ id: i + 1, branch: `b${i}` }));
    const full = await listOpenMergeRequests(fakeFetch(() => ({ body: { values } })).fn, repo, {});
    expect(full.complete).toBe(false);
  });

  it("a refusal throws ApiRefused with the status; a malformed answer throws", async () => {
    const repo = detectProvider("https://gitlab.com/acme/storefront.git")!;
    const refused = listOpenMergeRequests(fakeFetch(() => ({ status: 401, body: { message: "401" } })).fn, repo, {});
    await expect(refused).rejects.toBeInstanceOf(ApiRefused);
    await expect(refused).rejects.toMatchObject({ status: 401 });
    await expect(listOpenMergeRequests(fakeFetch(() => ({ body: { nope: 1 } })).fn, repo, {})).rejects.toThrow();
  });
});

describe("postCommitStatus", () => {
  it("GitLab: POST /projects/:id/statuses/:sha with the preview URL", async () => {
    const f = fakeFetch(() => ({ status: 201 }));
    const repo = detectProvider("https://gitlab.com/acme/storefront.git")!;
    await postCommitStatus(f.fn, repo, { authorization: "Bearer t" }, sha, {
      state: "success",
      url: "https://pv.example.com",
    });
    expect(f.calls[0]!.url).toBe(`https://gitlab.com/api/v4/projects/acme%2Fstorefront/statuses/${sha}`);
    expect(f.calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(f.calls[0]!.init.body))).toMatchObject({
      state: "success",
      target_url: "https://pv.example.com",
      name: "nbo/preview",
    });
  });

  it("Bitbucket: POST .../commit/:sha/statuses/build with the preview URL", async () => {
    const f = fakeFetch(() => ({ status: 201 }));
    const repo = detectProvider("https://bitbucket.org/acme/storefront.git")!;
    await postCommitStatus(f.fn, repo, {}, sha, { state: "failed", url: "https://pv.example.com" });
    expect(f.calls[0]!.url).toBe(
      `https://api.bitbucket.org/2.0/repositories/acme/storefront/commit/${sha}/statuses/build`,
    );
    expect(JSON.parse(String(f.calls[0]!.init.body))).toMatchObject({
      state: "FAILED",
      key: "nbo-preview",
      url: "https://pv.example.com",
    });
  });

  it("a 403 throws ApiRefused", async () => {
    const repo = detectProvider("https://gitlab.com/acme/storefront.git")!;
    await expect(
      postCommitStatus(fakeFetch(() => ({ status: 403 })).fn, repo, {}, sha, { state: "success", url: "x" }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
