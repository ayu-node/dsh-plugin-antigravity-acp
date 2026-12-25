# Antigravity ACP (v0.9.4-beta.7)

> Local beta; 0.9.3 remains the public release. On a resume-capable CLI, switching beyond four warm sessions can retain up to eight RAM-only recovery entries for one hour (512 KiB serialized total). Restoring an entry still takes time and does not guarantee a cache hit. Today’s cache hit rate is input-weighted across valid readings only. Legacy and unreported samples are not counted as zero.

[中文](README.md) · [Changes](CHANGELOG.md) · [Notices](NOTICE.md) · [Report an issue](SUPPORT.md)

This community plugin connects DeepSeek Harness (DSH) to the official Antigravity CLI for chat, images, session reuse and usage reporting. It is not a Google or DSH product. The CLI runs locally, but messages, images, context and tool results may reach a remote model service. Session reuse does not guarantee a cache hit or faster replies.

Version 0.9.3 prioritizes foreground turns and distinguishes direct-only searches from recursive matches. Recognized tool opt-outs suppress optional examples without changing permissions. Automatic title usage is included in account totals.

## Installation and first use

Use an approved isolated environment. Requires Node.js >= 24, DSH >= 0.2.1-rc.2 and the official CLI >= 1.5.1. Windows with Node 24 was used for local checks. Earlier desktop evidence covers DSH Desktop 0.14.1 with an existing account, not a clean install of this package. macOS and Linux remain unverified.

1. Match the archive against SHA256SUMS.txt. Choose one format. The ZIP root contains package.json, cordis.patch.yml and lib; the TGZ has a package/ prefix. Marketplace and npm versions may differ. Verify the exact version before installing.
2. Use only a local import mechanism explicitly supported by the test host, selecting the archive or package root as required. Stop if unavailable or conflicting. The existing provider ID is retained: never load both copies together.
3. In Settings → Antigravity ACP → Account, open the first-use checks. Verify host, Node, CLI, sign-in and models. Install the official CLI and authorize separately with consent. agy-fast is optional.
4. Refresh models, then confirm model and thinking level in the composer. With approval, ask for “OK” and reopen to verify state. Chat and automatic titles may incur usage.

## Upgrade, remove and roll back

Upgrades from 0.7.0 and 0.7.2 are supported by the offline rehearsal. Rolling back to either and recording usage can discard the newer automatic failover preference. Prefer a verified 0.8.2 backup. Review settings without overwriting newer usage. The developer preflight checks package contents and an optional rollback target; it never changes DSH.

Quit the idle test host after saving drafts. Back up the complete previous package and test data separately. Verify the replacement and use the host's supported upgrade path; never merge files. Recheck version, tool preferences, models and usage after restart. On failure, quit and restore the previous package, not account data. Remove only the test plugin, retaining data; stop if the host requires wiping data. Recheck preferences after reinstall. Real DSH lifecycle acceptance is pending.

## Recovery and diagnostics

Unused warm-up sessions expire after 10 minutes via the existing idle timer, with no automatic refill on expiry. The 15-minute idle policy for regular chats is unchanged.

Latency cohorts distinguish direct answers, tool requests, answers to tool results and chained calls using structured input and delivered output. Means include prep plus ACP first text, not host tool execution. Foreground join time is part of resume wait. Earlier background work is estimated by subtraction. Event-to-text time is not necessarily reasoning time. Check exact parents for duplicate directory names.

Expand recent usage for the current account. Among the latest eight reported attempts, successful initial conversation calls contribute to nearest-rank prep + ACP first-text P50/P95 (may include tool protocol). Client-first and resume cohorts can overlap. Missing cache counts are not misses. Per-instance keyed fingerprints of system, tools and actual delta are account scoped, skipped above 524288 UTF-16 units, never persisted or used for matching. Compare binding decisions rather than codes across restarts. Only blank spare warmup after successful startup restoration gets a 300 ms grace period; no request sleeps or extra prompts.

Foreground recovery prefers the exact prefix. A single changed standalone host clock line can reuse a recent, originally bound template with a separate clock update. Other mismatches retain the lightweight fallback or create a new session. Diagnostics distinguish restore decisions and local pipe completion (not server receipt). One deadline timer enforces idle lifetimes independently of usage polling.

A foreground follow-up arriving before eviction can reuse an exact live match after 15 and up to 60 idle minutes. No keepalives or longer background retention. Restore timings include close waits and RPC time; 10 s flags describe stages, not causes. Delta source bytes exclude separators and are not model tokens. Only identical adjacent plain runtime/time reminders within one delta are merged.

Foreground turns (including titles) defer spare session creation until 300 ms of idle time. In-flight requests remain intact. Initialization, authentication and background restore may overlap preparation. Write submission, first update, first event and first text are offsets from prompt start, not additive costs or server-only latency.

On capable clients, session/resume replays the exact original system append once when the binding matches. Legacy sessions and mismatches retain the lightweight tool and glob reminder. Restored connections get a 15-minute idle window from successful pre-resume without changing history recency. Ordinary turns do not resend either. Diagnostics separate direct, joined, fallback and already-ready recovery. At most one idle partner may be resumed per connection. The usual 10-minute window extends to 30 minutes for verified histories previously used within two minutes of each other. This may incur CLI work, not extra model prompts. Replay bytes are not token counts. No model cost reduction is claimed.

## Offline checks for maintainers

Use Node 24 and a clean checkout with full history. Run `npm run release:source`, `npm run release:check`, `npm run release:upgrade` and `npm run release:acceptance` in order. The last step installs the local TGZ offline, removes it and reinstalls it with a synthetic profile. This is not a DSH lifecycle test. Repository previews use synthetic data rendered by the plugin components; stable archives include these previews.

## FAQ and privacy

Missing or incompatible CLI? Check setup before approving installation or an update. Check connectivity first; refresh an empty model list. Reauthorize only on confirmed expiry. Wait on rate limits; check model group and reset period for low quota.

Local reuse is not a model cache hit. Missing usage is not zero. Titles may count separately. Cancelling does not undo usage; check the prior attempt before retrying.

Messages, images, context, tool definitions and results may reach the provider through the CLI. Quota refresh can contact external services. Tools may read or change workspace files. Local state includes account status, preferences, usage and session indexes. The CLI handles authorization separately. Do not share profiles, raw logs or private files.
