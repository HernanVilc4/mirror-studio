import { createHash } from 'node:crypto'
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { copyFile, open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join as joinPath } from 'node:path'
import {
  DEFAULT_PORT, FILE_CHUNK, MAX_FILE_BYTES, blockedFileName, encodeFileChunk, fileChunkCount, validFileName,
  type ClientMessage, type FileChunk, type MsgTo, type ServerMessage
} from '@mirror-studio/protocol'
import { generateCode, PBKDF2_ITERATIONS } from '@mirror-studio/protocol/src/node'
import { FILE_BACKLOG, MeetingHost } from './meeting'
import { MeetingClient, MeetingServer } from './meeting-net'
import { RemoteInput, type InputDriver, type InjectorHealth } from './input'

/** What the main process pushes to the window. */
export type UiEvent =
  | { t: 'message'; m: ServerMessage }
  | { t: 'rtc-in'; from: string; kind: 'offer' | 'answer' | 'ice'; data: string }
  /** TCP video relay. On the host `from` is the participant; on a participant it is always 'host'. */
  | { t: 'media-in'; from: string; stream: number; data: Uint8Array }
  /** Host only: a participant switched its link to the TCP relay. */
  | { t: 'media-mode'; from: string }
  | { t: 'closed'; reason: string }
  /** Something only this PC's user needs to read (it never comes from the host). */
  | { t: 'notice'; text: string }
  /** Network or firewall state changed: the window asks for net-info again. */
  | { t: 'net-changed' }
  /** A chat file finished downloading (saved in the downloads folder) or failed (a notice says why). */
  | { t: 'file'; fileId: number; ok: boolean }

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.txt': 'text/plain',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg'
}
const mimeOf = (name: string) => MIME[extname(name).toLowerCase()] ?? 'application/octet-stream'
/** How long an offer may wait for the host's file-accept before another file can be sent. */
const OFFER_TIMEOUT_MS = 15_000
/** A download asked for again before this only repeats if the first request got no answer. */
const REQUEST_RETRY_MS = 5_000
const sha256File = (path: string) => new Promise<string>((resolve, reject) => {
  const h = createHash('sha256')
  createReadStream(path).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject)
})
/** A name from the host as a plain, allowed file name. */
const safeName = (name: string) => { const n = basename(name); return validFileName(n) && !blockedFileName(n) ? n : 'archivo' }
/** `name` in `dir`, or `name (1)`, `name (2)`… when taken. */
function freePath(dir: string, name: string) {
  const ext = extname(name), base = basename(name, ext)
  for (let i = 0; ; i++) {
    const p = joinPath(dir, i ? `${base} (${i})${ext}` : name)
    if (!existsSync(p) && !existsSync(p + '.part')) return p
  }
}
interface Upload { path: string; name: string; size: number; to: MsgTo; accepted: boolean; timer: ReturnType<typeof setTimeout> }
interface Download { size: number; sha256: string; count: number; next: number; fd: number; part: string; hash: ReturnType<typeof createHash> }

/** While this PC is controlled, how often it checks its injector and tells the controller how it is doing. */
export const HEALTH_MS = 2000

/**
 * One meeting on this PC, either hosting it or joined to someone else's. Electron-free so it can be
 * tested end to end. Owns the rule that matters most for safety: remote input runs only while the host
 * says a grant is active, and every held key is released when it stops for ANY reason.
 */
export class AppSession {
  private meeting?: MeetingHost
  private server?: MeetingServer
  private client?: MeetingClient
  private input: RemoteInput
  private me = ''
  /** True when there is no meeting to end: closing the app outside a meeting must not report a 'closed' meeting. */
  private ended = true
  private names = new Map<string, string>()
  private healthTimer: ReturnType<typeof setInterval> | null = null
  private probing = false
  private lastHealth: InjectorHealth['code'] = 'ok'
  /** Where chat files are saved. */
  downloadDir = joinPath(homedir(), 'Downloads', 'MirrorStudio')
  private upload: Upload | null = null
  /** Downloads in progress, and the ones asked for (when) whose file-meta has not come yet. */
  private downloads = new Map<number, Download>()
  private requested = new Map<number, number>()
  private saved = new Map<number, string>()

  /** `onControlled` fires with the controller when someone starts controlling THIS PC, and with null when it stops. */
  constructor(
    driver: InputDriver, private emit: (e: UiEvent) => void, private iterations = PBKDF2_ITERATIONS,
    private onControlled: (by: { id: string; name: string } | null) => void = () => {},
    private healthMs = HEALTH_MS
  ) {
    this.input = new RemoteInput(driver)
  }
  get id() { return this.me }
  get active() { return !!this.meeting || !!this.client }
  get canBeControlled() { return this.input.supported }
  get controlledBy() { return this.input.controlledBy }

  /** Creates a meeting and becomes its creator. */
  async host(meetingName: string, myName: string, port = DEFAULT_PORT, host = '0.0.0.0'): Promise<{ code: string; port: number }> {
    if (this.active) throw new Error('Ya estás en una reunión')
    const code = generateCode()
    const meeting = new MeetingHost(meetingName.slice(0, 64) || 'Reunión')
    const server = new MeetingServer(meeting, code, myName, this.iterations)
    let boundPort: number
    try { boundPort = await server.start(port, host) } catch (e) {
      throw new Error((e as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? `El puerto ${port} ya está en uso. ¿Hay otra reunión de Mirror Studio abierta en este equipo?`
        : `No se pudo abrir la reunión: ${(e as Error).message}`)
    }
    this.meeting = meeting; this.server = server; this.ended = false
    meeting.on('rtc', (from: string, msg: { kind: 'offer' | 'answer' | 'ice'; data: string }) => this.emit({ t: 'rtc-in', from, kind: msg.kind, data: msg.data }))
    meeting.on('media', (from: string, stream: number, data: Uint8Array) => this.emit({ t: 'media-in', from, stream, data }))
    meeting.on('media-mode', (from: string) => this.emit({ t: 'media-mode', from }))
    meeting.on('control-ended', (_c: string, target: string) => { if (target === this.me) this.stopControlled() })
    meeting.on('closed', (reason: string) => this.teardown(reason))
    this.me = meeting.join(myName, { send: (m) => this.onMessage(m), close: () => {} })!
    return { code, port: boundPort }
  }

  /** Joins an existing meeting. Rejects with a message fit to show the user. */
  async join(ip: string, port: number, code: string, myName: string): Promise<void> {
    if (this.active) throw new Error('Ya estás en una reunión')
    const client = new MeetingClient()
    // Messages must be hooked before connect resolves (the welcome can arrive in the same tick).
    // A close BEFORE we got in is a failed join, reported by the rejection, not a meeting that ended.
    let joined = false
    client.on('message', (m: ServerMessage) => this.onMessage(m))
    client.on('media', (stream: number, data: Uint8Array) => this.emit({ t: 'media-in', from: 'host', stream, data }))
    client.on('file', (c: FileChunk) => this.onFileChunk(c))
    client.on('closed', (reason: string) => { if (joined) this.teardown(reason) })
    this.ended = false
    await client.connect(ip, port, code, myName, this.iterations)
    joined = true
    this.client = client
  }

  send(msg: ClientMessage) {
    // A PC that cannot inject input must never say yes to control.
    if (msg.t === 'control-respond' && msg.accept && !this.input.supported) {
      this.emit({ t: 'message', m: { t: 'notice', text: 'Este equipo no admite control remoto (solo Windows). Se rechazó la solicitud.' } })
      msg = { ...msg, accept: false }
    }
    if (this.meeting) this.meeting.handle(this.me, msg)
    else this.client?.send(msg)
  }

  /** Host only: the media hub in the window answers a participant's WebRTC offer. */
  rtcOut(to: string, kind: 'offer' | 'answer' | 'ice', data: string) { this.meeting?.sendRtc(to, kind, data) }

  /**
   * TCP video relay: one encoded frame from the window. The host sends it to participant `to`; a participant
   * sends its own screen to the host (`to` is ignored). False when it was dropped: the window then sends a key frame.
   */
  mediaOut(to: string, stream: number, data: Uint8Array): boolean {
    if (this.meeting) return this.meeting.sendMedia(to, stream, data)
    return this.client?.sendMedia(stream, data) ?? false
  }
  /** Host only: tells a participant that its link now uses the TCP relay. */
  mediaMode(to: string, reason?: string) { this.meeting?.sendMediaMode(to, reason) }

  // ---- files in the chat ---------------------------------------------------------------------

  /** Offers a file from this PC's disk; once the host has all of it, it is posted to the chat for `to`. */
  async shareFile(path: string, to: MsgTo) {
    if (!this.active) throw new Error('No estás en una reunión')
    if (this.upload) throw new Error('Espera a que termine de enviarse el archivo anterior')
    const name = basename(path)
    if (!validFileName(name) || name.length > 200) throw new Error('Nombre de archivo no válido')
    if (blockedFileName(name)) throw new Error('No se permite enviar ese tipo de archivo')
    const { size } = await stat(path)
    if (size < 1) throw new Error('El archivo está vacío')
    if (size > MAX_FILE_BYTES) throw new Error('El archivo pasa de 50 MB')
    const sha256 = await sha256File(path)
    if (this.upload || !this.active) throw new Error('Espera a que termine de enviarse el archivo anterior')
    const u: Upload = {
      path, name, size, to, accepted: false,
      timer: setTimeout(() => { if (this.upload === u && !u.accepted) this.upload = null }, OFFER_TIMEOUT_MS)
    }
    this.upload = u
    this.send({ t: 'file-offer', name, size, sha256, mime: mimeOf(name) })
  }

  private async sendUpload(fileId: number) {
    const u = this.upload
    if (!u || u.accepted) return
    u.accepted = true; clearTimeout(u.timer)
    const count = fileChunkCount(u.size)
    let fh: Awaited<ReturnType<typeof open>> | undefined
    try {
      fh = await open(u.path, 'r')
      for (let i = 0; i < count; i++) {
        if (this.upload !== u) return // the meeting ended
        const len = Math.min(FILE_CHUNK, u.size - i * FILE_CHUNK)
        const buf = Buffer.alloc(len)
        if ((await fh.read(buf, 0, len, i * FILE_CHUNK)).bytesRead !== len) throw new Error('el archivo cambió mientras se enviaba')
        const chunk = encodeFileChunk(fileId, i, count, buf)
        if (this.meeting) this.meeting.fileChunk(this.me, chunk)
        else {
          // Low priority: video and control input go first.
          while (this.client && this.upload === u && this.client.backlog > FILE_BACKLOG) await new Promise((r) => setTimeout(r, 20))
          if (this.upload !== u || !this.client?.sendFileChunk(chunk)) return
        }
      }
      this.send({ t: 'msg-send', to: u.to, body: { kind: 'file', fileId } })
    } catch (e) {
      this.emit({ t: 'notice', text: `No se pudo enviar «${u.name}»: ${(e as Error).message}`.slice(0, 200) })
    } finally {
      await fh?.close()
      if (this.upload === u) this.upload = null
    }
  }

  /** Saves a chat file in `downloadDir`. It is never opened. */
  async saveFile(fileId: number) {
    // A request the host refused (only a notice comes back) may be retried after a while.
    if (this.downloads.has(fileId) || Date.now() - (this.requested.get(fileId) ?? -Infinity) < REQUEST_RETRY_MS || !this.active) return
    try { mkdirSync(this.downloadDir, { recursive: true }) } catch (e) { return this.fileFailed(fileId, (e as Error).message) }
    if (this.meeting) {
      // The host reads its own stored copy: there is no socket to itself.
      const f = this.meeting.localFile(this.me, fileId)
      if (!f) return this.fileFailed(fileId, 'ese archivo no está disponible')
      const dest = freePath(this.downloadDir, safeName(f.name))
      try { await copyFile(f.path, dest) } catch (e) { return this.fileFailed(fileId, (e as Error).message) }
      this.saved.set(fileId, dest)
      return this.emit({ t: 'file', fileId, ok: true })
    }
    this.requested.set(fileId, Date.now())
    this.send({ t: 'file-get', fileId })
  }
  /** Where a downloaded file was saved, for "Mostrar en la carpeta". */
  savedPath(fileId: number) { return this.saved.get(fileId) }

  private onFileMeta(m: Extract<ServerMessage, { t: 'file-meta' }>) {
    if (!this.requested.delete(m.fileId) || this.downloads.has(m.fileId)) return // not asked for, or already running
    const part = freePath(this.downloadDir, safeName(m.name)) + '.part'
    let fd: number
    try { fd = openSync(part, 'w') } catch (e) { return this.fileFailed(m.fileId, (e as Error).message) }
    this.downloads.set(m.fileId, { size: m.size, sha256: m.sha256, count: fileChunkCount(m.size), next: 0, fd, part, hash: createHash('sha256') })
  }
  private onFileChunk(c: FileChunk) {
    const d = this.downloads.get(c.fileId)
    if (!d) return
    const expect = c.index < d.count - 1 ? FILE_CHUNK : d.size - FILE_CHUNK * (d.count - 1)
    if (c.count !== d.count || c.index !== d.next || c.payload.length !== expect) return this.dropDownload(c.fileId, 'llegó incompleto')
    try { writeSync(d.fd, c.payload) } catch (e) { return this.dropDownload(c.fileId, (e as Error).message) }
    d.hash.update(c.payload)
    if (++d.next < d.count) return
    closeSync(d.fd); d.fd = -1
    if (d.hash.digest('hex') !== d.sha256) return this.dropDownload(c.fileId, 'llegó dañado')
    const dest = d.part.slice(0, -'.part'.length)
    try { renameSync(d.part, dest) } catch (e) { return this.dropDownload(c.fileId, (e as Error).message) }
    this.downloads.delete(c.fileId)
    this.saved.set(c.fileId, dest)
    this.emit({ t: 'file', fileId: c.fileId, ok: true })
  }
  private discard(d: Download | undefined) {
    if (!d) return
    if (d.fd >= 0) { try { closeSync(d.fd) } catch { /* already closed */ } }
    try { unlinkSync(d.part) } catch { /* already gone */ }
  }
  private dropDownload(fileId: number, why: string) { this.discard(this.downloads.get(fileId)); this.fileFailed(fileId, why) }
  private fileFailed(fileId: number, why: string) {
    this.downloads.delete(fileId)
    this.emit({ t: 'notice', text: `No se pudo descargar el archivo: ${why}`.slice(0, 200) })
    this.emit({ t: 'file', fileId, ok: false })
  }

  leave() {
    if (this.meeting) this.meeting.leave(this.me)
    else this.client?.close()
    this.teardown('Saliste de la reunión')
  }

  private onMessage(m: ServerMessage) {
    switch (m.t) {
      case 'welcome': this.me = m.you; this.remember(m.state.participants); break
      case 'state': this.remember(m.state.participants); break
      case 'control-started':
        if (m.target === this.me) {
          if (this.input.begin(m.controller)) {
            this.onControlled({ id: m.controller, name: this.names.get(m.controller) ?? 'Alguien' })
            this.watchHealth(m.controller)
          } else this.send({ t: 'control-revoke', other: m.controller })
        }
        break
      case 'control-ended': if (m.target === this.me) this.stopControlled(); break
      // Applied here; the window has no use for dozens of mouse moves a second.
      case 'control-input': this.input.apply(m.from, m.input); return
      // Del telefono vinculado a esta PC (el anfitrion no la reenvia a nadie mas): pasa la diapositiva.
      case 'slide': this.input.slide(m.action); return
      case 'control-reset':
        // The controller saw its input or the picture stop: fresh injector now (the window re-captures the screen).
        if (m.from === this.input.controlledBy) { this.input.reset(); void this.reportHealth(m.from) }
        break
      case 'closed': this.stopControlled(); break
      case 'file-accept': void this.sendUpload(m.fileId); break
      case 'file-meta': this.onFileMeta(m); break
      case 'notice':
        // A refused offer only gets a notice: free the slot so another file can be sent.
        if (this.upload && !this.upload.accepted) { clearTimeout(this.upload.timer); this.upload = null }
        break
    }
    this.emit({ t: 'message', m })
  }

  private remember(list: { id: string; name: string }[]) { this.names = new Map(list.map((p) => [p.id, p.name])) }
  private stopControlled() {
    this.stopHealth()
    const was = this.input.active
    this.input.end() // releases every held key and button
    if (was) this.onControlled(null)
  }

  // ---- health of the control of THIS PC ----------------------------------------------------------

  private watchHealth(controller: string) {
    this.stopHealth()
    this.lastHealth = 'ok'
    this.healthTimer = setInterval(() => void this.reportHealth(controller), this.healthMs)
    void this.reportHealth(controller)
  }
  private stopHealth() { if (this.healthTimer) clearInterval(this.healthTimer); this.healthTimer = null }
  /** Probes the injector (restarting it if stuck) and tells the controller, which shows it and can ask for a reset. */
  private async reportHealth(controller: string) {
    if (this.probing) return
    this.probing = true
    try {
      const h = await this.input.probe()
      if (this.input.controlledBy !== controller) return // control ended while probing
      this.send({ t: 'control-status', other: controller, health: { ...h, received: this.input.received } })
      if (h.code !== this.lastHealth) {
        this.lastHealth = h.code
        // The person in front of this PC is the only one who can fix this one.
        if (h.code === 'blocked-admin') {
          this.emit({ t: 'notice', text: `Windows no deja que te controlen mientras ${h.detail && h.detail !== '?' ? `«${h.detail}»` : 'una ventana de administrador'} está delante. Cámbiala o ciérrala.` })
        }
      }
    } catch (e) {
      console.error('[control] health check failed', e)
    } finally { this.probing = false }
  }

  private teardown(reason: string) {
    if (this.ended) return
    this.ended = true
    this.stopControlled() // a dropped cable or a crashed host must not leave keys held
    if (this.upload) { clearTimeout(this.upload.timer); this.upload = null }
    for (const d of this.downloads.values()) this.discard(d)
    this.downloads.clear(); this.requested.clear(); this.saved.clear()
    this.server?.stop(); this.server = undefined
    this.meeting = undefined; this.client = undefined; this.me = ''
    this.emit({ t: 'closed', reason })
  }

  dispose() { this.leave(); this.input.dispose() }
}
