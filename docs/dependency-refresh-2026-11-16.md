# Dependency and Pi-host refresh — 2026-11-16

## Ordered work

1. Reconciled the pre-existing in-flight GitHub/search/social/fetch changes on `main`, checked typecheck, full tests (4,253 passed, 0 failed), build, and diff integrity, then committed `a285f5f` independently.
2. Updated Atlas package dependencies and lockfile to Pi 1.5.2, Google GenAI 3.3.0, MCP SDK 1.32.2, TypeBox 1.4.7, agent-browser 0.43.0, unpdf 2.2.1 and latest compatible Node 24 types. Kept the agent-browser exact-version admission gate and adjusted fixtures/policy comments; confirmed the installed v0.43.0 locator action vocabulary.
3. Upgraded Scrapling from 0.4.11 to 0.5.1. Its removed DynamicFetcher path now maps to StealthyFetcher.fetch, keeping the browser blocked-domain policy, while static Fetcher.get retains safe redirects and the timeout unit conversion. Both child interpreter and sanitized child environment now respect resolved operator configuration. Created an isolated Python 3.11 venv at `~/.local/share/pi-atlas/scrapling-venv`, installed `scrapling[fetchers]==0.5.1`, installed browser resources, and set the local ignored `.env` interpreter path. Python environment dependency check and embedded worker health succeeded.
4. Updated the installed OpenCLI to 2.0.3 and verified the relevant read-only CLI grammar through `--help`; updated registry and installer pins. Upgraded yt-dlp to 2026.10.26. Refreshed installed uv-managed dependencies for rdt-cli, twitter-cli, xhs-cli, and bilibili-cli, retaining their exact root pins. Homebrew reported no newer `ffmpeg` or `gh` formula versions.
5. Updated compatible Rust dependency lockfile entries; `cargo test --locked --workspace --manifest-path rust/Cargo.toml` passed.

## Validation

- TypeScript typecheck: passed.
- `npm test`: 4,255 passed, 0 failed, 9 skipped.
- `npm run build`, `npm pack --dry-run --json`, `git diff --check`: passed.
- Pi 1.5.2 extension loader: one extension loaded, no loader errors; allowed tools registered.
- Scrapling: isolated venv health reports Python 3.11.14 and Scrapling 0.5.1; focused bridge/config tests passed.

## Intentionally retained gates / unverified behavior

- `pi-subagents` is a separate co-installed producer. Its checked-in `VERIFIED_RUNTIME_HOST_VERSIONS` advertises only Pi 0.85.1 and 0.87.1. Atlas must not silently claim that runtime-RPC support is verified on Pi 1.5.2 or weaken the producer's fail-closed gate. That producer requires its own compatibility tests/change before cross-extension leaf RPC can be certified.
- Sidecar ML dependencies and SHA-256-hashed lock are deliberately pinned. Changing Torch/sentence-transformers requires a dedicated complete CPU stack/lock rebuild and CI smoke, not an unreviewed broad upgrade.
- Anonymous live Scrapling page fetching was not confirmed: the smoke check against `example.com` was stopped by DNS resolution before the Python fetch. Health/import and isolated dependency checks succeeded, but browser rendering against real sites remains unverified.
- OpenCLI 2.0.3 command syntax was inspected; authenticated live output was not sampled, so older normalization fixtures do not establish live response-shape compatibility.
- The shared Homebrew Python 3.11 environment contains unrelated package conflicts; Atlas now selects its separately checked, compatible Scrapling venv rather than relying on that shared environment.

These items are explicit follow-up gates, not silent success assumptions. All commits are local until deliberately pushed.
