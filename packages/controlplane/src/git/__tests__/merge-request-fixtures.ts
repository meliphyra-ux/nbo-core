// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright 2026 Nikita Dovhich

// A fake fetch and the GitLab and Bitbucket API answers the merge request tests use.

export const mrSha = "a".repeat(40);

// fakeFetch answers with body (JSON) and status, and records every call.
export function fakeFetch(
  answer: (url: string, init: RequestInit) => { status?: number; body?: unknown; headers?: Record<string, string> },
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const { status = 200, body = {}, headers = {} } = answer(url, init);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  }) as typeof fetch;
  return { fn, calls };
}

// Recorded shapes, cut to the fields NBO reads (and one it ignores).
export const gitlabMr = (over: Record<string, unknown> = {}) => ({
  id: 9001,
  iid: 7,
  project_id: 42,
  title: "Add the cart",
  state: "opened",
  source_branch: "feature/cart",
  target_branch: "main",
  source_project_id: 42,
  target_project_id: 42,
  sha: mrSha,
  web_url: "https://gitlab.com/acme/storefront/-/merge_requests/7",
  ...over,
});

export const bitbucketPr = (over: { id?: number; branch?: string; from?: string | null; title?: string } = {}) => ({
  id: over.id ?? 3,
  title: over.title ?? "Add the cart",
  state: "OPEN",
  links: { html: { href: `https://bitbucket.org/acme/storefront/pull-requests/${over.id ?? 3}` } },
  source: {
    branch: { name: over.branch ?? "feature/cart" },
    commit: { hash: "aaaaaaaaaaaa" },
    repository: over.from === null ? null : { full_name: over.from ?? "acme/storefront" },
  },
  destination: { branch: { name: "main" }, repository: { full_name: "acme/storefront" } },
});
