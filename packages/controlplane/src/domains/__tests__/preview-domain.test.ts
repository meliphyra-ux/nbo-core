// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright 2026 Nikita Dovhich

import { describe, it, expect, afterEach, vi } from "vitest";
import { startHarness, type Harness } from "../../__tests__/v2-harness.js";
import { renderDesiredTable } from "../../edge/edge-table.js";
import { certSecretName } from "../../edge/edge-manifests.js";
import { pollOnce } from "../../git/poller.js";
import { syncPreviewHosts } from "../preview-domain.js";
import type { Stage } from "../../stages/stages.js";

const harnesses: Harness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of harnesses.splice(0)) await h.close();
});

const base = "34-1-2-3.sslip.io";

// prod: production mode with the edge on a connected cluster, and a project
// shop whose Production runs on that cluster (target: its cloud).
async function prod(target: "kubernetes" | "cloudrun" | "lambda" = "kubernetes") {
  const h = await startHarness({ mode: "production", v2: { run: async () => "" } });
  harnesses.push(h);
  const cluster = h.store.saveKubernetesConnection(
    {
      name: "edge",
      server: "https://edge.example:6443",
      registry: { kind: "custom", server: "ghcr.io", username: "me" },
    },
    { kubeconfig: "k" },
  );
  h.store.updateServerSettings({ edgeClusterId: cluster.id, edgeAddress: "34.1.2.3" });
  const id = project(h, "shop", target, cluster.id);
  return { h, id };
}

function project(h: Harness, name: string, target: string, clusterId: string): string {
  const p = h.store.createProject(name);
  h.store.setGitConfig(p.id, {
    repo: `https://github.com/acme/${name}.git`,
    productionBranch: "main",
    framework: "static",
    buildCommand: "true",
    outputDir: "dist",
    spa: false,
  } as never);
  h.store.updateProject(p.id, { edgeHost: `${name}.${base}` });
  h.store.createEnvironment(p.id, target, target, target === "kubernetes" ? JSON.stringify({ clusterId }) : "{}");
  return p.id;
}

async function addPreview(h: Harness, id: string, hostLabel: string): Promise<Stage> {
  const res = await h.call("POST", `/projects/${id}/stages`, {
    kind: "ephemeral",
    branch: `feature/${hostLabel}`,
    hostLabel,
    clouds: [{ target: "kubernetes" }],
    ttlHours: 24,
  });
  expect(res.status, res.text).toBe(201);
  return h.store.getStage(res.json.id);
}

const previewRows = (h: Harness, id: string) =>
  h.store
    .listDomains(id)
    .filter((d) => d.kind === "preview")
    .map((d) => [d.host, h.store.getStage(d.stageId).name]);

const setDomain = (h: Harness, id: string, previewDomain: unknown) =>
  h.call("PATCH", `/projects/${id}/settings`, { previewDomain });

async function stageView(h: Harness, id: string, stageId: string) {
  return (await h.call("GET", `/projects/${id}/stages`)).json.find((s: { id: string }) => s.id === stageId);
}

// remove: DELETE the preview and wait for its removal to finish.
async function remove(h: Harness, id: string, stage: Stage): Promise<void> {
  expect((await h.call("DELETE", `/projects/${id}/stages/${stage.id}`)).status).toBe(202);
  for (let i = 0; i < 100 && h.store.getStage(stage.id).removal !== "removed"; i++)
    await new Promise((r) => setTimeout(r, 20));
  expect(h.store.getStage(stage.id).removal).toBe("removed");
}

// live: the stage's cloud has a deploy and all its traffic, so the edge routes it.
function live(h: Harness, id: string, stage: Stage): void {
  const env = h.store.listEnvironments(id, { stageId: stage.id })[0]!;
  const d = h.store.createDeployment(env.id);
  h.store.completeDeployment(d.id, "sha256:x", "http://pv.shop.svc:80");
  h.store.setTrafficWeights(id, { [env.id]: 100 }, stage.id);
}

describe("the previewDomain project setting", () => {
  it("is in the summary, empty by default; PATCH sets and clears it", async () => {
    const { h, id } = await prod();
    expect((await h.call("GET", `/projects/${id}/summary`)).json.project.previewDomain).toBe("");
    const res = await setDomain(h, id, "preview.example.com");
    expect(res.status, res.text).toBe(200);
    expect(res.json.project.previewDomain).toBe("preview.example.com");
    const cleared = await setDomain(h, id, "");
    expect(cleared.status).toBe(200);
    expect(cleared.json.project.previewDomain).toBe("");
  });

  it("must be a lowercase DNS name of two labels or more (400)", async () => {
    const { h, id } = await prod();
    for (const bad of [
      "example",
      "Preview.Example.com",
      "*.preview.example.com",
      "preview..example.com",
      "-a.example.com",
      "preview.example.com.",
      "1.2.3.4",
      42,
      null,
    ])
      expect((await setDomain(h, id, bad)).status, JSON.stringify(bad)).toBe(400);
    expect(h.store.getProject(id).previewDomain).toBe("");
  });

  it("must leave room for a 40-character label: the whole host fits 253 characters (400)", async () => {
    const { h, id } = await prod();
    // 207 + n characters: 212 leaves room for "<40 characters>.", 213 doesn't.
    const long = (n: number) => `${"a".repeat(50)}.${"b".repeat(50)}.${"c".repeat(50)}.${"d".repeat(50 + n)}.com`;
    expect((await setDomain(h, id, long(5))).status).toBe(200);
    const res = await setDomain(h, id, long(6));
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/212/);
  });

  it("can't be the project's own address or one of its domains (400)", async () => {
    const { h, id } = await prod();
    h.store.addDomain(id, "www.example.com", "custom");
    for (const taken of [`shop.${base}`, "www.example.com"]) {
      const res = await setDomain(h, id, taken);
      expect(res.status).toBe(400);
      expect(res.json.error).toContain(taken);
    }
  });

  it("is refused with the reason on a Cloud Run only or Lambda only project, and without the edge (409)", async () => {
    for (const target of ["cloudrun", "lambda"] as const) {
      const { h, id } = await prod(target);
      const res = await setDomain(h, id, "preview.example.com");
      expect(res.status).toBe(409);
      expect(res.json.error).toMatch(/Kubernetes/);
    }
    const { h, id } = await prod();
    h.store.updateServerSettings({ edgeClusterId: "" });
    const res = await setDomain(h, id, "preview.example.com");
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/edge/);
    // Clearing it is always fine.
    expect((await setDomain(h, id, "")).status).toBe(200);
  });
});

describe("preview hosts under the preview domain", () => {
  it("each preview answers at <hostLabel>.<previewDomain>: a domain row the edge serves, its URL on the stage", async () => {
    const { h, id } = await prod();
    const before = await addPreview(h, id, "feat-x");
    expect((await setDomain(h, id, "preview.example.com")).status).toBe(200);
    // A preview made after the setting gets its host at once.
    const after = await addPreview(h, id, "feat-y");
    expect(previewRows(h, id).sort()).toEqual([
      ["feat-x.preview.example.com", before.name],
      ["feat-y.preview.example.com", after.name],
    ]);
    expect(await stageView(h, id, before.id)).toMatchObject({
      previewUrl: "http://feat-x.preview.example.com",
      previewNote: "",
    });
    // Production has none.
    expect(await stageView(h, id, h.store.productionStage(id).id)).toMatchObject({ previewUrl: "", previewNote: "" });

    live(h, id, before);
    const table = renderDesiredTable(h.store, { challenges: {} });
    expect(table.targets["feat-x.preview.example.com"]?.backends).toEqual(table.targets[before.host]?.backends);
    expect(table.targets["feat-x.preview.example.com"]?.backends?.[0]?.weight).toBe(100);

    // Active once its certificate is: https.
    const row = h.store.listDomains(id).find((d) => d.host === "feat-x.preview.example.com")!;
    h.store.updateDomain(row.id, { status: "active" });
    expect((await stageView(h, id, before.id)).previewUrl).toBe("https://feat-x.preview.example.com");
  });

  it("changing the setting moves the hosts; clearing it removes them", async () => {
    const { h, id } = await prod();
    const pv = await addPreview(h, id, "feat-x");
    await setDomain(h, id, "preview.example.com");
    await setDomain(h, id, "pr.example.org");
    expect(previewRows(h, id)).toEqual([["feat-x.pr.example.org", pv.name]]);
    await setDomain(h, id, "");
    expect(previewRows(h, id)).toEqual([]);
    expect((await stageView(h, id, pv.id)).previewUrl).toBe("");
  });

  it("removing the preview removes its host", async () => {
    const { h, id } = await prod();
    const pv = await addPreview(h, id, "feat-x");
    await setDomain(h, id, "preview.example.com");
    live(h, id, pv);
    expect(previewRows(h, id)).toEqual([["feat-x.preview.example.com", pv.name]]);
    await remove(h, id, pv);
    expect(previewRows(h, id)).toEqual([]);
    expect(renderDesiredTable(h.store, { challenges: {} }).targets["feat-x.preview.example.com"]).toBeUndefined();
  });

  it("two previews on one name: the first keeps it, the other is skipped with a note, never shared", async () => {
    const { h, id } = await prod();
    const other = project(h, "blog", "kubernetes", h.store.getServerSettings().edgeClusterId);
    const mine = await addPreview(h, id, "feat");
    const theirs = await addPreview(h, other, "feat");
    await setDomain(h, id, "preview.example.com");
    await setDomain(h, other, "preview.example.com");
    expect(previewRows(h, id)).toEqual([["feat.preview.example.com", mine.name]]);
    expect(previewRows(h, other)).toEqual([]);
    const view = await stageView(h, other, theirs.id);
    expect(view.previewUrl).toBe("");
    expect(view.previewNote).toContain("feat.preview.example.com");
    expect(view.previewNote).toContain("already in use");

    // Within one project too: a preview left on an older base domain has the same label.
    const old = h.store.createEphemeralStage(id, {
      branch: "feature/old",
      host: "feat--shop.old.example.net",
      expiresAt: "",
      label: "",
    });
    syncPreviewHosts(h.store, id);
    expect(previewRows(h, id)).toEqual([["feat.preview.example.com", mine.name]]);
    expect((await stageView(h, id, old.id)).previewNote).toContain("already in use");

    // Once the name is free, the next sync (the poll tick) gives it to one
    // skipped preview: shop's older one, as shop is synced first.
    await remove(h, id, mine);
    await pollOnce({
      store: h.store,
      queue: h.v2.queue,
      edgeSync: h.v2.edgeSync,
      lsRemoteHeads: async () => new Map(),
    });
    const owners = h.store.listDomains().filter((d) => d.host === "feat.preview.example.com");
    expect(owners.map((d) => d.stageId)).toEqual([old.id]);
    expect((await stageView(h, other, theirs.id)).previewNote).toContain("already in use");
  });

  it("the poll tick adds hosts the setting asks for", async () => {
    const { h, id } = await prod();
    const pv = await addPreview(h, id, "feat-x");
    h.store.updateProject(id, { previewDomain: "preview.example.com" });
    expect(previewRows(h, id)).toEqual([]);
    await pollOnce({
      store: h.store,
      queue: h.v2.queue,
      edgeSync: h.v2.edgeSync,
      lsRemoteHeads: async () => new Map(),
    });
    expect(previewRows(h, id)).toEqual([["feat-x.preview.example.com", pv.name]]);
  });

  it("the poll tick deletes the certificate of a host it removes", async () => {
    const { h, id } = await prod();
    await addPreview(h, id, "feat-x");
    expect((await setDomain(h, id, "preview.example.com")).status).toBe(200);
    h.store.updateProject(id, { previewDomain: "pr.example.org" });
    const deleted: string[] = [];
    await pollOnce({
      store: h.store,
      queue: h.v2.queue,
      edgeSync: h.v2.edgeSync,
      lsRemoteHeads: async () => new Map(),
      certs: { deleteCert: async (name: string) => void deleted.push(name) },
    });
    expect(deleted).toEqual([certSecretName("feat-x.preview.example.com")]);
  });

  it("a host too long for DNS is skipped with a note, not logged every tick", async () => {
    const { h, id } = await prod();
    const pv = await addPreview(h, id, `f${"x".repeat(39)}`);
    // Set in the store: the route refuses one this long.
    h.store.updateProject(id, {
      previewDomain: `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.com`,
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const tick = () =>
      pollOnce({ store: h.store, queue: h.v2.queue, edgeSync: h.v2.edgeSync, lsRemoteHeads: async () => new Map() });
    await tick();
    await tick();
    expect(previewRows(h, id)).toEqual([]);
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("not recorded"))).toEqual([]);
    expect((await stageView(h, id, pv.id)).previewNote).toMatch(/too long/);
  });
});
