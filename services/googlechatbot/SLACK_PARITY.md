# Google Chat and Slack parity status

Source review date: 2026-10-30. Live evidence remains dated separately in the
[verification ledger](../../docs/google-chat-parity-verification.md).

Google Chat implements the planned integration, but complete parity remains
unverified. The August release records include signed named-space ingress,
same-message rendering, scoped operations, files, and shared/DM ETL. They do
not certify later changes or the remaining auth-mode, action/form, deletion,
large-file, Console browser, quota, RLS, retention, and same-release gates.

The [October functional parity evidence](../../docs/google-chat-functional-parity-evidence.md)
records real Chrome checks for original-message reactions, both Stop paths,
contextual participation and silence, DM administration and bot restart recovery.
These checks do not close the unrelated older 31-gate matrix.

Use these documents for different purposes:

- [Service README](README.md) and [operator reference](../../docs/pages/reference/google-chat.mdx)
  describe current configuration and behavior.
- [ETL guide](../../docs/pages/operate/google-chat-etl.mdx) covers ingestion and retention.
- [Parity plan](../../plan/feature-google-chat-slack-parity-1.md) defines the 31 verification gates.
- [Verification ledger](../../docs/google-chat-parity-verification.md) records results by release.
- [Official-spec audit](../../docs/google-chat-official-spec-conformance.md) is a dated snapshot.

## Implementation boundaries

| Area | Current behavior | Evidence or remaining check |
| --- | --- | --- |
| Ingress | Three explicit JWT modes; verified Add-on user token, domain allowlist, and Google-confirmed DM required before releasing a requester email. | Named-space Add-on ingress is recorded live; other modes and negative cases remain. |
| Addressing | Exact mentions in spaces/group chats; DMs are addressed to the bot. Actions become durable workflow events. | Mention/app identity has recorded evidence; action, command, form, and suppression scenarios remain. |
| Permissions | Console merges direct and role grants for each exact space/operation and DM target. api-rs checks them before forwarding. | Representative allow/deny operations are recorded; the full same-release matrix remains. |
| Agent credentials | Tools use a Console JWT. api-rs selects a reader from signed claims and authenticates to the private bot API. | Keep Google credentials and the internal key out of sandboxes. |
| Live DM context | Replay retained user turns and delivered assistant answers from Postgres, without Google history reads. Prior attachments become metadata. | Transcript, fold, redelivery, and recovery tests exist; live sandbox-replacement proof remains. |
| Shared context | Fetch named-space/group thread history from Google, then include bounded context in the execution input. | Unmentioned messages are included when the API returns them. |
| Tools | Discovery, history, search, messages, reactions, DM setup/send, and files use scoped api-rs routes. | Search is bounded and reports truncation. No global user directory. |
| Mutations | Update/delete verify app or configured delegated ownership. Uploads are authored by the delegated uploader. | Representative mutations and exact small-file transfer are recorded; full boundary tests remain. |
| Rendering | Edit one thinking acknowledgement. Ordinary answers use Chat text, images use cards, and overflow uses stable message IDs. | Same-message rendering is recorded live. A missing acknowledgement permits replacement; ambiguous failures remain retry obligations. |
| State and recovery | Persist accepted work, dedupe, overrides, DM transcripts, execution IDs, stop intent, Stop-card bindings, and final answers. Per-obligation lock-based leases, a renewed per-thread handoff lock, an authoritative pending-work query on Postgres, bounded concurrent sweeps, and a bounded SIGTERM drain. | Postgres tests cover index eviction, successor ownership, and handoff waiting; built-image Kind and live rollout proof are recorded separately. |
| Cancellation and steering | Mentioned `stop` and a Stop card interrupt the live execution while the stream stays open; stop intent persisted first covers the startup race; stale cards cannot stop newer executions. Same-requester mentioned follow-ups steer the live run; other requesters are refused. | Open-stream and startup/stale regressions pass. Real Chrome Stop-button and text-command tests cancelled executions in 1.129 and 1.030 seconds; cleanup and neutral-wording release status are in the functional evidence. |
| Contextual replies | Mention opts the thread in until stop; exact-space poller collects unmentioned messages; Decisions classifier; silent on decline/error; never steers an active run. | `proactive.e2e.test.ts` and polling tests pass. A deployed real unmentioned follow-up returned its exact sentinel; Stop and closure stayed silent, and a fresh mention re-enabled participation. Provider quality limits are recorded separately. |
| Turn-start reaction | Delegated actor with `chat.messages.reactions` adds and removes a reaction on the original message; failures never block the turn. | The approved exact-scope grant resolved the initial authorization failure. Real original-message eyes and terminal cleanup passed in both approved destinations; reactions remain attributed to the configured delegated user. |
| ETL | Shared-space projection, separate owner-scoped DM rows, resumable pagination, tombstones, retention, and metrics. | Ingestion is recorded live. Deletion convergence, RLS, and retention gates remain. |
| Console | Space and DM grants and scheduled destinations. Upstream removed the Console chat UI. | Automated coverage exists; narrow/wide keyboard interaction evidence remains. |
| Session preferences | Model and reasoning overrides follow the shared harness vocabulary. api-rs pins the initial persona, including no persona; a persona-pinned model overrides model/provider selections; unavailable requested personas produce a fallback notice. | Persona, alias, reasoning, Pi, and notice tests cover the October sync. |

## Platform differences

Google Chat has no equivalent to Slack's streaming and assistant-title APIs.
The bot uses status edits and final message updates. It does not delete the
thinking acknowledgement after a successful final PATCH.

The plan excludes Slack-only objects and several Google-native features,
including a global user directory, App Home, dialogs, dynamic suggestions,
link previews, named-space administration, membership writes, and pins.
Reaction writes exist only as the explicitly configured delegated actor's
turn-start reaction. See CON-001 and CON-002 for the full exclusion list.

The Google Chat `feedback` command derives a bounded view from `dump`. It has
no counterpart to the removed Slack feedback database or persona subsystem.

## Authorization and delegated reads

`CHAT_EVENTS_PATH` is public. Other `/api/chat/*` routes require the private
api-rs key. Agent commands use `/api/google-chat/*` and exact Console claims:
`send_spaces`, `update_spaces`, `delete_spaces`, `upload_spaces`,
`download_spaces`, `history_spaces`, `member_spaces`, `reaction_spaces`, and
`dm_setup_targets`. `reader_subjects` maps authorized spaces to readers selected
by the Console; it does not grant additional operations or destinations.

A zero-space discovery grant returns no results without an upstream call.
Attachment and reaction routes require message-qualified resources. DM setup
and first send use one api-rs request, but separate Google calls. A failed send
can leave the DM created.

Google sends no Add-on user token to a standalone HTTP Chat app, and
`requesting_google_scopes` only makes Chat re-send the same event. The bot
resolves the sender of a Google-signed MESSAGE from `users/<id>` to their
primary email with the Admin SDK directory lookup, as
`GOOGLECHATBOT_DIRECTORY_LOOKUP_USER` over domain-wide delegation
(`sender-lookup.ts`, `ChatEdgeClient.lookupSenderEmail`). Slack has no
equivalent: its user identity comes with every event.

Personal grants in shared spaces diverge from Slack because every Chat session
principal is a space, including a 1:1 DM. api-rs binds a per-user
`gchat-user-<email slug>-<sha256[:12]>` principal (kind `gchat_user`) as the requester of every
Chat turn, DM or group, from the allowlisted sender email (Add-on token or
directory lookup) the bot sends on `/execute` as `googlechat_requester_email` with
`googlechat_request_verified`. It also sends the sender's Google account id as
`googlechat_requester_subject`. api-rs looks for the `gchat_user` principal that account
already has (its `google_subject` label, else the Google sign-in of its linked Console user)
before deriving one from the email, so a person keeps their principal and its `foreign_id`
when their primary email changes. The Console links that principal to its Console user by the
same id before the email; a Console user's stored email does not change on a rename. The Console hoists that principal's hand-granted
non-broker static secrets into the turn's proxy config, which is how a
per-person desktop token follows its owner into a group; Slack, GitHub and
console requesters keep upstream's always-available-wrapper-only hoist. The
gate is `requester.kind = 'gchat_user'` in centaur-console-db's
`sql/effective_credentials.sql`.
Because that turn now carries one person's grants, the bot folds a follow-up
into a running turn only from the same verified sender (`fold-guard.ts`); in a
DM everything folds, in a shared space anyone else gets a "still running"
notice and their message is not appended. slackbotv2 folds every follow-up.

The [operator reference](../../docs/pages/reference/google-chat.mdx#configure-delegated-operations)
lists each delegated subject and scope.

Live DM transcript replay does not need a delegated history token. Shared ETL
app reads use iron-proxy; delegated ETL reads go through the api-rs broker.

## Recovery and limits

The bot waits for Postgres before binding its port. Accepted work moves through
`accepted`, `thinking`, `rendering`, and `final`. Live SSE reconnects use the last
event ID. Restart recovery replays the execution from zero to reconstruct the
answer unless a canonical final is already stored. Age and failure limits stop
indefinite retries, record abandonment in metrics, and replace the thinking
message with a notice that the run could not finish.

The [README](README.md#history-and-files) lists history and file limits, and the
[operator reference](../../docs/pages/reference/google-chat.mdx#conversation-and-file-behavior)
lists message and card limits. Other limits:

| Boundary | Limit |
| --- | --- |
| Retained DM turns or fetched thread history | Configurable, default 50, maximum 1000 |
| JSON control response | 10 MiB |

These are per-operation limits, not an overall memory or queue-capacity bound. The
work-index and lease-ownership defects found in the 2026-09-07 fork review are
closed by the authoritative
pending-work query and the token-checked leases (see the README's recovery
section and `state.test.ts`).

## Validation

Run the service checks in the [README](README.md), then follow the operator
reference for Workspace, Kind, and Console browser verification. Keep all live
results tied to an immutable commit or image digest. TEST-031 requires every
preceding gate to pass on the same evidence identifier.

## Open follow-ups from upstream syncs

Record what a sync did with each upstream change in its pull request. Keep only
unported work and deliberate differences here.

| Upstream change | Google Chat status |
| --- | --- |
| LLM-classified model routing for new `nanocode` threads (#2513, #2515), GPT-6.3 Astra (#2511), Gemini 4 Hydrogen (#2516) | **Follow-up.** The natural-language selector does not offer these models; `--model` accepts their full ids. |
| Proactivity prompts and ordered rules (#2099, #2102), split-message debounce (#2104), debate-between-people classifier line (#2116) | **Follow-up.** Chat keeps the #2081 classifier and its exact-space poller. |
| Progress updates for long-running tasks (#2091) | **Follow-up.** Off by default (`apiRs.activitySummary.progressUpdates.enabled`). The Chat renderer ignores `session.progress_update`. |
| Render index append retried on Postgres deadlock (#2040) | **Follow-up.** `acceptWork` makes the same `appendToList` call. Postgres recovery does not read that list, so a failed append could be logged instead of failing the accept. |
| Preapproved session admission (#1690) | **Follow-up.** googlechatbot has no denial message; add one before enabling `CENTAUR_SESSION_PRINCIPAL_ADMISSION=preapproved`. |
| Acknowledge steering messages (#1519) | **Different by design.** Chat's `reactions.create` is user-auth only, so the acknowledgement is the eager "thinking…" bubble edited into `_Centaur · added to the running turn…_`; the live run deletes the held notices when it finalizes. |

## Rollback

Disable ingress or the googlechatbot workload; disable both shared and DM ETL;
revoke DWD scopes; remove Console grants; and roll workloads back with Helm.
Never leave the public endpoint enabled by turning signature verification off.
The new database objects are additive and should remain through application
rollback until no deployed binary references them.
