import { expect } from '@playwright/test'

export const E2E_DB_PATH = process.env.E2E_DB_PATH
export const E2E_SERVER_COPY_DIR = process.env.E2E_SERVER_COPY_DIR

/**
 * Keep a handle on live WebSockets so a test can close the room socket
 * without waiting for the Vite proxy to idle-timeout it.
 */
export async function trackLiveSockets(page) {
  await page.addInitScript(() => {
    const NativeWS = window.WebSocket
    window.WebSocket = class extends NativeWS {
      constructor(...args) {
        super(...args)
        // Only track the app's own room socket (/ws?slug=...) — the page
        // also has Vite's dev-server HMR socket running over WebSocket.
        // Tracking that too meant closeLiveSockets() was closing Vite's
        // connection as a side effect ("server connection lost, polling
        // for restart"), which has nothing to do with what this is for.
        const url = String(args[0] ?? '')
        if (!url.includes('/ws?slug=')) return
        window.__prLiveSockets = window.__prLiveSockets || []
        window.__prLiveSockets.push(this)
        this.addEventListener('close', () => {
          window.__prLiveSockets = (window.__prLiveSockets || []).filter((s) => s !== this)
        })
      }
    }
  })
}

export async function closeLiveSockets(page) {
  await page.evaluate(() => {
    for (const ws of window.__prLiveSockets || []) {
      try { ws.close() } catch {}
    }
  })
}

/**
 * Stub the YouTube IFrame API so Watch Together can load without hitting youtube.com.
 * Must be installed before navigation (page.addInitScript).
 */
export async function stubYouTubeApi(page) {
  await page.addInitScript(() => {
    class FakePlayer {
      constructor(_el, opts) {
        this._opts = opts
        this._videoId = opts?.videoId || ''
        this._time = 0
        this._duration = 120
        this._volume = 100
        this._muted = false
        this._state = 2 // paused
        queueMicrotask(() => opts.events?.onReady?.({ target: this }))
      }
      getVolume() {
        return this._volume
      }
      isMuted() {
        return this._muted
      }
      setVolume(v) {
        this._volume = v
        window.__ytVolume = v
      }
      mute() {
        this._muted = true
      }
      unMute() {
        this._muted = false
      }
      loadVideoById(id, start) {
        this._videoId = id
        // Simulate a real YouTube iframe's buffering lag: getCurrentTime()
        // doesn't actually reach `start` until the seek settles a moment
        // later. Reading it synchronously right after load — which is
        // exactly what a just-joined/just-loaded player's Play button click
        // would do — must NOT be trusted for the shared position (see
        // TabVideoPlayer#togglePlay).
        this._time = 0
        this._state = 1
        window.__ytPosition = this._time
        window.__ytState = 'playing'
        clearTimeout(this._loadCatchupTimer)
        this._loadCatchupTimer = setTimeout(() => {
          this._time = start || 0
          window.__ytPosition = this._time
        }, 2000)
      }
      cueVideoById(id, start) {
        this._videoId = id
        this._time = start || 0
        this._state = 2
        window.__ytPosition = this._time
        window.__ytState = 'paused'
      }
      playVideo() {
        this._state = 1
        window.__ytState = 'playing'
      }
      pauseVideo() {
        this._state = 2
        window.__ytState = 'paused'
      }
      seekTo(t) {
        this._time = t
        window.__ytPosition = this._time
      }
      getCurrentTime() {
        return this._time
      }
      getDuration() {
        return this._duration
      }
      getVideoData() {
        const title = this._videoId ? 'Stub YouTube Title' : ''
        // Specs that bundle {current_tab} wait on this — Play/Pause is
        // visible from shared tab_video *before* onReady reports a title.
        window.__ytTitle = title
        return { video_id: this._videoId, title }
      }
      getPlayerState() {
        return this._state
      }
      destroy() {}
    }

    window.YT = {
      Player: FakePlayer,
      PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 }
    }
  })
}

/**
 * noAutofill keeps inputs readonly until focus. Playwright's fill() checks
 * "editable" *before* focusing, so a plain fill() deadlocks on a still-locked
 * field. Click first (click doesn't need editable), wait until the action has
 * unlocked, then fill. Waiting for editable also means Svelte has hydrated —
 * a fill that landed on SSR HTML would get wiped by bind:value='' and submit
 * as "Episode name is required".
 */
export async function fillField(locator, value) {
  await locator.click()
  await expect(locator).toBeEditable()
  await locator.fill(value)
  await expect(locator).toHaveValue(value)
}

/**
 * Home is behind SITE_PASSWORD when .env has one; Playwright's own webServer
 * blanks that var so the gate is off. Handle both: unlock if the field is there.
 */
export async function unlockIfNeeded(page) {
  const site = page.getByRole('textbox', { name: 'Site Password' })
  const newRoom = page.getByRole('button', { name: 'New room' })
  await expect(site.or(newRoom)).toBeVisible({ timeout: 15_000 })
  if (await site.isVisible()) {
    const pw = process.env.SITE_PASSWORD
    if (!pw) throw new Error('SITE_PASSWORD is not set but the site gate is showing')
    await site.fill(pw)
    await page.getByRole('button', { name: 'Unlock' }).click()
    const blocked = page.getByText(/Too many requests/i)
    await expect(newRoom.or(blocked)).toBeVisible({ timeout: 15_000 })
    if (await blocked.isVisible()) {
      throw new Error(
        'Site unlock hit the rate limiter. Stop `npm run dev` so Playwright can start its own server, or wait a minute and re-run.'
      )
    }
  }
  // The dashboard search needs its input handler before typing or following
  // rows during hydration. It stays disabled until the component mounts.
  await expect(page.getByRole('textbox', { name: 'Search rooms' })).toBeEnabled({ timeout: 15_000 })
}

export async function openCreateRoom(page) {
  const newRoom = page.getByRole('button', { name: 'New room' })
  await expect(newRoom).toBeVisible()
  // First click after a cold home compile can land before the button's
  // on:click is hydrated; retry until the overlay is actually in the DOM.
  await expect(async () => {
    await newRoom.click()
    await expect(page.locator('#room-episode-name')).toBeVisible({ timeout: 500 })
  }).toPass({ timeout: 15_000 })
}

/**
 * Dismisses the post-start "Quick check — is this actually being captured?"
 * modal (RecordingCheckModal.svelte) that pops up the instant Start
 * Recording is clicked. None of the existing recording_status.spec.js
 * tests ever click Stop Recording via the UI button, so none of them had
 * to deal with this — but its dialog sits at z-index 1000 and
 * intercepts pointer events for as long as it's open, so any spec that
 * *does* need to click Stop Recording for real must clear it first.
 *
 * The modal shows the microphone and sentence first. Start mic check, the
 * countdown, Listen back, and Play have to finish before Sounds good
 * enables. A silent clip offers retry instead, so this loops until a
 * non-silent playback settles.
 *
 * On a synced two-peer start the checks are sequenced: the guest overlay
 * is not shown until the host confirms. Call this on the host first.
 */
export async function passRecordingCheck(page) {
  const overlay = page.getByRole('dialog', { name: 'Mic check' })
  await expect(overlay).toBeVisible()
  await expect(page.getByTestId('check-quiet')).toHaveCount(0)
  const sounds = overlay.getByRole('button', { name: 'Sounds good' })
  await expect(async () => {
    const start = overlay.getByRole('button', { name: 'Start mic check' })
    if (await start.isVisible()) await start.click()
    const listen = overlay.getByRole('button', { name: 'Listen back' })
    if (await listen.isVisible()) await listen.click()
    const play = overlay.getByRole('button', { name: 'Play', exact: true })
    if (await play.isVisible()) await play.click()
    const stop = overlay.getByRole('button', { name: 'Stop', exact: true })
    if (await stop.isVisible()) await stop.click()
    const retry = overlay.getByRole('button', { name: 'retry mic check' })
    if (await retry.isVisible() && await retry.isEnabled() && !(await sounds.isEnabled().catch(() => false))) {
      await retry.click()
      throw new Error('clip was not audible')
    }
    await expect(sounds).toBeEnabled({ timeout: 500 })
  }).toPass({ timeout: 30_000 })
  await sounds.click()
  await expect(overlay).toBeHidden()
}

/**
 * A connected host's Stop asks "stop for both?" first, then the file closes
 * on the tail Take Marker about two seconds later — even with no guest in
 * the room. Callers still wait for Start Recording themselves.
 */
export async function stopAsHost(page) {
  await page.getByRole('button', { name: 'Stop Recording' }).click()
  await page.getByRole('button', { name: 'Stop for both' }).click()
}

/**
 * Guest Start while the host is in the room asks the host. Accepting runs
 * the host's synced start (both record).
 */
export async function startViaGuestRequest(host, guest) {
  await guest.getByRole('button', { name: 'Request to start recording' }).click()
  await expect(guest.getByRole('button', { name: 'Waiting for host…' })).toBeDisabled()
  const dialog = host.getByTestId('guest-record-request')
  await expect(dialog).toBeVisible()
  await host.getByRole('button', { name: 'Yes, start' }).click()
  await expect(host.getByRole('button', { name: 'Stop Recording' })).toBeVisible()
  await expect(guest.getByRole('button', { name: 'Request to stop recording' })).toBeVisible()
}

/** Guest asks → host accepts → both Check Turns pass. Ready to record. */
export async function startGuestTakeWithHost(host, guest) {
  await startViaGuestRequest(host, guest)
  await passRecordingCheck(host)
  await passRecordingCheck(guest)
}

/**
 * Guest Stop while the host is present asks the host. If the host is in a
 * synced take, accepting is confirmation and schedules the shared tail.
 */
export async function stopViaGuestRequest(host, guest) {
  await guest.getByRole('button', { name: 'Request to stop recording' }).click()
  await expect(guest.getByRole('button', { name: 'Waiting for host…' })).toBeDisabled()
  const dialog = host.getByTestId('guest-stop-request')
  await expect(dialog).toBeVisible()
  await host.getByRole('button', { name: 'Yes, stop' }).click()
  await expect(host.getByTestId('stop-confirm')).toHaveCount(0)
}

export async function expectCheckQuiet(page, whoseTurn) {
  const copy = whoseTurn === 'guest'
    ? "It's the guest's turn, please stay quiet."
    : "It's the host's turn, please stay quiet."
  await expect(page.getByTestId('check-quiet')).toHaveText(copy)
  await expect(page.getByRole('dialog', { name: 'Mic check' })).toHaveCount(0)
}

export async function createRoom(page, { name, password, hostDisplayName = 'Host', guestAiAllowed = false }) {
  await page.goto('/')
  await unlockIfNeeded(page)
  await openCreateRoom(page)
  await fillField(page.locator('#room-episode-name'), name)
  await fillField(page.locator('#room-episode-code'), password)
  if (guestAiAllowed) {
    await page.getByRole('checkbox', { name: /Let your guest use the Research Assistant/i }).check()
  }
  // Generous timeout: if the form's click lands before use:enhance has
  // hydrated, the browser falls back to a real full-page POST + redirect +
  // GET of /rec/[slug] — on a cold `npm run dev` worker that route's (now
  // much larger, post-tabs-redesign) client bundle can take a while to
  // compile on its first hit, occasionally pushing well past 15s.
  await Promise.all([
    page.waitForURL(/\/rec\//, { timeout: 30_000 }),
    page.getByRole('button', { name: /Create Room/i }).click()
  ])
  // The room's password/auth cookies are set by room creation, but the host
  // still has no display name yet — same "how should we show you" gate a
  // guest hits, just without the password field since they're already authed.
  await fillField(page.getByLabel('Your name'), hostDisplayName)
  await page.getByRole('button', { name: /Continue/i }).click()
  await roomTabsReady(page)
  return page.url()
}

export async function joinAsGuest(page, roomUrl, { name, password, expectLocked = false }) {
  await page.goto(roomUrl)
  // Host cookie from createRoom won't exist in a fresh context — expect password gate.
  await fillField(page.getByLabel('Your name'), name)
  await fillField(page.locator('#room-episode-code'), password)
  await page.getByRole('button', { name: /Join Room/i }).click()
  if (expectLocked) {
    await expect(page).toHaveURL(/\/\?guestlocked=1/)
    return
  }
  await roomTabsReady(page)
}

const SAMPLE_YOUTUBE_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'

export async function loadVideo(page, url = SAMPLE_YOUTUBE_URL) {
  await page.getByPlaceholder('Paste a YouTube link or video id').fill(url)
  await page.getByRole('button', { name: 'Watch' }).click()
  await expect(page.getByRole('button', { name: /Play|Pause/ })).toBeVisible()
}

/**
 * Creates one Custom Prompt through the real, site-password-gated Usage
 * Dashboard UI (ticket 04) — the deployment-wide config every room's
 * highlight popup (selection-annotations.js's customPromptActions) and
 * panel buttons (research-panel.js's panelPromptButtons) read from. There
 * is no per-room scoping to worry about: a prompt created here is visible
 * to every room created afterward, in whichever of those two lists its own
 * template (does it reference `{selection}`?) puts it in — see CONTEXT.md's
 * **Custom Prompt** entry.
 *
 * `outputFormat` is the exact `<select name="custom-prompt-output-format">`
 * value CustomPromptListEditor.svelte defines: `'text'` (Freeform, the
 * unchanged pre-ticket-03 rendering) or `'blocks'` (structured Block
 * output, ticket 03's renderer). Title must stay under
 * CUSTOM_PROMPT_TITLE_MAX_LENGTH (40 chars) — callers should pass a short,
 * unique label (e.g. with a Date.now() suffix) since a Custom Prompt is
 * global, persistent config, not scoped to one test's room.
 *
 * Returns the prompt's title (its only caller-visible handle — ids are
 * server-generated and never surfaced in this form), for locating its
 * button afterward and for passing to deleteCustomPrompt for cleanup.
 */
/**
 * Switches the home page from its Dashboard tab to its Custom Prompts tab
 * (+page.svelte's local `openTab`). Retried the same way openCreateRoom
 * retries "New room" above: the first click after a cold `npm run dev`
 * compile of the home route can land before this button's on:click is
 * hydrated, in which case openTab never flips and the dashboard stays put
 * with no error — so wait for the editor's own heading, not just the click
 * resolving, and click again if it didn't show up yet.
 */
async function openPromptsTab(page) {
  const promptsBtn = page.getByRole('button', { name: 'Prompts', exact: true })
  await expect(promptsBtn).toBeVisible()
  await expect(async () => {
    await promptsBtn.click()
    await expect(page.getByRole('heading', { name: 'Custom Prompts' })).toBeVisible({ timeout: 500 })
  }).toPass({ timeout: 15_000 })
}

export async function createCustomPrompt(page, { title, prompt, outputFormat = 'text' }) {
  await page.goto('/')
  await unlockIfNeeded(page)
  await openPromptsTab(page)
  await page.getByRole('button', { name: 'New Custom Prompt', exact: true }).click()
  await fillField(page.locator('#new-custom-prompt-title'), title)
  await page.locator('#new-custom-prompt-format').selectOption(outputFormat)
  await page.locator('textarea[name="custom-prompt-text"]').fill(prompt)
  await page.getByRole('button', { name: 'Add Custom Prompt', exact: true }).click()
  // Saving redirects to '/' (see +page.server.js's create_custom_prompt
  // action); the new row appearing is the real signal the save landed and
  // customPrompts was refetched, not just that the button was clicked.
  await expect(page.locator('.prompt-row', { hasText: title })).toBeVisible({ timeout: 15_000 })
  return title
}

/**
 * Removes one Custom Prompt created by createCustomPrompt above, through
 * the same real UI. Custom Prompts are global within a run, so cleanup
 * keeps later scenarios independent even with fresh storage per run.
 */
export async function deleteCustomPrompt(page, title) {
  await page.goto('/')
  await unlockIfNeeded(page)
  await openPromptsTab(page)
  const row = page.locator('.prompt-row', { hasText: title })
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(row).toHaveCount(0)
}

/**
 * Intercepts the room's WebSocket to fake an answered outcome for typed
 * Ask or a Custom Prompt. Every Research Assistant action is server-owned.
 *
 * **Why this exists, and why it is NOT the token-spend guard** (read this
 * before changing it): these paths are fully server-resolved (ws-rooms.js's
 * runAnnotationAsk/runResearchEntryAsk) — the real askResearchAssistant()
 * call, fetch and all, happens entirely inside the separate `npm run dev`
 * process Playwright's webServer spawns (concurrently's "vite dev" + "node
 * server-ws-dev.js"). There is no browser-visible HTTP request here for
 * page.route() (or this function) to catch *before* it is attempted. The
 * actual, non-negotiable guard against a real token being spent on these
 * two paths is playwright.config.js's webServer env blanking
 * OPENROUTER_API_KEY: askResearchAssistant() throws NOT_CONFIGURED before
 * any network I/O whenever that key is unset (research-assistant.js), for
 * every request kind, every time.
 *
 * What this function adds on top of that guard: every real server-side
 * step still runs for real (Guest Research Access gating, the pending
 * entry's genuine creation/broadcast) — only the *second* broadcast frame,
 * the one carrying that already-harmlessly-failed NOT_CONFIGURED outcome,
 * is rewritten from 'errored' into a synthetic 'answered' entry carrying
 * the given text/blocks/citations. That is what lets a test assert on
 * real, specific rendered markup for a chosen outcome (plain text, or a
 * given Block array) without the outcome depending on a real model reply —
 * while the fetch that would spend a real token still never happens on
 * either code path, key or no key.
 *
 * `outcomesByTitle`: `{ [customPromptTitle]: { answer, citations, blocks } }`
 * — matched against `entry.question` (a research entry) or `entry.author`
 * (a Card), both of which ws-rooms.js stamps as the triggering Custom
 * Prompt's own title. A frame whose title isn't a key in this map (a typed
 * Ask's research entry, some other prompt) is forwarded unchanged, error
 * and all — so a test that wants to see a real, unmocked failure still can.
 *
 * A small artificial delay precedes only the rewritten frame so
 * the real, genuinely-broadcast pending entry has a moment to be observed
 * before the mocked resolution lands — the NOT_CONFIGURED failure this
 * stands in for would otherwise resolve within the same tick it went
 * pending, too fast for a polling assertion to reliably catch.
 */
export async function mockCustomPromptOutcomes(page, outcomesByTitle, { delayMs = 250 } = {}) {
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer()
    server.onMessage((raw) => {
      const text = typeof raw === 'string' ? raw : String(raw)
      let msg
      try {
        msg = JSON.parse(text)
      } catch {
        ws.send(raw)
        return
      }
      const isResearchEntry = msg.type === 'research_entry'
      if (msg.type === 'research_state') {
        const entries = (msg.entries || []).map((entry) => {
          const outcome = outcomesByTitle[entry.question]
          return outcome && entry.status === 'errored'
            ? { ...entry, status: 'answered', error: null, citations: outcome.citations || [], blocks: outcome.blocks || null, answer: outcome.answer ?? '' }
            : entry
        })
        ws.send(JSON.stringify({ ...msg, entries }))
        return
      }
      // A failed annotation_ask broadcasts 'annotation_error', not
      // 'annotation_entry' (see ws-rooms.js's runAnnotationAsk) — both wire
      // types funnel into the same upsert client-side (annotation-panel.js's
      // applyAnnotationError just calls applyAnnotationEntry), so rewriting
      // the entry payload alone, keeping the original message `type`, is
      // enough; there is no need to also rename the wire type.
      const isAnnotationError = msg.type === 'annotation_error'
      const entry = msg.entry
      const title = isResearchEntry ? entry?.question : isAnnotationError ? entry?.author : null
      const outcome = title != null ? outcomesByTitle[title] : null
      if (!outcome || entry?.status !== 'errored') {
        ws.send(raw)
        return
      }
      const mockedEntry = {
        ...entry,
        status: 'answered',
        error: null,
        citations: outcome.citations || [],
        blocks: outcome.blocks || null,
        ...(isResearchEntry ? { answer: outcome.answer ?? '' } : { text: outcome.answer ?? '' })
      }
      setTimeout(() => ws.send(JSON.stringify({ ...msg, entry: mockedEntry })), delayMs)
    })
  })
}

export async function expandPresenceTable(page) {
  const overlay = page.getByRole('dialog', { name: 'Mic check' })
  if (await overlay.isVisible()) {
    await page.getByRole('button', { name: 'Skip microphone check' }).click()
    await expect(overlay).toBeHidden()
  }
  const fold = page.getByTestId('presence-fold')
  if ((await fold.getAttribute('aria-expanded')) === 'true') return
  await fold.click()
}

export function presenceRow(page, name) {
  return page.locator('[data-testid="presence-row"]', { hasText: name })
}

/**
 * Waits for the room's shared tab state to have arrived over the WS.
 * Generous timeout: on a cold `npm run dev` start, the WS proxy target
 * (server-ws-dev.js) can come up a beat after Vite's HTTP port starts
 * responding (the two are separate processes) — the room's own 3s
 * auto-reconnect needs a couple of cycles to land in that window.
 */
/**
 * After display name, join shows the mic step, then the room. This walks
 * that step when it's present so every spec lands on Start Recording.
 */
export async function completeJoinIfNeeded(page) {
  const micContinue = page.getByRole('button', { name: 'Continue to room' })
  const roomTabs = page.locator('.room-tabs')
  await expect(micContinue.or(roomTabs)).toBeVisible({ timeout: 30_000 })
  // After a refresh the server-rendered mic step can flash before the tab's
  // own "mic confirmed" flag sends it straight back into the room. A click
  // on the server-rendered button before hydration is silently dropped, so
  // keep clicking until the step is actually gone.
  if (await micContinue.isVisible()) {
    await expect(async () => {
      if (await micContinue.isVisible()) await micContinue.click({ timeout: 1_000 }).catch(() => {})
      await expect(micContinue).toBeHidden({ timeout: 1_000 })
    }).toPass({ timeout: 30_000 })
  }
}

/**
 * Every Local Copy take this page's browser context holds in its private
 * storage, across rooms, in take order. Real storage, not a stub: each
 * `browser.newPage()` is its own context, so pages never see each other's.
 */
export async function localCopyFiles(page) {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    let base
    try {
      base = await root.getDirectoryHandle('local-copy')
    } catch {
      return []
    }
    const names = []
    for await (const room of base.values()) {
      if (room.kind !== 'directory') continue
      for await (const file of room.values()) if (file.kind === 'file') names.push(file.name)
    }
    return names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  })
}

/** A real stop asks to save the take; "Later" leaves it listed and gets the room back. */
export async function closeSavePrompt(page) {
  const prompt = page.getByTestId('local-copy-save-prompt')
  await prompt.getByRole('button', { name: 'Later' }).click({ timeout: 20_000 })
  await expect(prompt).toBeHidden()
}

export async function roomTabsReady(page) {
  await completeJoinIfNeeded(page)
  // Wait on RoomTabs' own `data-ws-ready` flag (set the instant the first
  // tab_state WS message is applied) rather than the Notes surface's
  // rendered visibility — it can be attached-but-not-yet-laid-out
  // for a beat after the WS state lands, which made this a flaky race,
  // especially under a cold `npm run dev` worker still compiling the bundle.
  await page.locator('.room-tabs[data-ws-ready="true"]').waitFor({ timeout: 30_000 })
}
