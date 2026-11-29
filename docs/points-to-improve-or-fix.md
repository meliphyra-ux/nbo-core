# Points to improve or fix

Known rough edges in NBO: bugs found and fixed (kept for their lessons), and gaps left open on purpose.

**Who this is for:** engineers working on NBO who hit something odd, or who look for the next thing to fix. Each item keeps its number (`#4`, `#17`), which other files cite ("points item 17"); new items take the next number.

**Status:** **Open** (not fixed), **Partly open** (some parts fixed), **Fixed** or **Closed** (settled by a decision), **By design**.

## Contents

- [Index](#index)
- [Local serve and function hosting](#local-serve-and-function-hosting)
- [Next.js producer: build output, PPR and ISR](#nextjs-producer-build-output-ppr-and-isr)
- [Router and spec](#router-and-spec)
- [Cloud Run](#cloud-run)
- [Domains and certificates](#domains-and-certificates)
- [Kubernetes](#kubernetes)
- [Control-plane: git, clouds and transfers](#control-plane-git-clouds-and-transfers)
- [Tests, CI and docs](#tests-ci-and-docs)

## Index

| #   | Area            | Item                                                                     | Status      |
| --- | --------------- | ------------------------------------------------------------------------ | ----------- |
| 1   | Kubernetes      | Deployment to local k8s answers 503 from nginx                           | Fixed       |
| 2   | Next.js         | `onBuildComplete` took 3 minutes on the mock app                         | Fixed       |
| 3   | Next.js         | No progress logs for k8s and `onBuildComplete`                           | Fixed       |
| 4   | Local serve     | Hard-killing `nbo serve` on Windows orphans its function host            | Open        |
| 5   | Cloud Run       | A fresh Cloud Run app hangs, 401s or 404s calling its own SSR function   | Fixed       |
| 6   | Tests           | A CLI process-exit test times out under a full parallel run              | Open        |
| 7   | Local serve     | `invalid transfer-encoding header` on a streamed body                    | Fixed       |
| 8   | Next.js         | PPR resume path: streaming, client navigations, shell revalidation       | Partly open |
| 9   | Next.js         | PPR review leftovers (bots, draft cookie, rewrites, RSC caching, ...)    | Partly open |
| 10  | Domains         | A default address keeps its staging certificate                          | Open        |
| 11  | Cloud Run       | Cloud Run domain mappings: review leftovers                              | Open        |
| 12  | Next.js         | Next.js fixtures don't build twice to the same content id                | Closed      |
| 13  | Cloud Run, CI   | Unkeyed config-hash label; a flaky transfer test                         | Open        |
| 14  | Control-plane   | A Stop during a transfer's edge push slept the whole step delay          | Fixed       |
| 15  | Control-plane   | An unlinked project with a per-project webhook may build a push twice    | Closed      |
| 16  | CI              | `pnpm lint` errors and next-adapter `check-types`                        | Fixed       |
| 17  | Next.js, router | Production ISR leftovers; middleware `x-nbo-*` headers reach the visitor | Open        |
| 18  | Docs            | The core manual has fewer integrity checks                               | Open        |
| 19  | Control-plane   | Published SSH host keys need a manual update                             | Open        |
| 20  | Control-plane   | Some messages still name the dashboard                                   | Fixed       |
| 21  | Next.js         | Give each project a stable server-actions key                            | Open        |
| 22  | Control-plane   | A Google key can't be replaced in place                                  | Open        |
| 23  | Control-plane   | Keyless Google connection leftovers                                      | Open        |

## Local serve and function hosting

### #4 Hard-killing `nbo serve` on Windows orphans its function host (Open)

Observed while verifying Task 9.

- **Symptom.** On Windows, hard-killing `nbo serve` (Task Manager, `Stop-Process -Force`, or a script whose own kill doesn't reach it cleanly) leaves its spawned `funcproxy.NewLocalSpawner` child (the generic Node host) running, holding the function's bundle directory open. A later `nbo serve`/build on the same `.nbo/` dir then fails with `EBUSY`/`resource busy`, and the orphan keeps squatting whatever port it was given.
- **Cause.** `internal/funcproxy.NewLocalSpawner`'s `cleanup()` is correct and does run on a normal Ctrl+C (`os.Interrupt`) exit; the gap is that Windows has no real `SIGTERM` for `cmd/nbo/main.go`'s `signal.Notify(..., syscall.SIGTERM)` to catch, so anything that kills the process more forcefully than Ctrl+C bypasses it entirely.
- **Impact.** Not a Slice 2 blocker: Kubernetes deploys never use `NewLocalSpawner` (functions run as their own Deployment, per Task 8).
- **Fix idea.** Worth a real fix later: Windows Job Objects with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, or an equivalent process-group approach, so an orphan can't outlive its parent regardless of how the parent dies. The workaround is in `docs/local-dev.md`, Cleanup #1.

### #7 `invalid transfer-encoding header` on a streamed body (Fixed)

- **Symptom.** A function whose own handler re-forwards a request's headers/body into its own outgoing `fetch()` call (exactly `entry-shim.mjs`'s own pattern) threw `InvalidArgumentError: invalid transfer-encoding header` the first time that request carried a real streamed body.
- **Cause.** `packages/funcproxy/src/host.mjs` built the `Request` object it hands to a spawned function from the raw incoming HTTP request's own headers with no filtering at all (`Object.entries(req.headers)`), unlike `proxy.ts`'s own `proxyRequest`, which already excludes hop-by-hop headers (`HOP_BY_HOP_HEADERS`) on its own outgoing hop. A streamed body makes Node's http layer set a genuine wire-level `transfer-encoding: chunked` on the incoming request, and that leaked straight through into the function's own `Request`; `fetch()` refuses to let a caller set that header manually, since it manages it itself from whatever body it's given.
- **Fix.** Filter the same hop-by-hop set (duplicated, not imported: `host.mjs` is deliberately a standalone file with no sibling modules at runtime) before building the function's `Request`.
- **Found** running Slice 5's PPR verify script for real: PPR's own internal resume call was the first request through this host that ever carried a real streamed body end to end.

## Next.js producer: build output, PPR and ISR

### #2 `onBuildComplete` took 3 minutes on the mock app (Fixed)

- **Cause.** The fixture's own dependency closure (~19k files) was hashed one file at a time via synchronous `readFileSync`, leaving libuv's I/O threadpool idle.
- **Fix.** Switched to concurrency-capped (`fs/promises`, 64 in flight) hashing in `packages/writer/src/writer.ts`. Measured on the `next-app` fixture: ~154s → ~57s.
- **Left alone.** The copy loop (the other ~18s): parallelizing it safely would need deduplicating write destinations across entries first (a main copy and another entry's hoist copy can target the same path), and that risk wasn't worth the smaller remaining win.

### #3 No progress logs for k8s and `onBuildComplete`, so it looked frozen (Fixed)

Added progress lines (`nbo: ...`) to `packages/writer/src/writer.ts` and `packages/next-adapter/src/adapter.js` for the bundling/digest/write phases, and to `adapters/k8s/image.go` + `adapters/k8s/manifest.go` + `cmd/nbo/main.go`'s deploy wiring for docker build, kind load, kubectl apply, rollout wait, and the nbo cross-compile step.

### #8 PPR resume path in `packages/serve/src/prerender.ts` (Partly open)

Observed reviewing Slice 5's PPR work.

- **The resume response is buffered, not streamed (Fixed).** `streamAfterShell` sends the shell at once, starts the resume concurrently and pipes the function's body after it chunk by chunk (`render()` stays buffered for ISR). A failed resume can no longer change the status, so it is logged and the document is closed after the shell.
- **Client-side navigations and the ISR cache (Fixed; found in the 2026-11-04 review).** A `<Link>` to a PPR page now resumes with an empty body and streams (a plain `GET` got flight data with no hole, on every click), and an `rsc` request neither reads nor writes an ISR entry (one `rsc` request on a miss used to replace the page with flight data for every visitor). Both proved on a real build, the first in headless Chrome.
- **A PPR shell never revalidates (Open).** `translatePrerenders` hardcodes `revalidateSec`/`expireSec` to `0` for every PPR entry and never reads Next's own `initialRevalidate` for one. Next does sometimes report a real number there (900, in one real multi-page cacheComponents build captured this session) for a `"use cache"`/`cacheLife`-backed shell, which this adapter version currently throws away. The shell then stays frozen until the next deploy even where Next itself would have revalidated it. A real fix needs PPR's own routes to re-enter some form of the ISR fresh/stale state machine for the shell specifically, which `handlePrerender`'s PPR branch currently bypasses entirely by design (it never touches the cache at all): a genuinely separate design question from resuming the dynamic hole itself, not a small patch.

### #9 PPR review leftovers (Partly open)

From the 2026-11-04 PPR review and its fix round; left open on purpose.

| Item                                                                  | Status  |
| --------------------------------------------------------------------- | ------- |
| HTML-limited bots get the shell                                       | Open    |
| Next's own draft cookie                                               | Open    |
| `next.config` `rewrites()` are ignored                                | Open    |
| `s-maxage` reaches visitors                                           | Closed  |
| `/x.rsc` seeds are `application/octet-stream`                         | Open    |
| Function trust                                                        | Open    |
| `x-invocation-id` memory                                              | Bounded |
| `previewModeId` in request headers                                    | Open    |
| Next's `revalidatePath()`/`revalidateTag()` don't reach the ISR cache | Open    |
| RSC requests on ISR and hole-less pages aren't cached                 | Open    |

- **HTML-limited bots get the shell (Open).** For bots such as Bingbot and Slackbot Next bypasses the shell, because blocking metadata resolved during a resume lands after `</head>`. NBO doesn't: `prerender.ts` has no bot list. Checked on a real build with a Bingbot user agent: one whole document with the hole, so the page itself is fine. What's lost is dynamic metadata in the head, which the fixture doesn't have, so that part wasn't run. The fix is small but crosses packages: the adapter writes `htmlLimitedBots` into `x-nbo-ppr` (a schema change, and it must be RE2), and such a request takes `renderForOneVisitor`, which works for this already.
- **Next's own draft cookie (Open).** `draftMode().enable()` sets `__prerender_bypass`, which NBO doesn't read, so that visitor gets the build's shell with a hole rendered in draft mode: static parts don't show draft content. On an ISR page the cache answers as usual. `__nbo_bypass` does skip the shell and the cache, but on its own it doesn't turn on `draftMode()` in the app (real build: `draft:false`; with both cookies, `draft:true`).
- **`next.config` `rewrites()` are ignored (Open).** The adapter translates middleware only: rewrites written in `next.config.ts` never reach `routes.json`, and the build doesn't say so. Found building the rewrite check for ppr-app, which uses `proxy.ts` for that reason.
- **`s-maxage` reaches visitors (Closed).** Settled by the Behind Cloudflare design: minimal mode's `cache-control: s-maxage=…` still reaches visitors, but Cloudflare's defaults don't cache HTML or JSON and respect `private` and `no-store`, which NBO sends on RSC and PPR responses. A Cache Everything rule, or one that ignores origin headers, is not supported.
- **`/x.rsc` seeds are `application/octet-stream`.** Next's client doesn't ask for them with `partialPrefetching` off, so nothing reads them yet.
- **Function trust (Open).** The function trusts `next-resume` from anyone who can reach it; NetworkPolicy (needs a CNI that enforces it; dev kind has none) and Cloud Run IAM are the only defence.
- **`x-invocation-id` memory.** A unique id per request means Next keeps up to 150 finished renders per route module that it can never reuse. Bounded.
- **`previewModeId` in request headers.** `entry-shim.mjs` puts it in `x-prerender-revalidate`, so an app that logs or echoes `headers()` leaks the draft secret.
- **Next's `revalidatePath()`/`revalidateTag()` don't reach the ISR cache (Open).** Found proving a server action in real Chrome: the action's answer has the new render and `x-action-revalidated: 1`, but the next document `GET` of an ISR page is the old cached entry until its window ends (900 s on `/action-form`). Only `POST /_nbo/revalidate` clears that cache. Next doesn't name what it revalidated in the response, so fixing it needs a cache handler in the function, or at least dropping the page's own entry when a `POST` answers `x-action-revalidated`.
- **RSC requests on ISR and hole-less pages aren't cached (Open).** Every RSC prefetch or client-side navigation to an ISR or hole-less page is a full render in the function: `prerender.ts` sends them past the cache so flight data and HTML can't swap places. A page with many `<Link>`s to such pages costs one render per link in view, per visitor. Ideas, none built:
  - store flight data in the ISR cache under its own key (the path plus an rsc marker), with the same fresh/stale/expired rules and the same invalidation as the page;
  - answer a static prefetch from the `/x.rsc` seed the build already writes (see the seeds item above);
  - share one in-flight render between identical requests.

  `docs/production.md` tells site authors to use `prefetch={false}` until then.

### #12 Next.js fixtures don't build twice to the same content id (Closed)

From the first real run of `scripts/ci/determinism-next.sh`, 2026-11-08, on a clean worktree of `ccc6a92`: neither Next.js fixture built twice to the same content id, even with `NBO_BUILD_ID` set and `.next/cache` kept. Closed (2026-11-09) by spec 1.0's Determinism rule. The build id fix works: every function bundle and every `_next/static/<id>/` file was identical in both builds. What still differs:

- **The fixtures print the time on purpose.** `fixtures/next-app/app/isr-demo/page.tsx`, `fixtures/ppr-app/app/action-form/page.tsx` and `fixtures/ppr-app/app/cache-life/page.tsx` render `Date.now()`, and Next prerenders them at build time, so `/isr-demo`, `/action-form`, `/cache-life` and their `.rsc` files differ on every build. The conformance transcripts need a value that changes per render, so the pages can't just drop it.
- **Next writes a clock time into the PPR shell's resume state.** In ppr-app, `prerender.json`'s `x-nbo-ppr.postponedState` for `/` ends with Next's compressed resume data cache, and each `"use cache"` entry in it carries `timestamp`, the wall-clock time it was created. Next reads it at resume time to decide whether the entry is stale, so the adapter can't rewrite it without changing behaviour.
- **Decision (spec 1.0).** Neither the fixtures nor the content id change. The rule (`docs/nbo-spec.md` "Determinism") allows two builds of the same commit to differ only in pages the app rendered at build time: prerender seed files in `static.index.json` (digest and size only) and `x-nbo-ppr.postponedState` in `prerender.json`; routes, every `function.json` and `bundle.index.json`, and the rest of the manifest must match.
  - `scripts/ci/nbo-diff.mjs --classify` applies it, `determinism-next.sh` uses it and also runs `nbo validate --strict` on each build, and `determinism-next` lost `allow_failure`.
  - Run on a clean worktree of `8673800` with this change's scripts (2026-11-09, same `NBO_BUILD_ID`, `.next/cache` kept): next-app differed only in `/isr-demo` and `/isr-demo.rsc`; ppr-app only in `/action-form`, `/action-form.rsc`, `/cache-life`, `/cache-life.rsc` and `prerender.json` `/` `x-nbo-ppr.postponedState`. Both pass.
  - Cost: an adapter bug that only touches seed bytes (say, a seed copied from the wrong place) passes as render-only; the conformance transcripts still check the pages' content.

### #17a Production ISR: what stays open (Open)

Found while writing spec 1.0, 2026-11-09. Production ISR was done 2026-11-09: deploys run one cache per app and give each environment a revalidation secret; the edge fans revalidation out to every cloud. Open:

- the cache is in memory only (no persistent cache; a restart renders pages again on demand);
- on Cloud Run, request-based CPU slows a background render between requests;
- a cache that Cloud Run stopped when idle starts cold after about a second;
- the conformance transcripts for a cached page and a revalidation with the generated secret can't hold a per-deploy secret or a timestamped body, so those two exchanges stay serve tests (the fan-out exchange is a platform transcript);
- not tried on a real cluster or Google project.

### #21 Give each project a stable server-actions key (Open)

From the GitLab determinism job, 2026-11-16.

- **Problem.** Inside a container Next makes a new server-actions encryption key on every build (it keeps one in `.next/cache` only outside Docker), and the key salts every server action id. A core building in its container therefore gets a different content id for every rebuild of the same commit, and a redeploy changes the key, so a page loaded before it can no longer call its server actions.
- **Fix.** Cores should give each project a stable secret `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` (base64 of 32 random bytes), stored sealed with the project's variables and passed to every build and to the runtime, so server actions keep working across redeploys and builds are reproducible.
- **Today.** CI pins one per run (`scripts/ci/determinism-next.sh`). Next's draft-mode keys have no such setting; the determinism rule allows them to differ.

## Router and spec

### #17b Middleware response headers named `x-nbo-*` reach the visitor (Open, small)

The router strips only `x-nbo-next`, `x-nbo-rewrite`, `x-nbo-request-headers` and `x-nbo-request-header-*`; any other `x-nbo-*` header a middleware sets is merged into the final response (the app server then replaces `x-nbo-deployment-id`). The spec states this. Decide whether to strip every reserved `x-nbo-*` name except `x-nbo-deployment-id` and `x-nbo-carried-from`; that would be a router change with a transcript, and a minor release if the spec changes.

## Cloud Run

### #5 A fresh Cloud Run app hangs, 401s or 404s calling its own SSR function (Fixed)

Four real bugs found running `scripts/verify-slice3-cloudrun.sh` against a real Google Cloud project across many real deploy cycles, none reachable from a unit test against fakes:

- **Infinite hang.** `internal/funcproxy.MetadataServerIdentityToken` fetched the app's identity token via `http.DefaultClient` (no `Timeout`), and `cachedToken.get` holds a mutex for the whole fetch, so one slow/unreachable metadata-server call hung forever and serialized every other concurrent request to the same function behind it. Fixed in `4044f8d`: gave the metadata-server call its own 5s-timeout `http.Client`, and switched the base URL from the `metadata.google.internal` hostname to the `169.254.169.254` IP (matching Google's own Go metadata client's default).
- **The real root cause, wrong Host header.** `httputil.NewSingleHostReverseProxy`'s default Director rewrites `req.URL.Host` but deliberately leaves `req.Host` (the actual Host header sent on the wire) as the original caller's. That is harmless for Kubernetes' in-cluster Service DNS, which routes by IP:port and ignores Host, but Cloud Run's shared `*.run.app` edge routes by Host/SNI. The proxied request to the function kept carrying the app's own external hostname, so Cloud Run's edge had no matching route and returned a clean, fast 404, never once reaching the function's own IAM check or handler, confirmed via diagnostic logging (`b4ceb16`) showing the function's logs never saw a real Bearer-token request across any run. Every other symptom (401s, 502s, timeouts, "no available instance" 429 storms from code reacting to a problem that wasn't there) traced back to this single bug. Fixed in `2c8d13a`: sets `req.Host = target.Host` before forwarding.
- **Idempotency always redeployed.** Once the 404 bug was fixed and a real request finally succeeded, the _second_ identical deploy still rebuilt everything instead of no-opping. `adapters/cloudrun.ContentIDLabel` truncates a content id to 32 hex chars to fit GCP's 63-char label limit, but `internal/deploy.Deploy`'s no-op check compared that truncated label against the full `sha256:...` id via plain `==`, which can never match. Fixed in `779e753`: added an optional `IDsMatch` comparator to `Deployer` (Kubernetes' annotation storage holds the full id, so its wiring is unaffected) and wired Cloud Run's to truncate both sides the same way before comparing.
- **Retry tuning, now a secondary safety net, not the fix.** The 401/403-retry-with-backoff added in `75eab80`/`31ced58` and the verify script's own patient readiness probing (`3c7cdac` onward) were built chasing what looked like an IAM-propagation delay: real symptoms, wrong theory. They're kept as reasonable defensive behavior for the genuine (much smaller) propagation window, but the actual blocker the whole time was the Host header bug above.

Net effect: a real first-time `nbo deploy --target cloudrun` now serves the app's own function calls immediately, and a second deploy of unchanged content correctly no-ops.

### #11 Cloud Run domain mappings: review leftovers (Open)

From the Cloud Run domains final review, 2026-11-07; left open on purpose.

- **The project address stays `run.app` with an Active mapped domain.** `v2.ts` only prefers custom rows through the edge.
- **A transfer off Cloud Run doesn't mention mapped domains.** They keep going to Cloud Run, while the panel says all traffic moved.
- **A mapping left by a deleted project.** Adding the domain to a new project counts "already exists" as success, and it keeps serving the old service. A fix would compare `spec.routeName`.
- **Teardown runs outside the domain loop's queue**, so a loop pass could recreate a mapping during it. Project delete on an archived environment in another region removes in the wrong region.
- **`verify_pending` retries every 5 minutes for ever**, and Check now does nothing for 60 s after the last check. Slow it after a day and show when it last checked.
- **A failed or unverified row that moves** shows the mapping note though no mapping may exist.
- **The Dockerfile's `beta` component isn't pinned**, so that layer isn't reproducible.

### #13a Cloud Run config-hash label holds plain values hashed without a key (Open)

From the custom environments review, 2026-11-08. adapter-cloudrun `functionDeployConfigHash` hashes the function's config, plain variable values included, into a visible GCP label with no key, so a low-entropy plain value (for example `prod`) can be guessed from the label by anyone who can read the service. A keyed hash (as the env fingerprint uses) would close it.

## Domains and certificates

### #10 A default address keeps its staging certificate (Open)

From the first Hetzner install, 2026-11-06. Turning Let's Encrypt staging off doesn't replace existing certificates, and a project's default host can't be removed and re-added (`domains/domain-routes.ts` refuses it), so browsers warn on it until renewal, about 60 days. `docs/production.md` gives a workaround. A fix would reissue staging certificates when staging is turned off.

## Kubernetes

### #1 Deployment to local k8s answers 503 Service Temporarily Unavailable from nginx (Fixed)

- **Cause.** The static app's `FROM scratch` image had no `/tmp` or `node`, so it couldn't locally spawn the SSR function.
- **Fix.** Implemented Slice 2's Task 8 (functions as their own Deployment/Service, reached by URL baked into `/functions.json` at image-build time) rather than a smaller temporary fix.

## Control-plane: git, clouds and transfers

### #14 A Stop during a transfer's edge push slept the whole step delay (Fixed in `c20131a`)

From the preview deployments work, 2026-11-08. A race in `packages/controlplane/src/deploys/transfer.ts` since the stage work: Stop pressed while an edge push was in flight waited out the full step delay before noticing. One-line fix; the "names only" transfer test is its regression test.

### #15 An unlinked project with a per-project webhook may build a push twice (Closed)

From the GitHub App events work, 2026-11-09. Closed 2026-11-15 (security audit fixes): every push now moves the head through `advanceHead`, a compare-and-set on the push's `before`, for every project, so the webhook and the poller build a push once and a replayed delivery builds nothing.

### #19 Published SSH host keys need a manual update (Open)

From the core split, 2026-11-12. For deploy keys, NBO checks github.com, gitlab.com and bitbucket.org against host keys it carries in `packages/controlplane/src/git/git-host-keys.ts`. If one of them rotates its keys, every deploy-key project on that host fails with a host key error until a new NBO release carries the new keys. Watch the providers' announcements and update the file, or fetch the keys from their published endpoints in a way that can't be tampered with.

### #20 Some messages still name the dashboard (Fixed)

Fixed 2026-11-12: the deploy, control-plane and Terraform provider messages now name the API route (`PUT /projects/{id}/env/{name}`, `POST /projects/{id}/builds`, `GET /projects/{id}/summary`, `PATCH /system/workspace-settings`), the `nbo-server connect` command or the Terraform resource, with tests (`messages_test.go` also keeps "dashboard" out of every schema description).

### #22 A Google key can't be replaced in place (Open)

From the dashboard's cloud connections, 2026-11-16.

- **Problem.** Kubernetes connections have `PUT /system/connections/kubernetes/{id}` to swap credentials; Google has no equivalent. The only way to rotate the service-account key is to disconnect and reconnect, and `DELETE /system/connections/google` is refused while a project runs on Cloud Run, a cluster pushes images to Artifact Registry, or Cloud Run serves or maps a domain. So a key can be rotated only while nothing uses Google Cloud.
- **Fix.** Add `PUT /system/connections/google` (Tier 2, `keyJson` sealed) that tests the new key against the same project before swapping it, and a Replace action in the dashboard.

### #23 Keyless Google connection leftovers (Open)

From the keyless Google connection, 2026-11-17.

- **A keyless connection has no key rotation (Open).** Rotating the core's own Google identity key (the key Google trusts) is not built: it would mean a second key in the provider, then removing the old one, and every project's setup command rerun. Until then the identity key is fixed for the life of the core's database; a lost or leaked one means disconnecting Google and connecting again with a fresh setup command.
- **The image puller's key can't be made under a key-forbidding organization (Open).** With keyless, the core makes the `nbo-puller` key as the deployer. An organization that enforces `iam.managed.disableServiceAccountKeyCreation` (the managed constraint Google Workspace organizations get by default, which the 2026-11-17 spike hit) or the older boolean `iam.disableServiceAccountKeyCreation` refuses it; the connection records a warning and Kubernetes clusters can't pull from Artifact Registry (Cloud Run is unaffected). Fix by giving the cluster another registry; a keyless way to pull (tokens through the cluster) is not designed.
- **A project with no organization was never tried with keyless (Open).** The spike ran in a Workspace organization; the puller key creation there is refused, and the other case (it succeeds) has only run against fakes.
- **The self-check can misread a gcloud notice (Open, fails safe).** `extractJson` in `packages/controlplane/src/clouds/google-wif.ts` takes the text from the first `{` (or `[`) to the last `}` (or `]`) of gcloud's merged output. A notice that holds brackets before or after the JSON can make the parse fail or take too much; the result is a warning ("NBO couldn't read ... for its self-check"), never a failed connection and never a silent pass.

## Tests, CI and docs

### #6 A CLI process-exit test times out under a full parallel run (Open)

Observed verifying Slice 5's PPR plan.

- **Symptom.** `packages/cli/src/__tests__/main.test.ts`'s "the real compiled CLI's own process exit" test has a hardcoded 10s budget for `nbo serve` to log its own listening port before spawning a real next-app build. It passes reliably in isolation (~4-6s) but reproduces a timeout failure consistently under a full, parallel `turbo run test` (every package's suite running concurrently, far more CPU contention than any isolated run).
- **Not a code bug.** Confirmed unrelated to any specific code change: the failure point (server binding its port, before any HTTP request is ever handled) structurally precedes and is independent of `entry-shim.mjs`'s per-request `minimalMode` handling, which only runs lazily once the `ssr` function is first invoked.
- **Fix idea.** An adaptive poll instead of a fixed timeout, matching the pattern already used in `scripts/verify-slice2.sh` and others.

### #13b A flaky transfer test (Open)

From the custom environments review, 2026-11-08. The control-plane test "a transfer started while a newer commit is queued..." fails now and then in the full suite and passes alone. The cause is timing between the queue and the transfer, not a product bug found so far.

### #16 Failures held back by the pipeline (Fixed)

From the GitLab pipeline, 2026-11-09: two failures that predated the pipeline were held back by the pipeline itself, not fixed. Both are fixed now.

- **`pnpm lint` reported about 95 errors (Fixed 2026-11-15).** Core lints clean and the `lint` job blocks the pipeline (`ALLOW_FAILURE` in `scripts/ci/check-pipeline.mjs` is empty). The platform half is a later task.
- **`@nbo/next-adapter` had no `tsconfig.json`, so its `check-types` (`tsc --noEmit`) failed (Fixed 2026-11-12).** The package has a tsconfig (`allowJs`, `checkJs: false`, tests left out, as in the other packages), and `node-checks` runs plain `pnpm check-types`. Its tests are not type-clean yet (query-string imports of the shims, a few implicit `any`s).

### #18 The core manual has fewer integrity checks (Open)

From the core split, 2026-11-12. The manual moved to `docs/manual/`. `pnpm docs:check` checks links, `#heading` anchors (by GitHub's rule), repo paths, settings and the API table, including each route's access. It does not check em dashes, the "Not tried for real yet" labels or quoted messages, which the old in-app suite did. Porting those to `scripts/docs/check-docs.mjs` would close it.
