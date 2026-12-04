import { isSafeLink, type AssignableRole, type ControlHealth, type ControlInput, type Msg, type MsgTo, type ServerMessage, type SessionState } from '@mirror-studio/protocol'
import { useUi, notify } from './store'
import { Guest, Hub, captureScreen, type RelayReason, type View } from './media'

/**
 * Glue between the main process (meeting events) and the media engine. The window holds no authority:
 * everything it asks for is checked again by the host, so a wrong click or a tampered renderer cannot
 * grant itself anything.
 */
let hub: Hub | null = null
let guest: Guest | null = null
let screen: MediaStream | null = null
let awaitingPresent = false
/** Who owns the capture in `screen`: a presentation I asked for, or the primary screen shared because I am being controlled. */
let screenKind: 'present' | 'control' | null = null
let screenSince = 0
let presentTimer = 0
/** What I chose to present, to get it back after someone's remote control forced the whole screen. */
let presentSource: { id: string | null; audio: boolean } | null = null
let scanTimer = 0
let unsub: (() => void) | null = null
let unsubTheme: (() => void) | null = null
let statsTimer = 0

const ui = () => useUi.getState()
const set = (p: Partial<ReturnType<typeof ui>>) => useUi.setState(p)
const send = (m: Parameters<typeof window.studio.send>[0]) => void window.studio.send(m)

// ---- start-up and discovery ----------------------------------------------------------------------

export function init() {
  if (unsub) return
  unsub = window.studio.onEvent((e) => {
    if (e.t === 'message') onMessage(e.m)
    else if (e.t === 'rtc-in') void hub?.onSignal(e.from, e.kind, e.data)
    else if (e.t === 'closed') leaveLocal(e.reason)
    else if (e.t === 'notice') notify(e.text)
    else if (e.t === 'media-in') { if (hub) hub.onMedia(e.from, e.stream, e.data); else guest?.onMedia(e.stream, e.data) }
    else if (e.t === 'media-mode') hub?.onMediaMode(e.from)
    else if (e.t === 'net-changed') void refreshNet().catch(() => {})
    else if (e.t === 'file') setFile(e.fileId, e.ok ? 'saved' : null)
  })
  ready = boot()
  void window.studio.theme().then((theme) => set({ theme }))
  unsubTheme = window.studio.onTheme((theme) => set({ theme }))
  // Discovery keeps running in the background; an empty list is a valid home screen, so it is not awaited.
  void scan(); scanTimer = window.setInterval(() => ui().phase === 'home' && void scan(), 7000)
}

/**
 * "Main view ready" signal for the brand entrance: the home screen is mounted and can be used once this
 * PC's network info is in (name, address, firewall). It rejects if that fails, and the home shows a retry.
 */
export let ready: Promise<void> = Promise.resolve()
function boot() {
  set({ bootError: '' })
  return window.studio.netInfo()
    .then((net) => set({ net, myName: ui().myName || net.name }))
    .catch((e: unknown) => { set({ bootError: cleanError(e) }); throw e })
}
export function retryBoot() { ready = boot(); ready.catch(() => { /* shown in the home screen */ }) }

export async function setTheme(source: 'system' | 'light' | 'dark') { set({ theme: await window.studio.setTheme(source) }) }
export async function scan() {
  set({ scanning: true })
  try { set({ found: await window.studio.discover() }) } finally { set({ scanning: false }) }
}
export const refreshNet = () => window.studio.netInfo().then((net) => set({ net }))
/** "Reparar firewall" in the network help: one administrator prompt, then the help shows the new state. */
export async function repairFirewall() {
  const r = await window.studio.repairFirewall()
  if (r?.repair === 'done' && r.status === 'ok') notify('Firewall reparado.')
  else if (r?.repair === 'declined') notify('Hace falta aceptar el permiso de administrador para reparar el firewall.')
  else notify('No se pudo reparar el firewall desde aquí. Usa el comando de la ayuda en una consola de administrador.')
  await refreshNet()
}

// ---- entering and leaving ------------------------------------------------------------------------

export function openPrep(intent: NonNullable<ReturnType<typeof ui>['intent']>) { set({ intent, phase: 'prep', error: '' }) }
export function cancelPrep() { set({ phase: 'home', intent: null, error: '' }) }

/** Called from the preparation screen. `code` is the session code for joining; hosting generates its own. */
export async function enter(code: string) {
  const { intent, myName } = ui(); if (!intent) return
  set({ busy: true, error: '' })
  try {
    if (intent.kind === 'host') {
      const r = await window.studio.host(intent.meetingName, myName)
      set({ hostInfo: { code: r.code, ip: r.ip, ips: r.ips, port: r.port } })
    } else {
      await window.studio.join(intent.ip, intent.port, code, myName)
    }
    // The room opens when the host's `welcome` arrives (see onMessage).
  } catch (e) {
    set({ error: cleanError(e) })
  } finally { set({ busy: false }) }
}
const cleanError = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

export function leave() { void window.studio.leave() }
function leaveLocal(reason: string) {
  hub?.close(); hub = null; guest?.close(); guest = null
  releaseScreen(); clearInterval(statsTimer)
  set({ phase: 'home', intent: null, state: null, me: '', hostInfo: null, asks: [], msgs: [], unread: 0, files: {}, presentation: null, controlView: null, sharing: false, localPreview: null, rtt: undefined, relayCount: 0 })
  notify(reason)
  void scan()
}

// ---- events from the host ------------------------------------------------------------------------

function onMessage(m: ServerMessage) {
  switch (m.t) {
    case 'welcome': {
      set({ me: m.you, state: m.state, phase: 'room', msgs: [], unread: 0, files: {} })
      startMedia(m.you, m.state)
      break
    }
    case 'state': onState(m.state); break
    case 'control-asked': set({ asks: [...ui().asks, { controller: m.controller, name: m.name }] }); break
    case 'control-started':
      if (m.target === ui().me) void startControlCapture()
      if (m.controller === ui().me) { set({ controlHealth: null }); watch = { since: Date.now(), lastInput: 0, lastMove: 0, lastReset: 0, autoResets: 0 }; sentTimes = [] }
      break
    case 'control-status': onControlStatus(m.from, m.health); break
    case 'control-reset':
      // The controller saw the picture or its input stop: a fresh capture (main already restarted the injector).
      if (screenKind === 'control') void recaptureForControl()
      break
    case 'control-ended': {
      set({ asks: ui().asks.filter((a) => a.controller !== m.controller) })
      const me = ui().me
      if (m.controller === me) set({ controlHealth: null })
      // Only drop a capture made FOR control. A presentation started a moment ago must survive this late message.
      if (m.target === me && screenKind === 'control') endControlCapture()
      if (m.target === me || m.controller === me) notify(`Control finalizado: ${m.reason}`)
      break
    }
    case 'notice':
      notify(m.text)
      // A refused download only gets this notice: let the button be pressed again.
      for (const [id, s] of Object.entries(ui().files)) if (s === 'saving') setFile(Number(id), null)
      if (awaitingPresent) { awaitingPresent = false; releaseScreen() } // our request to present was refused
      break
    case 'rtc': void guest?.onSignal(m.kind, m.data); break
    case 'media-mode': guest?.enableRelay('peer', false); break
    case 'closed': break // the main process follows with a 'closed' UI event
    case 'msg': addMsgs([m]); break
    case 'msg-history': addMsgs(m.items, false); break
    case 'msg-delete': set({ msgs: ui().msgs.filter((x) => x.id !== m.id) }); break
  }
}

function onState(state: SessionState) {
  set({ state })
  hub?.apply(state)
  const me = ui().me
  if (state.presenter === me) { awaitingPresent = false; clearTimeout(presentTimer) }
  const controlled = state.controls.some((c) => c.target === me)
  if (screen && !awaitingPresent) {
    if (screenKind === 'present' && state.presenter !== me) releaseScreen() // someone else took over, or the host dropped me
    // A control capture starts before the state that lists it can arrive, so give it a moment before judging.
    else if (screenKind === 'control' && !controlled && Date.now() - screenSince > 2500) endControlCapture()
  }
  // Drop asks whose requester left.
  const ids = new Set(state.participants.map((p) => p.id))
  set({ asks: ui().asks.filter((a) => ids.has(a.controller)) })
}

function startMedia(me: string, state: SessionState) {
  const setView = (v: View) => set({ presentation: v.presentation, controlView: v.control })
  if (ui().intent?.kind === 'host') {
    hub = new Hub(me, (to, kind, data) => void window.studio.rtcOut(to, kind, data), setView, {
      mediaOut: (to, stream, frame) => window.studio.mediaOut(to, stream, frame),
      modeOut: (to, reason) => void window.studio.mediaModeOut(to, reason),
      onRelay: (id, reason) => {
        console.warn('[media] relay on for', id, reason)
        set({ relayCount: hub?.relayCount ?? 0 })
        const who = ui().state?.participants.find((p) => p.id === id)?.name ?? 'Un participante'
        notify(`${who}: el firewall bloquea el vídeo rápido (UDP). Se le envía por el modo compatible (TCP).`)
      }
    })
    hub.apply(state)
  } else {
    guest = new Guest((kind, data) => send({ t: 'rtc', kind, data }), setView, {
      expect: () => {
        const s = ui().state, me = ui().me
        return { presentation: !!s?.presenter && s.presenter !== me, control: !!s?.controls.some((c) => c.controller === me) }
      },
      mediaOut: (stream, frame) => window.studio.mediaOut('host', stream, frame),
      modeOut: (reason) => send({ t: 'media-mode', relay: true, reason }),
      onRelay: (reason: RelayReason) => {
        console.warn('[media] relay on', reason)
        set({ relayCount: 1 })
        notify('El vídeo rápido (UDP) no llega a esta PC, probablemente por el firewall. Se cambió solo al modo compatible (TCP).')
      }
    })
    void guest.start()
    statsTimer = window.setInterval(async () => set({ rtt: (await guest?.stats())?.rtt }), 2000)
  }
}

// ---- chat and files ------------------------------------------------------------------------------

/** New messages are appended; one the host sends again (marked, shown to all) replaces its old copy. */
function addMsgs(items: Msg[], count = true) {
  const msgs = [...ui().msgs]
  let fresh = 0
  for (const m of items) {
    const i = msgs.findIndex((x) => x.id === m.id)
    if (i >= 0) msgs[i] = m
    else { msgs.push(m); if (m.from !== ui().me) fresh++ }
  }
  set({ msgs: msgs.slice(-200), unread: count && ui().panel !== 'chat' ? ui().unread + fresh : ui().unread })
}
export function openPanel(panel: 'people' | 'chat' | null) { set(panel === 'chat' ? { panel, unread: 0 } : { panel }) }
/** A message that is only a web address travels as a link, so phones show it as one. */
export function sendChat(text: string, to: MsgTo) {
  const t = text.trim(); if (!t) return
  send({ t: 'msg-send', to, body: /^\S+$/.test(t) && isSafeLink(t) ? { kind: 'link', url: t } : { kind: 'text', text: t } })
}
export async function shareFile(to: MsgTo) {
  try { if (await window.studio.shareFile(to)) notify('Enviando el archivo…') } catch (e) { notify(cleanError(e)) }
}
function setFile(id: number, s: 'saving' | 'saved' | null) {
  const files = { ...ui().files }
  if (s) files[id] = s; else delete files[id]
  set({ files })
}
export function saveFile(id: number) { setFile(id, 'saving'); void window.studio.saveFile(id) }
export function showFile(id: number) { void window.studio.showFile(id) }

// ---- actions from the room -----------------------------------------------------------------------

export function kick(target: string) { send({ t: 'kick', target }) }
export function setRole(target: string, role: AssignableRole) { send({ t: 'set-role', target, role }) }

function attachScreen(s: MediaStream, kind: 'present' | 'control') {
  releaseScreen(); screen = s; screenKind = kind; screenSince = Date.now()
  const t = s.getVideoTracks()[0]
  // The source went away (screen locked, display changed, window closed). A capture serving the person who
  // controls this PC is taken again, or they would be left with a frozen picture and think control died.
  t.onended = () => { if (screen !== s) return; if (screenKind === 'control') void recaptureForControl(); else stopPresent() }
  const a = s.getAudioTracks()[0] ?? null
  hub?.setLocalScreen(t, a); void guest?.setScreen(t, a)
  // While presenting, the control capture IS what the others see, so I keep seeing it too.
  const presenting = kind === 'present' || ui().state?.presenter === ui().me
  set({ sharing: presenting, localPreview: presenting ? s : null })
}
function releaseScreen() {
  screen?.getTracks().forEach((t) => t.stop()); screen = null; screenKind = null
  hub?.setLocalScreen(null, null); void guest?.setScreen(null, null)
  set({ sharing: false, localPreview: null })
}
/**
 * Control of this PC ended. If I am still presenting, the capture must NOT be dropped (the others would
 * be left with a frozen picture): it becomes my presentation again, then the source I had chosen
 * (a window, my sound) is captured back.
 */
function endControlCapture() {
  const me = ui().me
  if (ui().state?.presenter !== me && !awaitingPresent) { releaseScreen(); return }
  screenKind = 'present'; set({ sharing: true, localPreview: screen })
  // Captured for control (smooth motion); now it is a presentation again, where sharp text matters more.
  const v = screen?.getVideoTracks()[0]; if (v) v.contentHint = 'detail'
  const src = presentSource
  if (src && (src.id !== null || src.audio)) {
    captureScreen(src.id, 'detail', src.audio)
      .then((s) => { if (screenKind === 'present' && ui().state?.presenter === ui().me) attachScreen(s, 'present'); else s.getTracks().forEach((t) => t.stop()) })
      .catch(() => { /* keep sharing the whole screen */ })
  }
}

/** `withAudio`: also share this PC's sound (a video's soundtrack, for example). Windows only. */
export async function present(sourceId: string | null, withAudio = false) {
  // Presenting and remote-controlling at once is ambiguous (which one fills the stage?): presenting wins, control ends.
  const me = ui().me
  for (const c of ui().state?.controls ?? []) if (c.controller === me) send({ t: 'control-revoke', other: c.target })
  try {
    const s = await captureScreen(sourceId, 'detail', withAudio)
    if (withAudio && s.getAudioTracks().length === 0) notify('No se pudo capturar el audio de esta PC. Se presenta solo la imagen.')
    presentSource = { id: sourceId, audio: withAudio }
    attachScreen(s, 'present')
    awaitingPresent = true
    send({ t: 'present-start' })
    // If the host never confirms (refused silently, network hiccup) do not stay half-presenting forever.
    clearTimeout(presentTimer)
    presentTimer = window.setTimeout(() => {
      if (!awaitingPresent) return
      awaitingPresent = false
      if (ui().state?.presenter !== ui().me) { releaseScreen(); notify('El anfitrión no confirmó la presentación. Inténtalo otra vez.') }
    }, 6000)
  } catch (e) {
    console.error('captureScreen', e)
    notify(`No se pudo capturar la pantalla: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`)
  }
}
export function stopPresent() {
  presentSource = null
  awaitingPresent = false; clearTimeout(presentTimer)
  if (ui().state?.presenter === ui().me) send({ t: 'present-stop' })
  // Someone controls this PC: the capture is theirs too, so only the presentation stops.
  if (screenKind === 'control') set({ sharing: false, localPreview: null })
  else releaseScreen()
}
/** The controlled PC must show its primary screen: control coordinates are normalized over it. */
async function startControlCapture() {
  try { attachScreen(await captureScreen(null, 'motion'), 'control') } catch {
    notify('No se pudo compartir tu pantalla, así que se canceló el control.')
    const c = ui().state?.controls.find((x) => x.target === ui().me)
    if (c) send({ t: 'control-revoke', other: c.controller })
  }
}
let recapturing = false
/** Takes the screen again for whoever controls this PC (lost source, or their reset). A few tries, then it says so. */
async function recaptureForControl() {
  if (recapturing) return
  recapturing = true
  try {
    for (let i = 0; i < 3; i++) {
      if (!ui().state?.controls.some((c) => c.target === ui().me)) { if (screenKind === 'control') endControlCapture(); return }
      try {
        const s = await captureScreen(null, 'motion')
        if (screenKind === 'control' || screen === null) { attachScreen(s, 'control'); return }
        s.getTracks().forEach((t) => t.stop()); return // a presentation took over meanwhile
      } catch { await new Promise((r) => setTimeout(r, 1000)) }
    }
    notify('No se pudo volver a capturar tu pantalla para el control. Detén el control y acéptalo otra vez.')
  } finally { recapturing = false }
}

export function requestControl(target: string) { send({ t: 'control-request', target }) }
export function respondControl(controller: string, accept: boolean) {
  send({ t: 'control-respond', controller, accept })
  set({ asks: ui().asks.filter((a) => a.controller !== controller) })
}
export function revokeControl(other: string) { send({ t: 'control-revoke', other }) }

// ---- watching my control of another PC ---------------------------------------------------------------
// The other PC reports every couple of seconds (see AppSession). From that and from what I send, the
// control view can tell "nothing arrives", "Windows blocks it", "the picture froze", and ask for a reset.

let watch = { since: 0, lastInput: 0, lastMove: 0, lastReset: 0, autoResets: 0 }
let sentTimes: number[] = []
/** Automatic resets stop after this many without recovery: then the person is told to retry by hand. */
export const MAX_AUTO_RESETS = 3
export const controlWatch = () => watch

export function sendInput(target: string, input: ControlInput) {
  const now = Date.now()
  watch.lastInput = now
  if (input.t === 'mouse-move') watch.lastMove = now
  sentTimes.push(now); if (sentTimes.length > 600) sentTimes = sentTimes.filter((t) => now - t < 15_000)
  send({ t: 'control-input', target, input })
}

function onControlStatus(from: string, health: ControlHealth) {
  const c = ui().state?.controls.find((x) => x.controller === ui().me)
  if (!c || c.target !== from) return
  const now = Date.now(), prev = ui().controlHealth
  // Input I sent since the previous report (leaving out the last moment, still in flight) that never got there.
  const lost = !!prev && health.received === prev.received && sentTimes.some((t) => t > prev.at && t < now - 800)
  const stalled = lost ? (prev?.stalled ?? 0) + 1 : 0
  set({ controlHealth: { ...health, at: now, stalled } })
}

/** The view saw no problem: once the last reset is well behind, automatic resets are allowed again. */
export function noteControlHealthy() { if (watch.autoResets && Date.now() - watch.lastReset > 15_000) watch.autoResets = 0 }

/** Asks the controlled PC for a fresh injector and capture. `auto`: at most every 10 s and MAX_AUTO_RESETS times in a row. */
export function resetControl(target: string, auto = false): boolean {
  const now = Date.now()
  if (auto && (now - watch.lastReset < 10_000 || watch.autoResets >= MAX_AUTO_RESETS)) return false
  if (auto) watch.autoResets++
  else watch.autoResets = 0
  watch.lastReset = now
  send({ t: 'control-reset', target })
  return true
}

export function dispose() { unsub?.(); unsub = null; unsubTheme?.(); unsubTheme = null; clearInterval(scanTimer) }
