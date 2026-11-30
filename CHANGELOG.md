# Changelog

What changed in each release of NBO, newest first. Before you upgrade lists what to do once after updating.

## v2026.11.30 (2026-11-30)

### New

- **Deploy a branch or a commit.** `POST /projects/{id}/builds` takes a `branch` (and a full or short `revision`). The production branch builds Production, a custom environment's branch builds that environment, any other branch builds a preview for it (made on the spot, kept 7 days). `GET /projects/{id}/git/branches` lists the branches and where each one would go.
- **Previews for GitLab and Bitbucket.** For projects on gitlab.com or bitbucket.org, every open merge or pull request gets a preview, rebuilt on each push and removed when it closes or merges. The preview's address goes back to the merge request as a commit status when the project's token allows it. Requests from forks are skipped. Turn it off per project with the `mergeRequestPreviews` setting.
- **A preview domain.** Set `previewDomain` (for example `preview.example.com`) and every preview also answers at `<preview>.preview.example.com`, after one wildcard DNS record pointing at the edge. Needs the public edge on Kubernetes; setting it is Tier 2, like adding a domain.

### Fixed

- Branch names sent to the API are checked against git's rules and must exist in the repository before anything runs.
- A cloud error while making a preview answers 502, as the environments API does.

### Before you upgrade

- **Merge request previews start on their own.** After the upgrade, projects on gitlab.com or bitbucket.org get a preview for every open merge or pull request within a minute or two. If you don't want that for a project, set `mergeRequestPreviews` to `false` right after upgrading.
- For the commit status on the merge request, GitLab needs a token with `api` scope; Bitbucket needs "Pull requests: Read" and "Repositories: Write". Without it, previews still work and only the status is skipped.

## v2026.11.29.2 (2026-11-29)

### Fixed

- A Cloud Run domain waiting for Google to verify it shows Google's own reason.

## v2026.11.29 (2026-11-29)

### Fixed

- On a Compose install, the build settings (`NBO_BUILD_*`) you set in `.env` now reach NBO.
- A server with fewer CPUs than `NBO_BUILD_CPUS` (2 by default) still builds, with as many CPUs as it has, and the build log says so.

## v2026.11.21.2 (2026-11-21)

### New

- Builds reach the public internet but not your private network or the cloud's metadata address: NBO adds the firewall rules for its build network itself (`NBO_BUILD_EGRESS=restricted`, the default).

### Before you upgrade

- If a build needs a private address, or NBO can't add the rules (rootless Docker, Docker Desktop), builds fail and say so. Set `NBO_BUILD_EGRESS=open` to build without the rules; on a Compose install that setting in `.env` reaches NBO from `v2026.11.29`.

## v2026.11.21 (2026-11-21)

### New

- AWS Lambda is a cloud: connect AWS with `nbo-server connect aws` and deploy a project to it, alone or next to your other clouds.
- Builds run in a throwaway container, apart from NBO and from other builds, so a repository's code never sees NBO's files or credentials.
- Builds of different environments of one project run side by side; two builds run at once on a server (`NBO_BUILD_CONCURRENCY`).
- A build starts only when the server has enough free disk (`NBO_BUILD_MIN_FREE`, 10 GB by default), and stops if the disk fills up.

### Fixed

- A custom domain mapped on Cloud Run shows as the project's address.
- Plain variables no longer show as Secret in the hosted dashboard, and their values show.

### Before you upgrade

- **Builds run in containers.** The first build pulls the build image `node:24-bookworm` (a few hundred MB). It has Node.js 24, npm, git, python3, make and g++; pnpm and Yarn work through corepack, at the version your `packageManager` field names. Each build may use 2 CPUs and 4 GB of memory; on a server with 8 GB of memory or less, set `NBO_BUILD_CONCURRENCY=1` in `.env`. An `NBO_BUILD_IMAGE` of your own needs corepack, or pnpm and Yarn of its own.

## v2026.11.19.3 (2026-11-19)

### New

- Deployment protection: a project can ask visitors for a password before they open its environments, either every environment except Production or all of them. Changing it redeploys the live builds it covers. See [Deployment protection](https://github.com/meliphyra-ux/nbo-core/blob/main/docs/manual/protection.md).

### Fixed

- On Cloud Run, a public site no longer answers `403` to every visitor in a Google Workspace organisation that restricts sharing to its own domain.

## v2026.11.19.2 (2026-11-19)

### Fixed

- The DNS records a domain needs (the edge's record, and Cloud Run's mapping records) show their targets in the hosted dashboard, instead of "[withheld over the link]".

## v2026.11.19 (2026-11-19)

### New

- Each release now has a tag named by its date, such as `v2026.11.19` (a second release that day gets `.2`), and an image with the same tag. `nbo-server link status` shows the release your server runs as `version`.
- Next.js 14 and 15 apps build and deploy, with no change to `next.config`. They run on Next.js's own server; their ISR pages are cached in memory, per instance.

### Before you upgrade

These notes are for a server that runs an NBO from before release tags. Each one is dated: skip it if the NBO you came from is that date or newer (`git log -1 --format=%cs` in your NBO folder shows its date).

- **From 2026-11-08: save the Hetzner load balancer location.** NBO now reads it from your nodes. Run `nbo-server cluster update-setup <id> --admin-kubeconfig-file -` once per cluster with admin credentials, then remove the `NBO_LB_ANNOTATIONS` line from `.env` and run `docker compose up -d`. Keep the line until you have done this.
- **From 2026-11-08: redeploy once.** A cloud sends `x-nbo-deployment-id` and keeps the previous build's hashed files only from its next real deploy. Deploying a build that is already live skips it, so push a commit or change a variable.
- **From 2026-11-08: environments.** The first start gives every project Production, Preview and Development. Everything that exists becomes Production's, so no running site changes. Each environment address takes its own Let's Encrypt certificate, which counts toward the weekly limit.
- **From 2026-11-08: the image is about 130 MB bigger,** because it carries the Terraform provider. `docker compose exec nbo nbo-server api GET /system/terraform-provider` lists the downloads.
- **From 2026-11-09: apps with ISR pages redeploy once to get a cache.** Reinstall the edge first, then start a fresh build of the branch or deploy the live build again; no commit is needed. Until then their pages are not cached and revalidation answers `401`. See [Page cache and revalidation](https://github.com/meliphyra-ux/nbo-core/blob/main/docs/manual/cache.md).
- **From 2026-11-09: Neutral Build Output spec 1.0.** The first new build of each project that has functions deploys once, because its content id changed. Stored builds can still be deployed.
- **From 2026-11-12: the dashboard, sign-in, the GitHub App, previews and Speed Insights storage moved to the hosted dashboard.** If sign-in was on, a request that reaches NBO's port with no token may now do everything: keep the port on `127.0.0.1` (the default `compose.yaml` does) and reach NBO through an SSH tunnel. Tokens made for a Viewer or a Developer stop working. Previews become ephemeral environments. NBO prints a notice at every start about the moved features' tables it keeps; it is not an error.
- **From 2026-11-12: the API lost its `/api/controlplane` prefix.** Point Terraform's `endpoint` (or `NBO_ENDPOINT`) and your scripts at NBO's own address with no path, such as `http://localhost:8081`. Projects linked to the old GitHub App keep building, about 45 seconds after a push, but their check runs stop; give such a project a deploy key or token of its own with `PUT /projects/{id}/git` and add its webhook (`POST /projects/{id}/webhooks/github`). See [Private repositories](https://github.com/meliphyra-ux/nbo-core/blob/main/docs/production.md#4-private-repositories).
