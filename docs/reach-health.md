# Reach action health diagnostics

`/reach-status` is a passive configuration/availability view. A declared action, configured credential or working CLI help command is not evidence that a provider can actually serve that action. `liveVerification: not_checked` describes the passive operation itself. The additive `liveChecks` array contains separate observations from explicit checks, where a safe fixture exists. Status never executes a measurement or changes backend selection.

## Explicit checks

Run `/reach-check` for the available canonical channel/action pairs. This is a user slash command, not a model tool or background poll. Fixed fixtures exercise native HTTP acquisition through the existing social and media integrators, not a special success path:

| Channel | Actions |
| --- | --- |
| V2EX | `get_trending`, `get_profile`, `get_community`, `get_community_posts`, `get_notifications --authenticated` |
| YouTube | `search`, `details`, `hot` |
| RSS | `feed` |

Fixtures use fixed public selectors (V2EX `programmer` and the public `Livid` profile, YouTube `IETF` or a known public video, the [RFC Editor feed](https://www.rfc-editor.org/rfcrss.xml)). `get_notifications --authenticated` is an explicit account-private read using the existing V2EX PAT; content is discarded. No new session, token, install, login, browser import, or generic-web fallback is introduced. Other authenticated/CLI/browser actions stay unverified until a safe fixture and applicable session contract are established. Existing API quota and provider limits apply. Each check requests one result, with the existing adapter's upstream page/response limits, and supplies a 20-second cancellation deadline. A non-cooperative adapter cannot keep the user waiting past the deadline; its action remains single-flight until the underlying call settles. There is no background check or new retry loop. After a typed `rate_limited` outcome or backend attempt (even if a fallback succeeds), only that action and unchanged configuration are held for a fixed 60-second local cooldown. `/reach-check` reports the expiry in epoch milliseconds without dispatching; `/reach-status` shows `cooldownUntil` on the observation. This is not a parsed provider `Retry-After`, and it never affects ordinary social/media requests.

The normal adapter must return a validated Northstar envelope matching the channel, action and actual registry backend. Content is discarded before reporting. The diagnostic emits `healthy` for normalized usable output (including valid empty private notifications); `degraded` for partial/degraded or fallback-backed output, including failed sibling attempts; `inconclusive` for an unexpectedly empty public fixture; or `failed` with a closed code for invalid output, an upstream failure or timeout. These observations are fixture-specific, not a platform-wide health certificate. A missing stable fixture, caller cancellation, or stale history is not a provider failure. The check does not infer login from raw response text.

## Freshness and regressions

`liveChecks` carries `channel`, `action`, `freshness` (`not_checked`, `fresh`, `stale`), and where available a last observation (epoch-millisecond `checkedAt` and `expiresAt`, result state, safe backend/code, optional closed per-backend attempt records and failed backend identifiers, prior working timestamp and regression/recovery flags). A check expires after 15 minutes or when its effective registered credential/proxy configuration changes. Historical stale observations are marked as such, never served as current health. Configuration-specific fingerprints use a process-local keyed MAC and never appear in the output. All records stay in process memory, bounded by the fixture list; a new process has no prior observations. Nothing is persisted to disk. Credential rotation invalidates old observations rather than treating the new credential as a regression. A same-configuration failure after a working check, or degradation after a healthy check, is marked as a regression; a subsequent healthy check reports recovery. Cancelling a check keeps the previous observation unchanged. Concurrent checks for the same action do not launch duplicate requests; even after a timeout or cancellation, a still-running adapter cannot be overlapped by another check.

No provider content, query, credentials, URLs, raw exceptions or fingerprint values are included in observations. The attempt history is code/registry-ID only. No observations authorize any execution or modify credentials, ranking, backend order, fallback policy, or the model-facing capability registry.

Deferred extensions: safe fixtures for additional authenticated adapters, login-wall quality checks, provider Retry-After parsing and browser life-cycle regression work, pending typed evidence; new platforms require separate review.
