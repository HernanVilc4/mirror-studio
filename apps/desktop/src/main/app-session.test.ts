import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppSession, type UiEvent } from './app-session'
import type { InputDriver } from './input'
import type { ServerMessage } from '@mirror-studio/protocol'

const IT = 1000
const sessions: AppSession[] = []
afterEach(() => { sessions.splice(0).forEach((s) => s.dispose()) })

function driver(supported = true) {
  const calls: string[] = []
  const d: InputDriver = {
    supported,
    mouseMove: (x, y) => calls.push(`move ${x},${y}`),
    mouseButton: (b, down) => calls.push(`btn ${b} ${down ? 'down' : 'up'}`),
    wheel: () => {}, text: () => {},
    key: (vk, _e, down) => calls.push(`key ${vk} ${down ? 'down' : 'up'}`),
    dispose: () => {}
  }
  return { d, calls }
}
function make(supported = true) {
  const { d, calls } = driver(supported)
  const events: UiEvent[] = []
  const banner: ({ id: string; name: string } | null)[] = []
  const s = new AppSession(d, (e) => events.push(e), IT, (by) => banner.push(by), 30)
  sessions.push(s)
  const msgs = () => events.filter((e): e is Extract<UiEvent, { t: 'message' }> => e.t === 'message').map((e) => e.m)
  const of = <T extends ServerMessage['t']>(t: T) => msgs().filter((m) => m.t === t) as Extract<ServerMessage, { t: T }>[]
  return { s, d, calls, events, msgs, of, banner }
}
const until = async (pred: () => boolean) => { for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 10)); return pred() }

async function lab(opts: { guestSupported?: boolean } = {}) {
  const prof = make(true)   // creator and controller
  const luis = make(opts.guestSupported ?? true) // student whose PC gets controlled
  const { code, port } = await prof.s.host('Clase', 'Prof', 0, '127.0.0.1')
  await luis.s.join('127.0.0.1', port, code, 'Luis')
  await until(() => luis.of('welcome').length === 1)
  return { prof, luis, code, port }
}
async function grant(prof: ReturnType<typeof make>, luis: ReturnType<typeof make>) {
  prof.s.send({ t: 'control-request', target: luis.s.id })
  await until(() => luis.of('control-asked').length === 1)
  luis.s.send({ t: 'control-respond', controller: prof.s.id, accept: true })
  await until(() => luis.of('control-started').length === 1 && prof.of('control-started').length === 1)
}

describe('meeting end to end between two sessions', () => {
  it('hosts, joins, and both see the roster', async () => {
    const { prof, luis } = await lab()
    await until(() => prof.of('state').some((m) => m.state.participants.length === 2))
    expect(luis.of('welcome')[0].state.participants.map((p) => p.role).sort()).toEqual(['creator', 'participant'])
  })

  it('refuses a second meeting in the same session, and a wrong code', async () => {
    const a = make()
    const { code, port } = await a.s.host('A', 'A', 0, '127.0.0.1')
    await expect(a.s.host('B', 'A', 0, '127.0.0.1')).rejects.toThrow('Ya estás')
    const b = make()
    await expect(b.s.join('127.0.0.1', port, 'AAAAAAAA', 'B')).rejects.toThrow('Código incorrecto')
    expect(code).toMatch(/^\d{4}$/)
  })

  it('a failed join leaves no trace: no "closed" event, and the user can try again', async () => {
    const a = make()
    const { code, port } = await a.s.host('A', 'A', 0, '127.0.0.1')
    const b = make()
    await expect(b.s.join('127.0.0.1', port, 'AAAAAAAA', 'B')).rejects.toThrow('Código incorrecto')
    await new Promise((r) => setTimeout(r, 100))
    expect(b.events.filter((e) => e.t === 'closed')).toEqual([]) // the UI must keep showing the error
    expect(b.s.active).toBe(false)
    await b.s.join('127.0.0.1', port, code, 'B') // the retry works
    await until(() => b.of('welcome').length === 1)
  })

  it('reports a busy port in plain language', async () => {
    const a = make(), b = make()
    const { port } = await a.s.host('A', 'A', 0, '127.0.0.1')
    await expect(b.s.host('B', 'B', port, '127.0.0.1')).rejects.toThrow(/ya está en uso/)
  })
})

describe('PC control lifecycle', () => {
  it('injects input only after consent, from the controller only', async () => {
    const { prof, luis } = await lab()
    prof.s.send({ t: 'control-input', target: luis.s.id, input: { t: 'mouse-move', x: 0.3, y: 0.4 } })
    await new Promise((r) => setTimeout(r, 50))
    expect(luis.calls).toEqual([]) // no consent yet
    await grant(prof, luis)
    prof.s.send({ t: 'control-input', target: luis.s.id, input: { t: 'mouse-move', x: 0.3, y: 0.4 } })
    await until(() => luis.calls.length > 0)
    expect(luis.calls).toEqual(['move 0.3,0.4'])
    expect(luis.s.controlledBy).toBe(prof.s.id)
  })

  it('the controlled user revokes: input stops and held keys are released', async () => {
    const { prof, luis } = await lab(); await grant(prof, luis)
    prof.s.send({ t: 'control-input', target: luis.s.id, input: { t: 'key', code: 'ControlLeft', down: true } })
    prof.s.send({ t: 'control-input', target: luis.s.id, input: { t: 'mouse-button', button: 'left', down: true } })
    await until(() => luis.calls.length === 2)
    luis.s.send({ t: 'control-revoke', other: prof.s.id })
    await until(() => luis.s.controlledBy === null)
    expect(luis.calls).toContain('key 162 up')
    expect(luis.calls).toContain('btn left up')
    luis.calls.length = 0
    prof.s.send({ t: 'control-input', target: luis.s.id, input: { t: 'mouse-move', x: 0.9, y: 0.9 } })
    await new Promise((r) => setTimeout(r, 50))
    expect(luis.calls).toEqual([])
  })

  it('releases held keys when the cable is pulled (connection dropped without goodbye)', async () => {
    const { prof, luis } = await lab(); await grant(prof, luis)
    prof.s.send({ t: 'control-input', target: luis.s.id, input: { t: 'key', code: 'ShiftLeft', down: true } })
    await until(() => luis.calls.length === 1)
    ;(luis.s as any).client.ws.terminate()
    await until(() => luis.events.some((e) => e.t === 'closed'))
    expect(luis.calls).toContain('key 160 up')
    expect(luis.s.controlledBy).toBeNull()
  })

  it('releases held keys when the host ends the meeting', async () => {
    const { prof, luis } = await lab(); await grant(prof, luis)
    prof.s.send({ t: 'control-input', target: luis.s.id, input: { t: 'key', code: 'AltLeft', down: true } })
    await until(() => luis.calls.length === 1)
    prof.s.leave()
    await until(() => luis.events.some((e) => e.t === 'closed'))
    expect(luis.calls).toContain('key 164 up')
  })

  it('releases when the controller disconnects', async () => {
    const { prof, luis } = await lab()
    // Reverse roles: the guest becomes the one holding keys on the host's PC.
    prof.s.send({ t: 'set-role', target: luis.s.id, role: 'teacher' })
    await until(() => luis.of('notice').length === 1)
    luis.s.send({ t: 'control-request', target: prof.s.id })
    await until(() => prof.of('control-asked').length === 1)
    prof.s.send({ t: 'control-respond', controller: luis.s.id, accept: true })
    await until(() => prof.of('control-started').length === 1)
    luis.s.send({ t: 'control-input', target: prof.s.id, input: { t: 'key', code: 'KeyZ', down: true } })
    await until(() => prof.calls.length === 1)
    ;(luis.s as any).client.ws.terminate()
    await until(() => prof.calls.includes('key 90 up'))
    expect(prof.s.controlledBy).toBeNull()
  })

  it('shows the persistent indicator while controlled and clears it however control ends', async () => {
    let { prof, luis } = await lab(); await grant(prof, luis)
    expect(luis.banner).toEqual([{ id: prof.s.id, name: 'Prof' }])
    luis.s.send({ t: 'control-revoke', other: prof.s.id })
    await until(() => luis.banner.length === 2)
    expect(luis.banner[1]).toBeNull()

    ;({ prof, luis } = await (async () => { sessions.splice(0).forEach((s) => s.dispose()); return lab() })())
    await grant(prof, luis)
    ;(luis.s as any).client.ws.terminate()
    await until(() => luis.banner.length === 2)
    expect(luis.banner[1]).toBeNull()
  })

  it('a PC that cannot inject input never accepts control', async () => {
    const { prof, luis } = await lab({ guestSupported: false })
    prof.s.send({ t: 'control-request', target: luis.s.id })
    await until(() => luis.of('control-asked').length === 1)
    luis.s.send({ t: 'control-respond', controller: prof.s.id, accept: true })
    await until(() => prof.of('control-ended').length === 1)
    expect(prof.of('control-ended')[0].reason).toBe('Rechazado')
    expect(luis.of('notice').some((n) => n.text.includes('no admite control'))).toBe(true)
    expect(prof.of('control-started')).toHaveLength(0)
  })
})

describe('health of a controlled PC', () => {
  it('reports to the controller while controlled, with what arrived, and stops when control ends', async () => {
    const { prof, luis } = await lab()
    await grant(prof, luis)
    prof.s.send({ t: 'control-input', target: luis.s.id, input: { t: 'mouse-move', x: 0.3, y: 0.4 } })
    expect(await until(() => prof.of('control-status').some((m) => m.health.received === 1))).toBe(true)
    expect(prof.of('control-status').at(-1)).toMatchObject({ from: luis.s.id, health: { code: 'ok' } })
    luis.s.send({ t: 'control-revoke', other: prof.s.id })
    await until(() => prof.of('control-ended').length === 1)
    await new Promise((r) => setTimeout(r, 100))
    const n = prof.of('control-status').length
    await new Promise((r) => setTimeout(r, 150))
    expect(prof.of('control-status').length).toBe(n) // no more reports
  })
  it('tells the person in front when an admin window blocks control, and the controller why', async () => {
    const { prof, luis } = await lab()
    luis.d.probe = async () => ({ code: 'blocked-admin', detail: 'Taskmgr' })
    await grant(prof, luis)
    expect(await until(() => prof.of('control-status').some((m) => m.health.code === 'blocked-admin'))).toBe(true)
    await new Promise((r) => setTimeout(r, 100))
    const local = luis.events.filter((e) => e.t === 'notice')
    expect(local).toHaveLength(1) // once per change, not every report
    expect(local[0]).toMatchObject({ text: expect.stringContaining('Taskmgr') })
  })
  it('a reset from the controller restarts the injector of the PC it controls, and nobody else', async () => {
    const { prof, luis } = await lab()
    let resets = 0
    luis.d.reset = () => { resets++ }
    prof.d.reset = () => { resets += 100 }
    await grant(prof, luis)
    prof.s.send({ t: 'control-reset', target: luis.s.id })
    expect(await until(() => resets === 1)).toBe(true)
    expect(luis.of('control-reset')).toHaveLength(1) // the window hears it too: it re-captures the screen
    luis.s.send({ t: 'control-reset', target: prof.s.id }) // the controlled side cannot reset its controller
    await new Promise((r) => setTimeout(r, 100))
    expect(resets).toBe(1)
  })
  it('does not flood the window with the mouse moves it applies', async () => {
    const { prof, luis } = await lab()
    await grant(prof, luis)
    prof.s.send({ t: 'control-input', target: luis.s.id, input: { t: 'mouse-move', x: 0.3, y: 0.4 } })
    await until(() => luis.calls.includes('move 0.3,0.4'))
    expect(luis.of('control-input')).toHaveLength(0)
  })
})

// Regression: closing the app outside a meeting reported a 'closed' meeting to a window that was already
// destroyed, and Electron showed "Object has been destroyed" on every quit.
describe('cerrar la aplicación', () => {
  it('sin reunión no envía ningún aviso', () => {
    const { s, events } = make()
    s.dispose()
    expect(events).toEqual([])
  })
  it('en una reunión avisa una sola vez de que terminó', async () => {
    const { prof } = await lab()
    prof.s.dispose(); prof.s.dispose()
    expect(prof.events.filter((e) => e.t === 'closed')).toHaveLength(1)
  })
})

describe('chat y archivos', () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'ms-test-'))
  const saved = (x: ReturnType<typeof make>) => x.events.filter((e): e is Extract<UiEvent, { t: 'file' }> => e.t === 'file')

  it('un mensaje llega a los dos lados', async () => {
    const { prof, luis } = await lab()
    luis.s.send({ t: 'msg-send', to: 'all', body: { kind: 'text', text: 'hola' } })
    expect(await until(() => prof.of('msg').some((m) => m.body.kind === 'text' && m.body.text === 'hola'))).toBe(true)
  })

  it('un archivo de 100 KB va del participante al anfitrión y vuelve, igual byte a byte', async () => {
    const { prof, luis } = await lab()
    const src = join(tmp(), 'notas.pdf')
    const data = randomBytes(100 * 1024) // three chunks
    writeFileSync(src, data)
    prof.s.downloadDir = tmp(); luis.s.downloadDir = tmp()
    await luis.s.shareFile(src, 'all')
    expect(await until(() => prof.of('msg').some((m) => m.body.kind === 'file'))).toBe(true)
    const m = prof.of('msg').find((x) => x.body.kind === 'file')!
    if (m.body.kind !== 'file') throw new Error()
    expect(m.body).toMatchObject({ name: 'notas.pdf', size: data.length, mime: 'application/pdf' })
    // The host reads its own copy; the participant downloads it over the socket.
    await prof.s.saveFile(m.body.fileId)
    await luis.s.saveFile(m.body.fileId)
    expect(await until(() => saved(prof).length === 1 && saved(luis).length === 1)).toBe(true)
    for (const x of [prof, luis]) {
      expect(saved(x)[0].ok).toBe(true)
      const path = x.s.savedPath(m.body.fileId)!
      expect(path.endsWith('notas.pdf')).toBe(true)
      expect(readFileSync(path).equals(data)).toBe(true)
    }
  })

  it('no ofrece tipos bloqueados ni archivos vacíos', async () => {
    const { luis } = await lab()
    const dir = tmp()
    writeFileSync(join(dir, 'x.exe'), 'MZ'); writeFileSync(join(dir, 'vacio.txt'), '')
    await expect(luis.s.shareFile(join(dir, 'x.exe'), 'all')).rejects.toThrow('No se permite')
    await expect(luis.s.shareFile(join(dir, 'vacio.txt'), 'all')).rejects.toThrow('vacío')
  })
})
