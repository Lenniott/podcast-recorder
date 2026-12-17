import { buildWavBlob } from './audio-utils.js'
import { createRecordingCheck, createCheckTurnSequence } from './recording-check.js'

/** Check policy only. Attempts and marker sample boundaries remain owned by their adapters. */
export function createCheckTurnCoordinator({ getContext, send, rotateAttempt,
  requestTakeStart, resetTakeMarker = () => {}, onPreviewReady = () => {},
  onChange = () => {}, onIssue = () => {} }) {
  const retiredSessions = new Set()
  const check = createRecordingCheck()
  const sequence = createCheckTurnSequence()
  let state = null, latest = null, active = false, disposed = false
  let hidden = false, retaking = false, ownPassed = false, markerRequested = false
  let lastAnnouncedOpen = null
  let confirmedPreview = null
  let review = null
  let previewSequence = 0
  let ignoreThroughOffset = -1
  let capturing = false
  let testVersion = 0
  let attemptId = null, operation = null, generation = 0, view = Object.freeze({})
  const context = () => getContext()
  const isHost = () => context().role === 'host'
  const own = () => active && !retaking && !ownPassed && !sequence.bothTurnsPassed
    && sequence.shouldOpenOwnCheck({ isHost: isHost() })
  const identity = () => ({ sessionId: state?.sessionId, roundId: state?.roundId,
    revision: state?.revision, attemptId })
  function publish() {
    if (disposed) return
    if (context().activeDialog) hidden = true
    const pending = active && !sequence.bothTurnsPassed
    const quiet = pending ? sequence.stayQuietRole({ isHost: isHost() }) : null
    view = Object.freeze({ ...identity(), participantId: context().participantId, role: context().role, turn: active ? sequence.turn : 'idle',
      testVersion, review, sentence: check.sentence, ownCheckVisible: own() && !hidden,
      waiting: !!quiet, retaking, stayQuietRole: quiet,
      presentation: !pending || hidden ? null : retaking ? 'retaking' : own() ? 'own' : 'waiting',
      complete: active && sequence.bothTurnsPassed, pending,
      canShow: pending && hidden, canConfirm: own(), canReject: own() })
    onChange(view)
    if (active && (own() && !hidden) !== lastAnnouncedOpen) announce()
  }
  function announce(action) {
    if (!active || disposed || !state) return
    lastAnnouncedOpen = own() && !hidden
    send({ type: 'recording_check', ...identity(), action, open: own() && !hidden, turn: sequence.turn })
  }
  function snapshot(locked) {
    if (!check.open || context().micReady === false) return null
    const pcm = check.sharePcm()
    if (!pcm.length) return null
    // A silent first click must not freeze the check before speech arrives.
    return { pcm, locked: locked && pcm.some(sample => sample !== 0), micLabel: context().micLabel || '',
      clipId: String(++previewSequence), ...identity() }
  }
  function share() {
    if (active && !disposed && confirmedPreview) onPreviewReady(confirmedPreview)
  }
  function listen() {
    if (!own() || context().micReady === false) return null
    if (!confirmedPreview?.locked) {
      confirmedPreview = snapshot(true)
      share()
    }
    return confirmedPreview
  }
  function resetPreview() {
    confirmedPreview = null
    review = null
    ignoreThroughOffset = -1
    capturing = false
    testVersion++
  }
  function beginCapture(submitted = -1) {
    if (!own() || disposed) return
    confirmedPreview = null
    review = null
    ignoreThroughOffset = submitted
    check.resetBuffer()
    capturing = true
    publish()
  }
  function livePcm() {
    if (!capturing || !check.open || confirmedPreview?.locked) return null
    const pcm = check.sharePcm()
    return pcm.length ? pcm : null
  }
  function retry(submitted = -1) {
    if (!active || disposed) return
    resetPreview()
    ignoreThroughOffset = submitted
    if (own()) check.start()
    send({ type: 'recording_check_clear', ...identity() })
    publish()
  }
  function requestReview() {
    if (!own() || isHost() || !confirmedPreview?.locked || !context().connected) return
    review = 'waiting'
    publish()
    share()
  }
  function refresh() {
    if (own() && !check.open) check.start()
    if (!own() && check.open) check.close()
    publish()
    if (active && sequence.bothTurnsPassed && !markerRequested) {
      markerRequested = true
      if (!state.synced || isHost()) requestTakeStart({ ...identity(), synced: state.synced })
    }
  }
  function apply(next, adoptSession = false) {
    if (!active || disposed || !next) return
    if (state && next.sessionId !== state.sessionId && !adoptSession) return
    if (state && next.sessionId === state.sessionId && (next.roundId < state.roundId
      || (next.roundId === state.roundId && next.revision <= state.revision))) return
    const newRound = !state || next.sessionId !== state.sessionId || next.roundId !== state.roundId
    const wasRetaking = retaking
    const previous = state
    state = { ...next }
    if (newRound) {
      operation?.abort(); operation = null; generation++
      retaking = false; ownPassed = false; markerRequested = false; resetPreview()
      check.close()
      sequence.start({ synced: next.synced })
      if (previous && (previous.sessionId !== next.sessionId || (!previous.synced && next.synced))) resetTakeMarker()
    }
    if (!newRound && previous.synced !== next.synced) sequence.start({ synced: next.synced })
    if (next.synced || next.turn === 'passed') sequence.applyRemote(next.turn)
    if (newRound && previous && (next.retake || wasRetaking)) { void rotate(); return }
    refresh()
  }
  async function rotate() {
    operation?.abort()
    const controller = operation = new AbortController()
    const token = ++generation
    retaking = true
    check.close(); publish()
    let result
    try { result = await rotateAttempt({ signal: controller.signal, ...identity() }) }
    catch (error) { result = { status: 'failed', error } }
    if (disposed || !active || token !== generation || controller.signal.aborted) return
    operation = null; retaking = false
    if (result?.status !== 'ready') {
      if (result?.status !== 'cancelled') onIssue({ code: 'check-retake-failed', severity: 'error', destination: 'capture',
        message: 'Could not open the next microphone check attempt.', error: result?.error })
      stop(); return
    }
    attemptId = result.attemptId
    refresh(); announce()
  }
  function start() {
    if (disposed || !context().recording || active) return
    active = true; hidden = false; ownPassed = false; markerRequested = false
    attemptId = context().attemptId
    state = null
    const initial = latest || { sessionId: context().sessionId || `local-${context().participantId}-${++generation}`,
      roundId: 1, revision: 0, synced: false, turn: 'idle' }
    apply(initial); announce()
  }
  function confirm() {
    if (!own() || disposed) return
    if (!confirmedPreview?.locked) {
      confirmedPreview = snapshot(false)
      share()
    }
    check.confirm(); ownPassed = true
    if (context().connected && !String(state.sessionId).startsWith('local-')) announce('confirm')
    else {
      sequence.confirm({ isHost: isHost() })
      state = { ...state, turn: sequence.turn, revision: state.revision + 1 }
    }
    refresh()
  }
  function dismiss() {
    if (!active || hidden || disposed) return
    hidden = true
    if (own()) confirm()
    publish()
  }
  function reject() {
    if (!own() || disposed) return
    check.reject(); ownPassed = true
    if (context().connected && !String(state.sessionId).startsWith('local-')) announce('reject')
    else {
      apply({ ...state, roundId: state.roundId + 1, revision: 0, retake: true, turn: 'idle' })
    }
    publish()
  }
  function stop() {
    if (disposed) return
    if (state) retiredSessions.add(state.sessionId)
    active = false; generation++; operation?.abort(); operation = null
    retaking = false; resetPreview(); check.close(); sequence.close(); state = null
    publish()
  }
  function receive(event) {
    if (disposed) return
    if (event.type === 'recording_check_feedback') {
      if (!own() || isHost() || !confirmedPreview?.locked || event.sessionId !== state.sessionId
        || event.roundId !== state.roundId || event.attemptId !== attemptId
        || event.clipId !== confirmedPreview.clipId || !['approved', 'retry'].includes(event.decision)) return
      review = event.decision
      publish()
    } else if (event.type === 'recording_session') {
      if (event.initialized === false || retiredSessions.has(event.sessionId)) return
      if (event.phase === 'idle') { latest = null; stop(); return }
      if (event.check) {
        if (latest?.sessionId === event.check.sessionId && (event.check.roundId < latest.roundId
          || (event.check.roundId === latest.roundId && event.check.revision < latest.revision))) return
        const changedSession = state && event.check.sessionId !== state.sessionId
        if (changedSession) retiredSessions.add(state.sessionId)
        latest = event.check
        apply(event.check, !!changedSession)
      }
    } else if (event.type === 'presence' && event.check) apply(event.check)
  }
  function resync() {
    if (!active || disposed) return
    announce()
    if (confirmedPreview) share()
    else send({ type: 'recording_check_clear', ...identity() })
  }
  function contextChanged() { if (active && !context().recording) stop(); else publish() }
  function dispose() { stop(); disposed = true }
  return { start, listen, beginCapture, livePcm, retry, requestReview, confirm, reject, dismiss, stop, receive, resync, contextChanged, dispose,
    show() { if (active && !sequence.bothTurnsPassed && !context().activeDialog) { hidden = false; publish() } },
    handleWritten(i16, metadata = {}) {
      if (!active || disposed || retaking || !capturing || metadata.attemptId !== attemptId) return
      if (!check.open || confirmedPreview?.locked || context().micReady === false) return
      // The chunk starting at the submitted count may straddle the switch.
      if ((metadata.offset ?? 0) <= ignoreThroughOffset) return
      check.handleWritten(i16)
      if (check.consumeAutoShare()) {
        confirmedPreview = snapshot(false)
        share()
      }
    },
    buildPreview(sampleRate) { return buildWavBlob([listen()?.pcm ?? new Int16Array()], sampleRate) },
    acceptsPreview(event) { return active && !disposed && event.sessionId === state?.sessionId && event.roundId === state?.roundId },
    get view() { return view }
  }
}
