// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright 2026 Nikita Dovhich

// The preview domain: a project setting (e.g. preview.example.com) that
// gives every live ephemeral stage a second host, <hostLabel>.<previewDomain>,
// as a domain row of kind "preview" on that stage. The edge routes it and the
// certificate loop certifies it like the stage's other rows, so the ephemeral
// certificate cap (cert-policy.ts) applies. Removing the stage removes its rows.
import type { Mode } from "../mode.js";
import type { Project, Store } from "../store/store.js";
import { ErrConflict, ErrInvalid } from "../store/errors.js";
import { hasOwnHost, type Stage } from "../stages/stages.js";
import { normalizeDomainHost, type Domain } from "./domains.js";

const targetNames: Record<string, string> = { cloudrun: "Cloud Run", lambda: "AWS Lambda" };

// A host name is at most 253 characters and each label 63; a preview's
// label (a hostLabel) is at most 40, plus its dot.
const maxPreviewDomain = 253 - 41;
const fitsDns = (host: string): boolean => host.length <= 253 && host.split(".").every((l) => l.length <= 63);

// parsePreviewDomain checks a previewDomain setting for projectId and returns
// it; "" clears it. ErrInvalid for a bad name, ErrConflict when the project
// can't have one.
export function parsePreviewDomain(store: Store, mode: Mode, projectId: string, value: unknown): string {
  if (typeof value !== "string")
    throw new ErrInvalid('previewDomain must be a domain name such as preview.example.com, or "" for none');
  if (value === "") return "";
  const host = normalizeDomainHost(value);
  if (host !== value) throw new ErrInvalid(`previewDomain must be lowercase with no trailing dot, like "${host}"`);
  if (host.length > maxPreviewDomain)
    throw new ErrInvalid(
      `previewDomain is at most ${maxPreviewDomain} characters, so a preview's name (up to 40) fits the 253 a host name can have`,
    );
  const project = store.getProject(projectId);
  if (project.edgeHost === host || store.listDomains(projectId).some((d) => d.host === host && d.kind !== "preview"))
    throw new ErrInvalid(
      `"${host}" is already one of this project's addresses; previews need a name of their own, such as preview.${host}`,
    );
  if (mode !== "production") throw new ErrConflict("A preview domain needs the public edge (production mode)");
  if (store.getServerSettings().edgeClusterId === "")
    throw new ErrConflict("A preview domain needs the public edge. Install the edge first (nbo-server edge install)");
  const targets = [...new Set(store.listEnvironments(projectId).map((e) => e.target))];
  if (!targets.includes("kubernetes"))
    throw new ErrConflict(
      `A preview domain needs the public edge, which serves previews on Kubernetes; this project runs ${
        targets.length === 0 ? "on no cloud yet" : `only on ${targets.map((t) => targetNames[t] ?? t).join(" and ")}`
      }`,
    );
  return host;
}

// previewHostFor: the stage's host under its project's preview domain, or ""
// (no setting, not a live ephemeral stage). The label is the stage's
// hostLabel (its host's first label minus --<project>), else its pv- name.
export function previewHostFor(stage: Stage, project: Pick<Project, "name" | "previewDomain">): string {
  if (project.previewDomain === "" || stage.kind !== "ephemeral" || !hasOwnHost(stage)) return "";
  const first = stage.host.split(".")[0]!;
  const suffix = `--${project.name}`;
  const label = first.endsWith(suffix) && first.length > suffix.length ? first.slice(0, -suffix.length) : stage.name;
  return `${label}.${project.previewDomain}`;
}

// usedHosts: every host something already answers at: domain rows, and
// every project's and stage's own host.
function usedHosts(store: Store, domains: Domain[]): Set<string> {
  const used = new Set(domains.map((d) => d.host));
  for (const p of store.listProjects()) {
    used.add(p.edgeHost);
    for (const s of store.listStages(p.id, { includeEphemeral: true })) used.add(s.host);
  }
  used.delete("");
  return used;
}

// syncPreviewHosts makes projectId's preview rows match its setting: each
// live ephemeral stage gets its host, rows on another name go. A host in use
// elsewhere is skipped (never shared): the first stage to take a name keeps
// it, and the next sync gives it to a skipped one once it is free. Stages
// being removed are left to their removal, which deletes their rows and
// certificates. The caller pushes the edge and deletes removed hosts' certificates.
export function syncPreviewHosts(store: Store, projectId: string): { added: string[]; removed: string[] } {
  const project = store.getProject(projectId);
  const domains = store.listDomains();
  const used = usedHosts(store, domains);
  const out = { added: [] as string[], removed: [] as string[] };
  for (const stage of store.listStages(projectId, { includeEphemeral: true })) {
    if (stage.kind !== "ephemeral" || stage.removal !== "") continue;
    const want = previewHostFor(stage, project);
    const rows = domains.filter((d) => d.stageId === stage.id && d.kind === "preview");
    for (const d of rows) {
      if (d.host === want) continue;
      store.deleteDomain(d.id);
      used.delete(d.host);
      out.removed.push(d.host);
    }
    // Too long for DNS (a preview domain set before the cap): previewAddress says so.
    if (want === "" || !fitsDns(want) || rows.some((d) => d.host === want) || used.has(want)) continue;
    try {
      store.addDomain(projectId, want, "preview", "edge", stage.id);
      used.add(want);
      out.added.push(want);
    } catch (err) {
      console.error(
        `control-plane: project ${project.name}'s ${stage.name} environment: ${want} not recorded: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return out;
}

// previewAddress: what a stage view says of its preview-domain host: its URL
// (https once its certificate is active), or why it has none.
export function previewAddress(
  store: Store,
  stage: Stage,
  project: Pick<Project, "name" | "previewDomain">,
): { previewUrl: string; previewNote: string } {
  const want = previewHostFor(stage, project);
  if (want === "") return { previewUrl: "", previewNote: "" };
  if (!fitsDns(want))
    return {
      previewUrl: "",
      previewNote: `${want} is too long for a host name (253 characters, 63 a part), so this preview has no address under ${project.previewDomain}; choose a shorter preview domain`,
    };
  const domains = store.listDomains();
  const row = domains.find((d) => d.stageId === stage.id && d.kind === "preview" && d.host === want);
  if (row) return { previewUrl: `${row.status === "active" ? "https" : "http"}://${row.host}`, previewNote: "" };
  // Not recorded yet (the next sync adds it), or taken.
  if (!usedHosts(store, domains).has(want)) return { previewUrl: "", previewNote: "" };
  return {
    previewUrl: "",
    previewNote: `${want} is already in use by another site, so this preview has no address under ${project.previewDomain}`,
  };
}
