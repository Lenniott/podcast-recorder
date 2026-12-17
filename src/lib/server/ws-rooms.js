/**
 * WebSocket room management.
 *
 * Each browser tab sends a stable `clientId` (random string stored in
 * sessionStorage). If a tab reconnects (HMR, network blip, etc.) the
 * server closes the old connection and replaces it — so you never see
 * ghost "Host" badges pile up.
 *
 * Rooms are capped at 2 connections (host + guest). A third attempt is
 * rejected immediately.
 *
 * A connection must carry the same `pr_auth_<slug>` room-password session
 * cookie every HTTP route under /rec/[slug] already requires (set once the
 * room password is entered — see +page.server.js) — verified before
 * anything else on 'connection', same as an unknown/expired room. This is
 * the WS side of the room's password gate, not a separate one: the room
 * password is the only secret here, the slug in the URL is not.
 *
 * Protocol (client → server):
 *   { type: 'join', name, clientId }     — announce on connect
 *   { type: 'ping', seq, sentAt }        — clock sync probe
 *   { type: 'clap' }                     — broadcast sync clap
 *   { type: 'take_marker' }              — same as clap (timestamp, from,
 *                                          triggerAtMs) with a longer lead so
 *                                          both peers can show a countdown.
 *                                          Take start after both Check Turns
 *                                          pass (3000ms lead).
 *   { type: 'take_marker', edge: 'end' } — the tail: 2000ms lead, echoed with
 *                                          edge: 'end'. Any other edge is
 *                                          treated as a start.
 *   { type: 'recording_session', phase }
 *                                        — change desired room recording state.
 *                                          The host controls it while present;
 *                                          otherwise the guest controls it.
 *                                          Accepted state is echoed to everyone.
 *   { type: 'recording_session_sync', phase }
 *                                        — read current state after reconnect.
 *                                          phase seeds only an uninitialized room.
 *   { type: 'recording_session_request', action }
 *                                        — request start/stop, or host refusal
 *                                          (`dismissed`). The request belongs to
 *                                          the room and survives reconnects.
 *   { type: 'recording_state', state, startedAt? }
 *                                        — 'recording' | 'stopped'. startedAt is the
 *                                          recorder's Date.now() when this take began
 *                                          (resent on registerResync so the clock does
 *                                          not restart after a reconnect).
 *   { type: 'server_copy_progress', state, percent }
 *                                        — this peer's server-copy upload status, sent by
 *                                          $lib/server-copy/server-copy-upload.js's caller (see the
 *                                          room page) on every threshold-crossing progress
 *                                          change and again on every reconnect (state is
 *                                          not remembered across a dropped connection, same
 *                                          as recording_state). state is one of
 *                                          'unavailable' | 'in_progress' | 'complete' | 'failed';
 *                                          percent is a rounded 0-100 integer, never a byte count.
 *   { type: 'mic_info',        label }   — selected mic display name; stored on the peer
 *                                          and included in presence. Re-announce on
 *                                          registerResync after reconnect (server forgets it).
 *   { type: 'recording_check', open, sessionId, roundId, revision, action? }
 *                                        — listen-back modal is up for this peer
 *                                          (`open` → presence `checking`). The room
 *                                          recording state validates confirm/reject
 *                                          against the current session/round/revision.
 *                                          Presence replays `check` and `checkTurn`;
 *                                          registerResync re-announces visibility and
 *                                          confirmed preview without starting a round.
 *   { type: 'recording_check_clear', sessionId, roundId } — invalidates the sender's clip.
 *   { type: 'recording_check_feedback', target, sessionId, roundId, attemptId, clipId, decision }
 *                                        — host feedback on a single guest clip, never a turn change.
 *   { type: 'recording_check_preview', sampleRate, pcm, clipId, locked, micLabel, requested }
 *                                        — one-shot Int16 PCM (base64) from confirmed
 *                                          writes during the listen-back check. Relayed
 *                                          to the other peer, never stored, never
 *                                          written to disk. pcm is capped
 *                                          (MAX_SHARE_PCM_BASE64_CHARS). Re-sent when
 *                                          the recorder clicks Listen back.
 *   { type: 'yt_duck', talking }         — hold-to-talk; any peer; room ORs all holds
 *   { type: 'transcript_activity', active }
 *                                        — sent by transcript-capture.js while an
 *                                          interim (non-final) speech result is
 *                                          in flight, i.e. "a transcript_line is
 *                                          probably about to land" — cleared the
 *                                          moment that line is finalized, or
 *                                          after a short no-further-interim
 *                                          decay, or on stop(). Ephemeral, like
 *                                          yt_duck's `talking`: tracked only on
 *                                          the peer object, never persisted, and
 *                                          the room broadcasts the OR across all
 *                                          peers (anyoneTranscribing) rather than
 *                                          this sender's raw value — so it means
 *                                          "someone's speech is being processed
 *                                          right now," not "this specific peer
 *                                          is." This is deliberately NOT the
 *                                          interim text itself — no live
 *                                          streaming of unfinalized words to
 *                                          other peers, just a heads-up that
 *                                          something is coming.
 *   { type: 'tab_create', tabId, title? }
 *                                        — client-generated tabId (like clientId);
 *                                          host and guest are equally allowed
 *   { type: 'tab_switch', tabId }        — changes the room's shared active tab.
 *                                          tabId must name a real entry in
 *                                          tabs.list; anything else is
 *                                          refused. That includes the
 *                                          reserved Transcript id, which was
 *                                          briefly a valid destination and
 *                                          is not one any more (ADR-0008,
 *                                          ticket 06): the Transcript became
 *                                          a personal, local facet of each
 *                                          participant's own right-hand
 *                                          panel, so "am I looking at the
 *                                          Transcript" is not room state and
 *                                          never crosses this socket at all.
 *                                          The id lives on purely as the
 *                                          storage key for Turn-anchored
 *                                          Annotations (see annotation_create
 *                                          below).
 *   { type: 'tab_close',  tabId }        — refused if it's the only tab left,
 *                                          and always refused for the reserved
 *                                          Transcript id (it is never in
 *                                          tabs.list to begin with — "cannot
 *                                          be closed" is structural, not a
 *                                          special-cased check)
 *   { type: 'tab_video',  tabId, action, videoId, playing, positionSec }
 *                                        — action: 'load' | 'clear' | 'control';
 *                                          full desired video state for that tab;
 *                                          videoId '' clears it. No host gate —
 *                                          any peer may load/clear/control any tab.
 *   { type: 'tab_text',   tabId, text }  — full shared text for that tab
 *                                          (last write wins, no host gate)
 *   { type: 'tabs_sync' }                — request a full replay (structure +
 *                                          per-tab video/text, and the full
 *                                          transcript-so-far). Used when the
 *                                          UI remounts without a WS reconnect.
 *   { type: 'transcript_line', speaker, text }
 *                                        — append one new, already-finalized
 *                                          Transcript line (see CONTEXT.md's
 *                                          Turn/Transcript and ADR-0002).
 *                                          Any peer may send
 *                                          one at any time — this is
 *                                          deliberately NOT the same
 *                                          mechanism as tab_text: the server
 *                                          only ever appends, never replaces,
 *                                          so two lines from two speakers
 *                                          arriving close together both
 *                                          survive in a stable (arrival)
 *                                          order instead of one silently
 *                                          overwriting the other.
 *   { type: 'research_ask', entryId, question,
 *     currentTab?, transcript?, videoTitle? }
 *                                        — manual "ask a question" (ticket 04).
 *                                          The Definition/Facts/Answer Turn
 *                                          Actions that once rode this same
 *                                          message with a turnId/actionId are
 *                                          retired (ADR-0008, ticket 07) —
 *                                          every lookup but typed Ask is now
 *                                          a Custom Prompt, triggered from a
 *                                          highlight via annotation_ask
 *                                          below, never this message.
 *                                          Host-only by default — a guest
 *                                          peer is refused with `error` and
 *                                          no entry is created — unless
 *                                          Guest Research Access is on for
 *                                          this room (see CONTEXT.md); the
 *                                          same gate covers annotation_ask.
 *                                          entryId is client-generated (like
 *                                          tab_create's tabId). The WS server
 *                                          creates the pending entry and owns
 *                                          its provider call and completion.
 *                                          Placeholder ingredients are included
 *                                          only if the typed question references
 *                                          them. Ask always requests Blocks. Filed
 *                                          under the room's CURRENT active tab
 *                                          (server-determined, never
 *                                          client-supplied) — this is what
 *                                          keeps an entry strictly scoped to
 *                                          whichever Tab was active at ask time.
 *   { type: 'research_remove', entryId }
 *                                        — host-only by default (same gate
 *                                          as research_ask) discards one
 *                                          research card outright (unlike
 *                                          resolve/error, which change
 *                                          status but keep the entry).
 *                                          Removes it from the tab's stored
 *                                          history so a late joiner never
 *                                          sees it again.
 *   { type: 'research_prompt_ask', entryId, customPromptId,
 *     currentTab?, transcript?, videoTitle? }
 *                                        — fire one Custom Prompt with no
 *                                          highlight involved (structured-
 *                                          research-output panel-buttons
 *                                          feature) — the panel-button
 *                                          mirror of annotation_ask below,
 *                                          for a Custom Prompt whose
 *                                          template does not reference
 *                                          `{selection}` (see db.js's
 *                                          listCustomPromptSummaries). Fully
 *                                          server-resolved exactly like
 *                                          annotation_ask — customPromptId
 *                                          names the prompt, the template
 *                                          itself is NEVER on the wire, and
 *                                          currentTab/transcript/videoTitle
 *                                          are Placeholder ingredients only
 *                                          (the server keeps just what the
 *                                          template references). Unlike
 *                                          annotation_ask there is no quote
 *                                          to anchor to, so the result is a
 *                                          research entry (pending ->
 *                                          answered/errored via
 *                                          research_entry, exactly like
 *                                          research_ask), not an Annotation
 *                                          — filed under the room's CURRENT
 *                                          active tab, server-determined,
 *                                          same rule research_ask uses.
 *                                          Gated by Guest Research Access
 *                                          exactly like every other Research
 *                                          Assistant action.
 *   { type: 'annotation_create', tabId, id, kind, quote, text }
 *                                        — create one Annotation (ADR-0008,
 *                                          ticket 03). Unlike research_ask
 *                                          there is no pending/resolve round
 *                                          trip: a Comment's content is
 *                                          already fully known client-side
 *                                          (a person just typed it), so the
 *                                          server validates, stores and
 *                                          broadcasts the finished entry in
 *                                          one step.
 *                                          `id` is client-generated (like
 *                                          research_ask's entryId) so the
 *                                          creating browser can recognise
 *                                          the server's echo of its own
 *                                          Annotation; re-sending the same
 *                                          id is idempotent (see
 *                                          annotation-outbox.js — a create
 *                                          sent into a dropped socket is
 *                                          re-sent on reconnect).
 *                                          `tabId` IS honoured here, unlike
 *                                          research_ask's (which forces the
 *                                          room's active tab): an Annotation
 *                                          is anchored to the tab whose text
 *                                          was highlighted, and someone
 *                                          switching tabs between
 *                                          highlighting and submitting must
 *                                          not have it re-filed under a tab
 *                                          that never held the quote. It is
 *                                          still validated against the
 *                                          room's real tabs, never trusted
 *                                          blind.
 *                                          `author` is NOT read off the
 *                                          wire — the server stamps the
 *                                          creating peer's own join name, so
 *                                          nobody can post under someone
 *                                          else's name.
 *                                          Deliberately NOT gated by Guest
 *                                          Research Access — see the handler.
 *   { type: 'annotation_remove', annotationId }
 *                                        — removes one Annotation. Any joined
 *                                          participant may do this; Guest
 *                                          Research Access controls AI spend,
 *                                          not shared Annotation cleanup.
 *   { type: 'annotation_ask', tabId, id, kind: 'card', customPromptId,
 *     quote, currentTab?, transcript?, videoTitle?, participantContext? }
 *                                        — fire one Custom Prompt against a
 *                                          highlighted excerpt (ADR-0008,
 *                                          ticket 05). The Card half of the
 *                                          same Annotation list
 *                                          annotation_create writes Comments
 *                                          into, so its result lands in one
 *                                          shared list rather than a second
 *                                          one.
 *                                          Unlike annotation_create this DOES
 *                                          need a pending/resolve round trip
 *                                          — the body is a Research Assistant
 *                                          answer nobody has yet — so the
 *                                          server stores a pending Annotation,
 *                                          broadcasts it as annotation_entry
 *                                          immediately, runs the lookup, and
 *                                          then broadcasts the resolved
 *                                          annotation_entry, or
 *                                          annotation_error if it failed.
 *                                          Gated by Guest Research Access
 *                                          exactly like research_ask: this is
 *                                          an AI call spent on the room's
 *                                          behalf, which is what that gate is
 *                                          for (a Comment isn't, which is why
 *                                          annotation_create above is
 *                                          ungated).
 *                                          `customPromptId` names one of the
 *                                          deployment's Custom Prompts. The
 *                                          template itself is NEVER on the
 *                                          wire — the server looks it up and
 *                                          resolves the Placeholders, so a
 *                                          participant's browser never holds
 *                                          the show's prompt text.
 *                                          `quote` becomes both the frozen
 *                                          Annotation quote and the value of
 *                                          the `{selection}` Placeholder.
 *                                          currentTab/transcript/videoTitle
 *                                          are Placeholder ingredients only:
 *                                          the server keeps just the ones the
 *                                          chosen template actually references
 *                                          and drops the rest before the
 *                                          request is built (see
 *                                          buildCustomPromptRequest — that
 *                                          discard is the ADR's spoiler-risk
 *                                          lesson made structural).
 *                                          participantContext is a bounded,
 *                                          explicit addendum for this one
 *                                          invocation. It is appended even
 *                                          when the template has no matching
 *                                          Placeholder and preserved on the
 *                                          Card for later readers.
 *                                          `id` is client-generated and, like
 *                                          annotation_create, idempotent: a
 *                                          replayed ask re-broadcasts the
 *                                          stored Annotation and does NOT
 *                                          spend a second lookup.
 *
 * Protocol (server → client):
 *   { type: 'presence',        peers: [{name, recording, checking, serverCopyState, serverCopyPercent, micLabel}],
 *                              checkTurn? }
 *                                        — `checkTurn` is the room Check Turn from
 *                                          the authoritative recording-session check (also included as `check`).
 *   { type: 'recording_check_preview', clientId, sampleRate, pcm }
 *                                        — relay of the sender's listen-back clip;
 *                                          `clientId` is the recorder, not the listener.
 *   { type: 'server_copy_token', clientId, token }
 *                                        — sent ONLY to the connection whose 'join' just
 *                                          claimed this clientId, never broadcast (ticket
 *                                          11: bind server-copy clientId to owner). `token`
 *                                          is a stateless (slug, clientId)-scoped capability
 *                                          token (auth.js's makeServerCopyToken) the client
 *                                          must present on every server-copy/{session,chunks,
 *                                          finalize} request alongside this clientId — it's
 *                                          what proves the caller actually owns the clientId,
 *                                          since clientId itself is broadcast presence data
 *                                          and the room's session cookie is identical for
 *                                          every participant.
 *   { type: 'pong',            seq, clientSentAt, serverReceivedAt }
 *   { type: 'clap',            timestamp, from, triggerAtMs }
 *   { type: 'take_marker',     timestamp, from, triggerAtMs, edge? }
 *                                        — same clock-offset scheduling as clap;
 *                                          longer lead for a visible countdown.
 *                                          edge is 'end' only for the tail.
 *   { type: 'recording_session', phase, initialized, hostClientId, request }
 *                                        — authoritative room snapshot, including
 *                                          the pending guest request. Capture
 *                                          status still comes from each browser's
 *                                          real recording_state, never this flag.
 *   { type: 'recording_session_request', action: 'dismissed', from, clientId }
 *                                        — refusal notification for the requester.
 *   { type: 'recording_state', name, state }
 *   { type: 'yt_duck',         talking } — true while any peer is holding Talk
 *   { type: 'transcript_activity', active }
 *                                        — true while ANY peer currently has an
 *                                          interim result in flight (same OR
 *                                          shape as yt_duck's talking); sent to
 *                                          every peer including the sender, and
 *                                          replayed once on join so a late
 *                                          joiner isn't stuck assuming false.
 *   { type: 'tabs_state',      tabs: [{id, title}], activeTabId }
 *                                        — structural changes (create/switch/close)
 *                                          and replayed in full to late joiners.
 *                                          `tabs` never includes the Transcript
 *                                          (it is sibling content, not a tab —
 *                                          see room-state-store.js), but
 *                                          `activeTabId` CAN be the reserved
 *                                          Transcript id when the room is
 *                                          currently looking at it — that's
 *                                          still one shared value for
 *                                          everyone, exactly like any real tab.
 *   { type: 'tab_video',       tabId, videoId, playing, positionSec,
 *                              positionAtMs, triggerAtMs }
 *                                        — broadcast on command, replayed per-tab
 *                                          (for tabs with a loaded video) to late
 *                                          joiners. Timing fields (all server
 *                                          clock), same lead-time scheme as before:
 *                                            triggerAtMs  — when every client should
 *                                                           apply this state (~lead
 *                                                           ms ahead, absorbs WS
 *                                                           jitter)
 *                                            positionAtMs — timeline origin for
 *                                                           effectivePosition(); late
 *                                                           join keeps the stored
 *                                                           positionAtMs and gets a
 *                                                           fresh triggerAtMs
 *   { type: 'tab_text',        tabId, text }
 *                                        — broadcast to everyone except the sender
 *                                          (so a typist's own Notes surface
 *                                          isn't clobbered mid-keystroke), replayed
 *                                          per-tab (for tabs with non-empty text)
 *                                          to late joiners
 *   { type: 'transcript_state', lines: [{id, speaker, text, at}] }
 *                                        — the room's full Transcript-so-far, in
 *                                          order; sent once per join and once per
 *                                          tabs_sync (mirrors tabs_state/tab_text's
 *                                          own replay-on-join pattern), always
 *                                          BEFORE any live transcript_line for
 *                                          that connection. Not scoped to a tab —
 *                                          the Transcript is one room-wide,
 *                                          permanent, uncloseable Tab, not an
 *                                          entry in tabs_state's tabs list.
 *   { type: 'transcript_line',  id, speaker, text, at }
 *                                        — one appended line, broadcast to EVERY
 *                                          peer including the sender (unlike
 *                                          tab_text) since the Transcript has no
 *                                          local optimistic UI to protect from a
 *                                          clobber — the server is the single
 *                                          source of truth for line order. `at`
 *                                          is the server's Date.now() when it was
 *                                          appended; `id` is stable for Svelte
 *                                          keying, never reused.
 *   { type: 'research_entry',   tabId, entry }
 *                                        — one research entry created or
 *                                          updated (pending -> answered/
 *                                          errored), broadcast to EVERY peer
 *                                          including the sender — same
 *                                          reasoning as transcript_line: no
 *                                          local optimistic UI to protect,
 *                                          the server is the single source of
 *                                          truth for entry status. `entry` is
 *                                          `{id, tabId, question, status,
 *                                          answer, citations, blocks,
 *                                          error, at}`; `status` is 'pending'
 *                                          | 'answered' | 'errored'. `blocks`
 *                                          (see research-blocks.js;
 *                                          structured-research-output ticket
 *                                          03) is null unless the triggering
 *                                          panel-button Custom Prompt asked
 *                                          for structured output and the
 *                                          reply had something to report —
 *                                          `answer` always carries a readable
 *                                          flattened-text fallback either
 *                                          way, mirroring annotation_entry's
 *                                          own `blocks`/`text` pair below.
 *   { type: 'research_state',   tabId, entries }
 *                                        — one tab's full research history so
 *                                          far, in order; sent once per tab
 *                                          that has any entries, on join and
 *                                          on tabs_sync (mirrors tab_video/
 *                                          tab_text's own per-tab replay),
 *                                          always BEFORE any live
 *                                          research_entry for that connection.
 *   { type: 'research_removed', tabId, entryId }
 *                                        — one research entry deleted
 *                                          outright, broadcast to EVERY peer
 *                                          including the sender (same
 *                                          reasoning as research_entry — the
 *                                          server is the single source of
 *                                          truth for the tab's history).
 *   { type: 'annotation_entry', tabId, entry }
 *                                        — one Annotation added, broadcast
 *                                          to EVERY peer including the
 *                                          sender (same reasoning as
 *                                          research_entry: the panel has no
 *                                          local optimistic row to protect,
 *                                          and the sender's own copy of the
 *                                          entry — id, author and `at`
 *                                          included — should be the server's,
 *                                          not a locally invented one).
 *                                          Mirrors research_entry exactly.
 *                                          `entry` is `{id, tabId, kind,
 *                                          quote, text, status, error,
 *                                          citations, blocks, customPromptId,
 *                                          author, at}`; `kind` is
 *                                          'comment' (a person typed it) or
 *                                          'card' (a Custom Prompt produced
 *                                          it — see ANNOTATION_KINDS).
 *                                          `status` is 'answered' from
 *                                          birth for a Comment, and
 *                                          'pending' -> 'answered' |
 *                                          'errored' for a Card. `quote` is the
 *                                          exact text highlighted at
 *                                          creation, frozen: it is never
 *                                          recomputed or replaced by
 *                                          anything, and an Annotation whose
 *                                          quote has since been edited out
 *                                          of Notes still exists and still
 *                                          shows that quote. `blocks` (see
 *                                          research-blocks.js) is null unless
 *                                          the triggering Custom Prompt asked
 *                                          for structured output and the
 *                                          reply had something to report —
 *                                          `text` always carries a readable
 *                                          fallback either way, so a renderer
 *                                          that only reads `text` is never
 *                                          wrong, only plainer.
 *   { type: 'annotation_state', tabId, entries }
 *                                        — one tab's full Annotation list so
 *                                          far, in creation order; sent once
 *                                          per tab that has any, on join and
 *                                          on tabs_sync, always BEFORE any
 *                                          live annotation_entry for that
 *                                          connection. Mirrors
 *                                          research_state exactly.
 *   { type: 'annotation_removed', tabId, annotationId }
 *                                        — one Annotation deleted outright,
 *                                          broadcast to EVERY peer so both
 *                                          its panel row and best-effort
 *                                          Notes/Transcript highlight clear.
 *   { type: 'annotation_error', tabId, id, message, entry }
 *                                        — a Card's Research Assistant
 *                                          lookup failed (ADR-0008, ticket
 *                                          05). Like an errored research
 *                                          entry, the
 *                                          Annotation moves from pending to
 *                                          errored with a visible reason,
 *                                          never left stuck pending with no
 *                                          explanation. `entry` is the
 *                                          errored Annotation itself, so a
 *                                          listener can upsert it through
 *                                          the same reducer annotation_entry
 *                                          uses; `message` repeats
 *                                          `entry.error` for a listener that
 *                                          only wants the reason. The
 *                                          errored state is stored too, so a
 *                                          late joiner's annotation_state
 *                                          replay shows the same thing.
 *   { type: 'error',           message }
 *   { type: 'rejected',        message }
 */

import { getRoomBySlug, saveRoomContent, loadRoomContent, getCustomPrompt } from './db.js'
import { guestJoinDecision, noteAdmittedGuest } from './guest-join.js'
import { getHostClaim, verifySessionToken, makeServerCopyToken } from './auth.js'
import { createRoomStateStore, getRoomStateGraceMs } from './room-state-store.js'
import { askResearchAssistant, buildAskRequest, buildCustomPromptRequest } from './research-assistant.js'
import { parseResearchCard } from '../research/research-card.js'
import { decodeInt16PcmBase64 } from '../recording/recording-check-share.js'
import {
  RECORDING_SESSION_REQUEST_TYPE,
  RECORDING_SESSION_TYPE,
  RECORDING_SESSION_SYNC_TYPE,
  createRoomRecordingState
} from '../recording/synced-recording-session.js'
import {
  TAKE_MARKER_EDGE_END,
  TAKE_MARKER_LEAD_MS,
  TAKE_MARKER_TAIL_LEAD_MS,
  TAKE_MARKER_TYPE
} from '../recording/take-marker.js'

const MAX_PEERS = 2
const CLAP_LEAD_MS = 250 // shared future trigger — absorbs per-client WS jitter
const TAB_VIDEO_LEAD_MS = 250 // same idea as clap: schedule apply slightly in the future
const YT_VIDEO_ID = /^[\w-]{11}$/
const SERVER_COPY_STATES = new Set(['unavailable', 'in_progress', 'complete', 'failed'])

// rooms: Map<slug, Map<clientId, peer>>
// peer: { ws, clientId, name, recording, slug, role, claimedHost, guestAiAllowed,
//         joinedAt, talking, transcribing, serverCopyState, serverCopyPercent,
//         serverCopyTakeId, micLabel, checking }
const rooms = new Map()

// slug -> 'idle' | 'recording'. Room-level Synced Recording Session, set
// only by a host-originated recording_session message. Forgotten when the
// reconnect grace expires after the last peer leaves.
const recordingSessions = new Map()
// Keep authoritative identities across the room socket reconnect backoff.
const recordingSessionEvictions = new Map()
const RECORDING_RECONNECT_GRACE_MS = 60_000

// A room's tabs/text/video, Transcript (ticket 01), per-tab Research
// Assistant entries (ticket 04), and per-tab Annotations (ADR-0008) — all
// sibling content kinds, see ADR-0002 —
// live entirely behind this one small interface now: while >=1 participant
// is connected content stays in RAM only; the moment the last one
// disconnects, a grace timer (ROOM_STATE_GRACE_MS, default 10s — see
// room-state-store.js's getRoomStateGraceMs) decides whether to flush it to
// the `room_content` table (extended in db.js) and evict it, or — on a
// reconnect — keep running hot exactly as before. No handler below reaches
// into a raw Map or DB row for this content directly. See
// room-state-store.js for the full contract.
//
// Exported (read-only in practice — every write goes through a WS message
// handler below) so the Usage Dashboard (usage-dashboard.js) can read a
// live room's tab/Transcript/research-entry counts the same way a
// reconnecting participant would, without waiting for the grace-period
// flush to `room_content`.
export const roomStateStore = createRoomStateStore({
  durable: {
    save: (slug, content) => saveRoomContent(slug, content),
    load: (slug) => loadRoomContent(slug)
  },
  graceMs: getRoomStateGraceMs()
})

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg))
}

function roomRecording(slug) {
  if (!recordingSessions.has(slug)) recordingSessions.set(slug, createRoomRecordingState({
    publish: message => broadcast(slug, message),
    reply: (clientId, message) => {
      const peer = rooms.get(slug)?.get(clientId)
      if (peer) send(peer.ws, message)
    }
  }))
  return recordingSessions.get(slug)
}

function sendPresence(slug) {
  const room = rooms.get(slug)
  if (!room) return
  const recording = roomRecording(slug).presence(Array.from(room.values()))
  const peers = Array.from(room.values()).map((p) => ({
    clientId: p.clientId,
    name: p.name,
    recording: p.recording,
    recordingStartedAt: p.recording ? p.recordingStartedAt || null : null,
    role: p.role || 'guest',
    isHost: (p.role || 'guest') === 'host',
    // Separate from `recording` on purpose — local recording and the
    // server-copy upload are different guarantees and must never be
    // merged into one status (see ticket 06).
    serverCopyState: p.serverCopyState || 'unavailable',
    serverCopyPercent: p.serverCopyPercent || 0,
    serverCopyTakeId: p.serverCopyTakeId || null,
    micLabel: p.micLabel || '',
    checking: !!p.checking
  }))
  const msg = { type: 'presence', peers }
  const check = roomRecording(slug).check
  if (check) { msg.check = check; msg.checkTurn = check.turn }
  for (const peer of room.values()) send(peer.ws, msg)
  if (recording) broadcast(slug, recording)
}

function parseCookies(header = '') {
  const out = new Map()
  for (const part of String(header).split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const idx = trimmed.indexOf('=')
    if (idx === -1) continue
    const key = trimmed.slice(0, idx)
    const raw = trimmed.slice(idx + 1)
    try {
      out.set(key, decodeURIComponent(raw))
    } catch {
      out.set(key, raw)
    }
  }
  return out
}

function recomputeRoles(room) {
  const peers = Array.from(room.values())
  const claimed = peers
    .filter((p) => p.claimedHost)
    .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0))
  const hostClientId = claimed[0]?.clientId || null
  for (const p of peers) {
    p.role = hostClientId && p.clientId === hostClientId ? 'host' : 'guest'
  }
}

function broadcast(slug, msg, excludeClientId = null) {
  const room = rooms.get(slug)
  if (!room) return
  for (const peer of room.values()) {
    if (peer.clientId !== excludeClientId) send(peer.ws, msg)
  }
}

// The Research Assistant's failure codes, as something a participant can
// actually read. A Card or research entry that failed must always show why,
// never sit pending forever. Shared by every server-owned lookup below.
const CUSTOM_PROMPT_ASK_ERRORS = {
  NOT_CONFIGURED: 'The Research Assistant is not configured for this room.',
  TIMEOUT: 'The Research Assistant took too long to respond. Try again.',
  UPSTREAM_ERROR: 'The Research Assistant could not be reached. Try again.',
  EMPTY_ANSWER: 'The Research Assistant had no answer for that. Try rephrasing.',
  INVALID_REQUEST: 'That prompt could not be run.'
}

const CUSTOM_PROMPT_ASK_GENERIC_ERROR = 'Something went wrong running that prompt.'

// Test seam for the one outbound call this module makes. askResearchAssistant
// already takes an injected `fetchImpl` (that is how research-assistant.js's
// own tests avoid ever reaching OpenRouter); a WS handler has no request
// context to thread one through, so it is injected here instead. null means
// "use the runtime's own fetch", which is what production always does.
// Same `_`-prefixed, tests-only shape as _resetRooms below.
let researchFetchImpl = null

/** Tests only: route the Research Assistant's provider call at a fake, so no
 *  test can spend a real Research Assistant call. Pass null to restore. */
export function _setResearchFetchForTests(fetchImpl) {
  researchFetchImpl = fetchImpl || null
}

/**
 * Runs one Custom Prompt for a pending Card Annotation and broadcasts the
 * outcome. Fire-and-forget from the message handler: the socket must not
 * block for the length of an LLM call, and the pending Annotation is
 * already broadcast state by the time this starts, so every peer can see
 * the lookup is happening.
 *
 * This deliberately reuses askResearchAssistant, the single server-side
 * entry point to the model. What differs here is how the request is built: one named
 * Custom Prompt plus a resolved `{selection}`, instead of the one global
 * prompt plus the whole active tab.
 */
async function runAnnotationAsk(slug, { annotationId, template, selection, currentTab, transcript, videoTitle, participantContext, outputFormat }) {
  const finish = (result, extra = null) => {
    if (!result.ok) return
    const msg = extra
      ? { type: 'annotation_error', tabId: result.tabId, id: result.entry.id, message: extra, entry: result.entry }
      : { type: 'annotation_entry', tabId: result.tabId, entry: result.entry }
    broadcast(slug, msg)
  }

  try {
    const request = buildCustomPromptRequest({ template, selection, currentTab, transcript, videoTitle, outputFormat })
    if (!request) {
      finish(roomStateStore.errorAnnotation(slug, annotationId, { message: 'That prompt is no longer configured.' }),
        'That prompt is no longer configured.')
      return
    }
    // A trigger-time participant addendum, kept separate from the saved
    // template so its braces are literal rather than Placeholder syntax.
    request.participantContext = participantContext
    const { answer, citations, blocks } = await askResearchAssistant(request, {
      roomSlug: slug,
      // undefined lets askResearchAssistant fall back to the runtime's fetch.
      fetchImpl: researchFetchImpl ?? undefined
    })
    // askResearchAssistant hands back a serialized research card; a Card
    // Annotation's body is the takeaway itself, so the panel renders one
    // the same way it renders a Comment. For a 'blocks'-format Custom
    // Prompt, `mainTakeaway` is already the flattened-text fallback (see
    // research-assistant.js) — `blocks` alongside it is the structured
    // shape ticket 03's renderer will prefer once it exists; until then the
    // panel's existing text rendering is exactly this fallback.
    const text = parseResearchCard(answer)?.mainTakeaway ?? ''
    const resolved = roomStateStore.resolveAnnotation(slug, annotationId, { text, citations, blocks })
    if (resolved.ok) {
      finish(resolved)
      return
    }
    // An empty takeaway is a failed lookup, not a blank Card: resolving to
    // nothing would leave a row that says nothing and explains nothing.
    const message = CUSTOM_PROMPT_ASK_ERRORS.EMPTY_ANSWER
    finish(roomStateStore.errorAnnotation(slug, annotationId, { message }), message)
  } catch (e) {
    const message = CUSTOM_PROMPT_ASK_ERRORS[e?.code] || CUSTOM_PROMPT_ASK_GENERIC_ERROR
    finish(roomStateStore.errorAnnotation(slug, annotationId, { message }), message)
  }
}

/**
 * Runs one Custom Prompt for a pending, panel-triggered research entry, and
 * broadcasts the outcome — the panel-button mirror of runAnnotationAsk
 * above. A Custom Prompt whose template does not reference `{selection}`
 * (see db.js's listCustomPromptSummaries / research/placeholders.js's
 * promptReferencesSelection) has no highlight to anchor to, so it is never
 * an Annotation — it lands in the per-tab research entries list instead,
 * the same "no anchor, just a lookup filed under a tab" shape a typed Ask
 * already uses (see research_ask below). Fire-and-forget for the same
 * reason runAnnotationAsk is: the socket must not block for the length of
 * an LLM call, and the pending entry is already broadcast state by the time
 * this starts.
 */
async function runResearchEntryAsk(slug, { entryId, kind, template, currentTab, transcript, videoTitle, outputFormat }) {
  const finish = (result) => {
    if (!result.ok) return
    broadcast(slug, { type: 'research_entry', tabId: result.tabId, entry: result.entry })
  }

  try {
    const request = kind === 'ask'
      ? buildAskRequest({ question: template, currentTab, transcript, videoTitle })
      : buildCustomPromptRequest({ template, currentTab, transcript, videoTitle, outputFormat })
    if (!request) {
      finish(roomStateStore.errorResearchEntry(slug, entryId, { message: 'That prompt is no longer configured.' }))
      return
    }
    const { answer, citations, blocks } = await askResearchAssistant(request, {
      roomSlug: slug,
      fetchImpl: researchFetchImpl ?? undefined
    })
    // Same "an empty takeaway is a failed lookup" rule runAnnotationAsk
    // applies to a Card — resolveResearchEntry itself does not refuse an
    // empty answer, so this runner must catch it here instead.
    const text = parseResearchCard(answer)?.mainTakeaway ?? ''
    if (!text) {
      finish(roomStateStore.errorResearchEntry(slug, entryId, { message: CUSTOM_PROMPT_ASK_ERRORS.EMPTY_ANSWER }))
      return
    }
    // For a 'blocks'-format Custom Prompt, `answer` is already the
    // flattened-text fallback (see research-assistant.js) — `blocks`
    // alongside it is the structured shape the panel's renderer prefers
    // once present (structured-research-output ticket 03). Same
    // "pass the parsed result straight through, storage re-sanitizes it"
    // shape runAnnotationAsk already uses above.
    finish(roomStateStore.resolveResearchEntry(slug, entryId, { answer, citations, blocks }))
  } catch (e) {
    const message = CUSTOM_PROMPT_ASK_ERRORS[e?.code] || CUSTOM_PROMPT_ASK_GENERIC_ERROR
    finish(roomStateStore.errorResearchEntry(slug, entryId, { message }))
  }
}

function anyoneTalking(slug) {
  const room = rooms.get(slug)
  if (!room) return false
  for (const peer of room.values()) {
    if (peer.talking) return true
  }
  return false
}

function sendDuck(slug) {
  const room = rooms.get(slug)
  if (!room) return
  const msg = { type: 'yt_duck', talking: anyoneTalking(slug) }
  for (const peer of room.values()) send(peer.ws, msg)
}

function anyoneTranscribing(slug) {
  const room = rooms.get(slug)
  if (!room) return false
  for (const peer of room.values()) {
    if (peer.transcribing) return true
  }
  return false
}

function sendTranscriptActivity(slug) {
  const room = rooms.get(slug)
  if (!room) return
  const msg = { type: 'transcript_activity', active: anyoneTranscribing(slug) }
  for (const peer of room.values()) send(peer.ws, msg)
}

// ── Tabs ─────────────────────────────────────────────────────────────────

function tabsSnapshot(content) {
  return content.tabs.list.map((tab) => ({ id: tab.id, title: tab.title }))
}

function sendTabsState(slug) {
  const room = rooms.get(slug)
  if (!room) return
  const content = roomStateStore.getRoom(slug)
  const msg = { type: 'tabs_state', tabs: tabsSnapshot(content), activeTabId: content.tabs.activeTabId }
  for (const peer of room.values()) send(peer.ws, msg)
}

/** Replays a room's full tab state (structure + per-tab video/text) to one late joiner. */
function replayTabsTo(ws, content) {
  send(ws, { type: 'tabs_state', tabs: tabsSnapshot(content), activeTabId: content.tabs.activeTabId })
  for (const tab of content.tabs.list) {
    if (tab.video) {
      send(ws, { type: 'tab_video', tabId: tab.id, ...tab.video, triggerAtMs: Date.now() + TAB_VIDEO_LEAD_MS })
    }
    if (tab.text) {
      send(ws, { type: 'tab_text', tabId: tab.id, text: tab.text })
    }
  }
  replayTranscriptTo(ws, content)
  replayResearchTo(ws, content)
  replayAnnotationsTo(ws, content)
}

// ── Transcript (append-only — see ADR-0002 and ticket 01) ─────────────────

/** Replays a room's full transcript-so-far, in order, to one late joiner/resyncer. */
function replayTranscriptTo(ws, content) {
  send(ws, { type: 'transcript_state', lines: content.transcript.lines })
}

// ── Research Assistant entries (per-tab, shared — see ADR-0002 and
//    ticket 04) ─────────────────────────────────────────────────────────

/** Replays every tab's accumulated research history, in order, to one late
 *  joiner/resyncer — one message per tab that actually has entries (mirrors
 *  tab_video/tab_text's own "only send what's there" per-tab replay). */
function replayResearchTo(ws, content) {
  for (const tabId of Object.keys(content.research)) {
    const entries = content.research[tabId]
    if (entries.length) send(ws, { type: 'research_state', tabId, entries })
  }
}

// ── Annotations (per-tab, shared — see ADR-0008 and ticket 03) ───────────

/** Replays every tab's Annotations, in creation order, to one late
 *  joiner/resyncer — one message per tab that has any, exactly as
 *  replayResearchTo does. This is what makes "rejoining a room shows the
 *  Annotations that were already there" true without any client-side
 *  persistence. */
function replayAnnotationsTo(ws, content) {
  for (const tabId of Object.keys(content.annotations)) {
    const entries = content.annotations[tabId]
    if (entries.length) send(ws, { type: 'annotation_state', tabId, entries })
  }
}

/** For tests only — wipes all rooms so each test starts clean */
export function _resetRooms() {
  rooms.clear()
  recordingSessions.clear()
  for (const timer of recordingSessionEvictions.values()) clearTimeout(timer)
  recordingSessionEvictions.clear()
  roomStateStore._resetForTests()
}

export function getPeerRole(slug, clientId) {
  const room = rooms.get(slug)
  if (!room || !clientId) return null
  const peers = Array.from(room.values())
  const idx = peers.findIndex((peer) => peer.clientId === clientId)
  if (idx === -1) return null
  return idx === 0 ? 'host' : 'guest'
}

export function setupWss(wss) {
  wss.on('connection', (ws, req) => {
    const url  = new URL(req.url, 'http://localhost')
    const slug = url.searchParams.get('slug')

    if (!slug) {
      send(ws, { type: 'error', message: 'No slug provided' })
      ws.close()
      return
    }

    const roomRow = getRoomBySlug(slug)
    if (!roomRow) {
      send(ws, { type: 'error', message: 'Room not found' })
      ws.close(4004, 'Room not found')
      return
    }

    const cookies = parseCookies(req.headers.cookie || '')

    // Same room-password session cookie every HTTP route under /rec/[slug]
    // already requires (see +page.server.js's isAuthenticatedForRoom and
    // server-copy-session.js's authorizeServerCopyRequest) — the WS
    // connection is just another way into the same room, so it must pass
    // the same gate. Without this, a connection could join a room's live
    // Transcript/Notes/Annotations, occupy one of the room's 2 peer slots,
    // and (if the room allows it) spend a Research Assistant call, having
    // never entered the room password at all.
    const sessionToken = cookies.get(`pr_auth_${slug}`)
    if (!verifySessionToken(sessionToken, slug, roomRow.password_hash, process.env.SECRET)) {
      send(ws, { type: 'error', message: 'Not authorized for this room' })
      ws.close(4401, 'Unauthorized')
      return
    }

    const connectionHostClaim = getHostClaim(slug, cookies, roomRow, process.env.SECRET)

    // Time lock is knowable before the join message names a clientId.
    // Inactivity lock is checked on `join` below. A valid session cookie
    // is not a way around either; the host claim is.
    if (!guestJoinDecision(roomRow, { isHost: connectionHostClaim }).allowed) {
      send(ws, { type: 'error', message: 'This room is locked for guests' })
      ws.close(4403, 'Room locked')
      return
    }

    if (!rooms.has(slug)) rooms.set(slug, new Map())
    const room = rooms.get(slug)

    // Placeholder peer — clientId set when 'join' arrives
    let clientId = null
    const peer = {
      ws,
      clientId: null,
      name: 'Guest',
      recording: false,
      recordingStartedAt: null,
      slug,
      role: 'guest',
      claimedHost: connectionHostClaim,
      // Guest Research Access (see CONTEXT.md) — fixed for the life of the
      // room, read once here off `roomRow` rather than re-checked per
      // message; see research_ask/research_remove below.
      guestAiAllowed: !!roomRow.guest_ai_allowed,
      joinedAt: Date.now(),
      talking: false,
      serverCopyState: 'unavailable',
      serverCopyPercent: 0,
      serverCopyTakeId: null,
      micLabel: '',
      checking: false
    }

    ws.on('message', (raw) => {
      let msg
      try { msg = JSON.parse(raw) } catch { return }

      if (msg.type === 'join') {
        const firstJoin    = !clientId
        const incomingId   = String(msg.clientId || '').slice(0, 64) || null
        const incomingName = String(msg.name || 'Guest').slice(0, 50).trim() || 'Guest'

        if (!clientId && incomingId) {
          // Inactivity lock is per clientId and only knowable once `join`
          // names it. Refuse before this socket is added to the room map.
          // A host claim is allowed and does not record guest access.
          if (!connectionHostClaim) {
            const decision = guestJoinDecision(roomRow, { isHost: false, clientId: incomingId })
            if (!decision.allowed) {
              send(ws, { type: 'error', message: 'This room is locked for guests' })
              ws.close(4403, 'Room locked')
              return
            }
          }

          // First join — register this peer

          // Evict stale connection with same clientId (HMR reconnect)
          if (room.has(incomingId)) {
            const stale = room.get(incomingId)
            stale.ws.close(1000, 'Replaced by new connection')
            room.delete(incomingId)
          }

          // Cap at MAX_PEERS
          if (room.size >= MAX_PEERS) {
            send(ws, { type: 'rejected', message: 'Room is full (max 2 people).' })
            ws.close(4003, 'Room full')
            return
          }

          clientId      = incomingId
          peer.clientId = clientId
          peer.name     = incomingName
          peer.joinedAt = Date.now()
          room.set(clientId, peer)
          clearTimeout(recordingSessionEvictions.get(slug))
          recordingSessionEvictions.delete(slug)
        } else if (clientId) {
          // Subsequent join = name update
          peer.name = incomingName
        }

        recomputeRoles(room)
        sendPresence(slug)

        if (firstJoin && clientId) {
          if (!connectionHostClaim) noteAdmittedGuest(slug, clientId)
          replayTabsTo(ws, roomStateStore.onParticipantJoined(slug))
          send(ws, { type: 'yt_duck', talking: anyoneTalking(slug) })
          send(ws, { type: 'transcript_activity', active: anyoneTranscribing(slug) })
          // Exclusive to this connection — never broadcast (see the
          // 'server_copy_token' protocol doc above and ticket 11). This is
          // the one channel that can prove "this connection owns
          // clientId," since clientId is otherwise just broadcast
          // presence data.
          send(ws, { type: 'server_copy_token', clientId, token: makeServerCopyToken(slug, clientId, process.env.SECRET) })
        }
      }

      if (msg.type === 'tabs_sync' && clientId) {
        replayTabsTo(ws, roomStateStore.getRoom(slug))
      }

      if (msg.type === 'ping') {
        send(ws, { type: 'pong', seq: msg.seq, clientSentAt: msg.sentAt, serverReceivedAt: Date.now() })
      }

      if ((msg.type === 'clap' || msg.type === TAKE_MARKER_TYPE) && clientId) {
        if (msg.type === TAKE_MARKER_TYPE && !roomRecording(slug).controls(clientId)) return
        if (msg.type === TAKE_MARKER_TYPE && msg.sessionId) {
          const check = roomRecording(slug).check
          if (!check || msg.sessionId !== check.sessionId || msg.roundId !== check.roundId
            || (msg.edge !== TAKE_MARKER_EDGE_END && check.turn !== 'passed')) return
        }
        // Broadcast a shared future trigger time to reduce per-client WS jitter.
        const isTail = msg.type === TAKE_MARKER_TYPE && msg.edge === TAKE_MARKER_EDGE_END
        const leadMs = isTail
          ? TAKE_MARKER_TAIL_LEAD_MS
          : msg.type === TAKE_MARKER_TYPE ? TAKE_MARKER_LEAD_MS : CLAP_LEAD_MS
        const event = {
          type: msg.type,
          ...(msg.sessionId ? { sessionId: msg.sessionId, roundId: msg.roundId } : {}),
          timestamp: new Date().toISOString(),
          triggerAtMs: Date.now() + leadMs,
          from: peer.name
        }
        if (isTail) event.edge = TAKE_MARKER_EDGE_END
        for (const p of room.values()) send(p.ws, event)
      }

      if (clientId && [RECORDING_SESSION_TYPE, RECORDING_SESSION_REQUEST_TYPE, RECORDING_SESSION_SYNC_TYPE].includes(msg.type)) {
        // A replaced socket must not author room state after reconnect.
        if (room.get(clientId)?.ws !== ws) return
        roomRecording(slug).receive(clientId, msg)
      }

      if (msg.type === 'recording_state' && clientId) {
        peer.recording = msg.state === 'recording'
        if (peer.recording) {
          const startedAt = Number(msg.startedAt)
          peer.recordingStartedAt = Number.isFinite(startedAt) && startedAt > 0
            ? startedAt
            : null
        } else {
          peer.recordingStartedAt = null
        }
        recomputeRoles(room)
        sendPresence(slug)
        broadcast(slug, { type: 'recording_state', name: peer.name, state: msg.state }, clientId)
      }

      if (msg.type === 'server_copy_progress' && clientId) {
        // Trust only a known state enum and an in-range integer percent —
        // this is client-reported, so don't let a bad/hostile value show
        // as if it were a real upload status to the other peer.
        if (!SERVER_COPY_STATES.has(msg.state)) return
        const percent = Number(msg.percent)
        peer.serverCopyState = msg.state
        peer.serverCopyPercent = Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : 0
        if (Object.hasOwn(msg, 'takeId')) {
          const takeId = String(msg.takeId || '').slice(0, 64)
          peer.serverCopyTakeId = takeId || null
        }
        sendPresence(slug)
      }

      if (msg.type === 'mic_info' && clientId) {
        peer.micLabel = String(msg.label || '').slice(0, 80)
        sendPresence(slug)
      }

      if (msg.type === 'recording_check' && clientId) {
        if (room.get(clientId)?.ws !== ws) return
        const current = roomRecording(slug).check
        if (msg.sessionId && (!current || msg.sessionId !== current.sessionId || msg.roundId !== current.roundId || msg.revision !== current.revision)) return
        peer.checking = !!msg.open
        if (msg.sessionId) roomRecording(slug).receive(clientId, msg)
        sendPresence(slug)
      }

      if (clientId && (msg.type === 'recording_check_clear' || msg.type === 'recording_check_feedback')) {
        const check = roomRecording(slug).check
        if (room.get(clientId)?.ws !== ws || !check || msg.sessionId !== check.sessionId || msg.roundId !== check.roundId) return
        const identity = { sessionId: check.sessionId, roundId: check.roundId, clientId }
        if (msg.type === 'recording_check_clear') {
          broadcast(slug, { type: msg.type, ...identity }, clientId)
        } else if (peer.role === 'host' && check.turn === 'guest' && ['approved', 'retry'].includes(msg.decision)) {
          const guest = room.get(msg.target)
          if (guest?.role !== 'guest' || !guest.checking) return
          send(guest.ws, { type: msg.type, ...identity, attemptId: msg.attemptId,
            clipId: msg.clipId, decision: msg.decision })
        }
        return
      }

      if (msg.type === 'recording_check_preview' && clientId) {
        if (room.get(clientId)?.ws !== ws) return
        const sampleRate = Number(msg.sampleRate)
        if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 96000) return
        const pcm = decodeInt16PcmBase64(msg.pcm)
        if (!pcm) return
        const check = roomRecording(slug).check
        if (msg.sessionId && (!check || msg.sessionId !== check.sessionId || msg.roundId !== check.roundId)) return
        broadcast(slug, {
          ...(msg.sessionId ? { sessionId: msg.sessionId, roundId: msg.roundId, attemptId: msg.attemptId } : {}),
          type: 'recording_check_preview',
          clipId: String(msg.clipId || '').slice(0, 64),
          locked: msg.locked === true,
          requested: msg.requested === true,
          micLabel: String(msg.micLabel || '').slice(0, 80),
          clientId,
          sampleRate,
          pcm: msg.pcm
        }, clientId)
      }

      if (msg.type === 'yt_duck' && clientId) {
        peer.talking = !!msg.talking
        sendDuck(slug)
      }

      if (msg.type === 'transcript_activity' && clientId) {
        peer.transcribing = !!msg.active
        sendTranscriptActivity(slug)
      }

      if (msg.type === 'tab_create' && clientId) {
        const result = roomStateStore.createTab(slug, { tabId: msg.tabId, title: msg.title })
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }
        sendTabsState(slug)
      }

      if (msg.type === 'tab_switch' && clientId) {
        const result = roomStateStore.switchTab(slug, String(msg.tabId || ''))
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }
        sendTabsState(slug)
      }

      if (msg.type === 'tab_close' && clientId) {
        const result = roomStateStore.closeTab(slug, String(msg.tabId || ''))
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }
        sendTabsState(slug)
      }

      if (msg.type === 'tab_video' && clientId) {
        const tabId = String(msg.tabId || '')
        const tab = roomStateStore.getRoom(slug).tabs.list.find((t) => t.id === tabId)
        if (!tab) {
          send(ws, { type: 'error', message: 'Unknown tab' })
          return
        }

        const videoId = String(msg.videoId || '')
        const action = msg.action === 'load' || msg.action === 'clear' || msg.action === 'control'
          ? msg.action
          : (videoId === '' ? 'clear' : 'load')

        if (videoId !== '' && !YT_VIDEO_ID.test(videoId)) {
          send(ws, { type: 'error', message: 'Invalid YouTube video id' })
          return
        }

        if (action === 'control' && videoId !== (tab.video?.videoId || '')) {
          // A control message must target the video already loaded in this tab —
          // it can never be used to smuggle in a load/clear.
          return
        }

        if (videoId === '') {
          roomStateStore.setTabVideo(slug, tabId, null)
          for (const p of room.values()) {
            send(p.ws, { type: 'tab_video', tabId, videoId: '', playing: false, positionSec: 0, positionAtMs: 0, triggerAtMs: 0 })
          }
          return
        }

        const positionSec = Number(msg.positionSec)
        const applyAtMs = Date.now() + TAB_VIDEO_LEAD_MS
        const video = {
          videoId,
          playing: !!msg.playing,
          positionSec: Number.isFinite(positionSec) && positionSec > 0 ? positionSec : 0,
          positionAtMs: applyAtMs
        }
        roomStateStore.setTabVideo(slug, tabId, video)
        for (const p of room.values()) {
          send(p.ws, { type: 'tab_video', tabId, ...video, triggerAtMs: applyAtMs })
        }
      }

      if (msg.type === 'transcript_line' && clientId) {
        const result = roomStateStore.appendTranscriptLine(slug, { speaker: msg.speaker, text: msg.text })
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }
        // Broadcast to every peer, including the sender — unlike tab_text
        // there is no local optimistic echo to protect (the Transcript is
        // read-only in the UI), and the server is the single source of
        // ordering truth for two near-simultaneous lines from different
        // speakers (see ADR-0002).
        for (const p of room.values()) {
          send(p.ws, { type: 'transcript_line', ...result.line })
        }
      }

      if (msg.type === 'research_ask' && clientId) {
        // Host-only by default — a guest can view the panel but not create
        // an entry (see ResearchPanel.svelte, which hides the ask form from
        // a non-host the same way). Same gate as every other Research
        // Assistant action (annotation_ask included) — see Guest Research
        // Access in CONTEXT.md — cached on the peer at connect (see
        // `guestAiAllowed` above), not re-read per message.
        if (peer.role !== 'host' && !peer.guestAiAllowed) {
          send(ws, { type: 'error', message: 'Only the host can ask the Research Assistant.' })
          return
        }
        // Filed under the room's CURRENT active tab — server-determined,
        // never trusting a client-supplied tabId — so "creating an entry
        // while Tab A is active only ever appears under Tab A" holds even
        // if a hostile/buggy client tried to name a different tab.
        const activeTabId = roomStateStore.getRoom(slug).tabs.activeTabId
        const result = roomStateStore.addResearchEntry(slug, activeTabId, {
          id: msg.entryId,
          question: msg.question
        })
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }
        for (const p of room.values()) {
          send(p.ws, { type: 'research_entry', tabId: result.tabId, entry: result.entry })
        }
        void runResearchEntryAsk(slug, {
          entryId: result.entry.id,
          kind: 'ask',
          template: result.entry.question,
          currentTab: msg.currentTab,
          transcript: msg.transcript,
          videoTitle: msg.videoTitle
        })
      }

      if (msg.type === 'research_prompt_ask' && clientId) {
        // Same Guest Research Access gate as annotation_ask/research_ask — a
        // Custom Prompt spends a Research Assistant call on the room's
        // behalf whether it needs a highlight or not.
        if (peer.role !== 'host' && !peer.guestAiAllowed) {
          send(ws, { type: 'error', message: 'Only the host can run a prompt in this room.' })
          return
        }

        // Resolved server-side from the id, exactly like annotation_ask —
        // the prompt's template text is never on the wire and never in a
        // participant's browser.
        const customPrompt = getCustomPrompt(msg.customPromptId)
        if (!customPrompt) {
          send(ws, { type: 'error', message: 'Unknown prompt.' })
          return
        }

        // Filed under the room's CURRENT active tab — server-determined,
        // exactly like research_ask, never trusting a client-supplied tabId.
        // There is no highlight to anchor this to (that's the whole point
        // of a panel button existing), so "which tab" falls back to the
        // same rule a typed Ask already uses.
        const activeTabId = roomStateStore.getRoom(slug).tabs.activeTabId
        const result = roomStateStore.addResearchEntry(slug, activeTabId, {
          id: msg.entryId,
          // No typed question exists for a panel-triggered prompt — its
          // title stands in for one, the same way a Card's author is the
          // prompt's title rather than the highlighter's name.
          question: customPrompt.title
        })
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }
        for (const p of room.values()) {
          send(p.ws, { type: 'research_entry', tabId: result.tabId, entry: result.entry })
        }

        void runResearchEntryAsk(slug, {
          entryId: result.entry.id,
          kind: 'custom',
          template: customPrompt.prompt,
          currentTab: msg.currentTab,
          transcript: msg.transcript,
          videoTitle: msg.videoTitle,
          outputFormat: customPrompt.outputFormat
        })
      }

      if (msg.type === 'research_remove' && clientId) {
        // Same gate as research_ask above — a guest can view the list but
        // not create or delete an entry unless Guest Research Access is on.
        if (peer.role !== 'host' && !peer.guestAiAllowed) {
          send(ws, { type: 'error', message: 'Only the host can remove a research card.' })
          return
        }
        const result = roomStateStore.removeResearchEntry(slug, msg.entryId)
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }
        for (const p of room.values()) {
          send(p.ws, { type: 'research_removed', tabId: result.tabId, entryId: result.entryId })
        }
      }

      if (msg.type === 'annotation_create' && clientId) {
        // DELIBERATELY NOT gated by Guest Research Access, unlike
        // research_ask/research_remove above. That gate exists to control
        // who can spend a *Research Assistant* call on this room's behalf
        // (see Guest Research Access in CONTEXT.md); a Comment is a plain
        // human note typed by someone already trusted enough to be in the
        // room and to type freely into the shared Notes surface itself. A
        // guest who can rewrite every word of Notes but cannot attach a
        // sentence about it would be an odd, unexplainable rule. Ticket
        // 05's Custom Prompt annotations (kind 'card') DO run through the
        // Research Assistant and WILL be gated by it — the gate belongs on
        // the AI action, not on the Annotation concept, which is why this
        // is an intentional omission and not a missing check.
        const result = roomStateStore.addAnnotation(slug, msg.tabId, {
          id: msg.id,
          kind: msg.kind,
          quote: msg.quote,
          text: msg.text,
          // Server-stamped from the peer's own join name — never msg.author.
          author: peer.name
        })
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }
        for (const p of room.values()) {
          send(p.ws, { type: 'annotation_entry', tabId: result.tabId, entry: result.entry })
        }
      }

      if (msg.type === 'annotation_remove' && clientId) {
        // Deliberately ungated, matching annotation_create: removing shared
        // collaborative state does not spend a Research Assistant call.
        const result = roomStateStore.removeAnnotation(slug, msg.annotationId)
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }
        for (const p of room.values()) {
          send(p.ws, {
            type: 'annotation_removed',
            tabId: result.tabId,
            annotationId: result.annotationId
          })
        }
      }

      if (msg.type === 'annotation_ask' && clientId) {
        // Guest Research Access, the SAME gate research_ask/research_remove
        // use (cached on the peer at connect as `guestAiAllowed`) — not a
        // new rule of its own. A Card spends a Research Assistant call on
        // the room's behalf, which is exactly what that gate controls; the
        // Comment path above stays ungated because a typed note doesn't.
        if (peer.role !== 'host' && !peer.guestAiAllowed) {
          send(ws, { type: 'error', message: 'Only the host can run a prompt in this room.' })
          return
        }

        // Resolved server-side from the id: the prompt's template text is
        // never on the wire and never in a participant's browser.
        const customPrompt = getCustomPrompt(msg.customPromptId)
        if (!customPrompt) {
          send(ws, { type: 'error', message: 'Unknown prompt.' })
          return
        }

        const result = roomStateStore.addAnnotation(slug, msg.tabId, {
          id: msg.id,
          kind: 'card',
          quote: msg.quote,
          // A Card is authored by the prompt that produced it, not by the
          // person who highlighted the text — that is what makes it visibly
          // AI-authored in the panel alongside a human's Comment.
          author: customPrompt.title,
          customPromptId: customPrompt.id,
          participantContext: msg.participantContext
        })
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }

        // Pending state is broadcast before the lookup starts, so nobody is
        // left wondering whether their click did anything.
        for (const p of room.values()) {
          send(p.ws, { type: 'annotation_entry', tabId: result.tabId, entry: result.entry })
        }

        // A replayed ask (annotation-outbox.js re-sending through a
        // reconnect) is answered with the stored Annotation and must not
        // spend a second lookup — which is the whole reason addAnnotation
        // reports `duplicate`.
        if (result.duplicate) return

        void runAnnotationAsk(slug, {
          annotationId: result.entry.id,
          template: customPrompt.prompt,
          // `{selection}` is the frozen quote the server just stored, never
          // the raw wire value — so what the prompt sees and what the
          // Annotation shows can never disagree.
          selection: result.entry.quote,
          currentTab: msg.currentTab,
          transcript: msg.transcript,
          videoTitle: msg.videoTitle,
          participantContext: result.entry.participantContext,
          // Which reply shape this Custom Prompt asks for (structured-
          // research-output ticket 02) — resolved server-side from the
          // stored prompt, same as the template text itself; never
          // something a participant's message could override.
          outputFormat: customPrompt.outputFormat
        })
      }

      if (msg.type === 'tab_text' && clientId) {
        const tabId = String(msg.tabId || '')
        const result = roomStateStore.setTabText(slug, tabId, msg.text ?? '')
        if (!result.ok) {
          send(ws, { type: 'error', message: result.error })
          return
        }
        const tab = result.room.tabs.list.find((t) => t.id === tabId)
        broadcast(slug, { type: 'tab_text', tabId: tab.id, text: tab.text }, clientId)
      }
    })

    function leave() {
      if (!clientId || room.get(clientId)?.ws !== ws) return
      room.delete(clientId)
      if (room.size === 0) {
        rooms.delete(slug)
        const timer = setTimeout(() => {
          recordingSessions.delete(slug)
          recordingSessionEvictions.delete(slug)
        }, RECORDING_RECONNECT_GRACE_MS)
        timer.unref?.()
        recordingSessionEvictions.set(slug, timer)
        roomStateStore.onParticipantLeft(slug)
      } else {
        recomputeRoles(room)
        sendPresence(slug)
        sendDuck(slug)
        sendTranscriptActivity(slug)
      }
    }
    ws.on('close', leave)
    ws.on('error', leave)

  })
}
