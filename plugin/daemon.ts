// The Kakoune sessions this plugin can reach: kakophony runs a small daemon for each Kakoune
// session (kakophony's lib/opencode/daemon.mjs). Every daemon registers itself as a JSON file
// in kakophony's state folder and answers on a Unix socket in a private (0700) folder. This
// module lists the live ones and sends them requests.
import { readdir, readFile, stat } from "node:fs/promises"
import { connect } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"

export interface Attached {
  /** The Kakoune session's name. */
  readonly kakSession: string
  /** The Kakoune server's process. */
  readonly kakPid: number
  /** The daemon's process. */
  readonly pid: number
  readonly socket: string
  /** Kakoune's working directory. */
  readonly cwd: string
  /** The OpenCode session (conversation) this Kakoune talks to, if any. */
  readonly session: string | null
  /** That conversation's folder. */
  readonly directory: string | null
  readonly updated: number
}

export class DaemonError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = "DaemonError"
  }
}

/** Where kakophony's daemons register: $XDG_STATE_HOME/kakophony/opencode. */
export const defaultRegistry = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kakophony", "opencode")

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM" }
}

export function parseEntry(value: unknown): Attached | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const entry = value as Record<string, unknown>
  if (typeof entry.kakSession !== "string" || !entry.kakSession || typeof entry.socket !== "string" || typeof entry.cwd !== "string") return undefined
  if (!Number.isInteger(entry.pid) || (entry.pid as number) <= 0) return undefined
  return {
    kakSession: entry.kakSession, kakPid: Number(entry.kakPid) || 0, pid: entry.pid as number, socket: entry.socket, cwd: entry.cwd,
    session: typeof entry.session === "string" && entry.session ? entry.session : null,
    directory: typeof entry.directory === "string" && entry.directory ? entry.directory : null,
    updated: Number(entry.updated) || 0,
  }
}

/** The daemons registered in DIRECTORY whose process and socket exist, newest first. */
export async function listAttached(directory: string): Promise<Attached[]> {
  let names: string[]
  try { names = await readdir(directory) } catch { return [] }
  const found: Attached[] = []
  await Promise.all(names.filter(name => name.endsWith(".json")).map(async name => {
    try {
      const entry = parseEntry(JSON.parse(await readFile(join(directory, name), "utf8")))
      if (!entry || !alive(entry.pid) || !(await stat(entry.socket)).isSocket()) return
      found.push(entry)
    } catch {}
  }))
  return found.sort((a, b) => b.updated - a.updated || a.kakSession.localeCompare(b.kakSession))
}

/**
 * POST PATH with a JSON body to the daemon on SOCKET; resolves to its JSON answer. A plain
 * HTTP/1.0 exchange over the socket: works the same in Node and in OpenCode's Bun runtime.
 * Rejects with DaemonError: the daemon's own error message and status, or 503 when it cannot
 * be reached, 504 when it does not answer in time.
 */
export function request(socket: string, path: string, body: unknown, { timeout = 30_000, signal }: { timeout?: number; signal?: AbortSignal } = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body ?? {}), "utf8")
    const chunks: Buffer[] = []
    let settled = false
    const conn = connect(socket)
    const finish = (error: Error | undefined, value?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      conn.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new DaemonError("Kakoune did not answer in time", 504)), timeout)
    const abort = () => finish(new DaemonError("stopped", 499))
    if (signal?.aborted) { abort(); return }
    signal?.addEventListener("abort", abort, { once: true })
    conn.on("connect", () => {
      conn.write(Buffer.concat([Buffer.from(`POST ${path} HTTP/1.0\r\nHost: kakophony\r\nContent-Type: application/json\r\nContent-Length: ${payload.length}\r\n\r\n`), payload]))
    })
    conn.on("data", chunk => chunks.push(chunk))
    conn.on("error", error => finish(new DaemonError(`cannot reach Kakoune (${(error as NodeJS.ErrnoException).code ?? error.message})`, 503)))
    conn.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1] ?? 0)
      const split = raw.indexOf("\r\n\r\n")
      let value: any
      try { value = JSON.parse(split >= 0 ? raw.slice(split + 4) : "") } catch {
        finish(new DaemonError(status ? `Kakoune sent an unreadable answer (${status})` : "Kakoune closed the connection", 502))
        return
      }
      if (!status || status >= 400) finish(new DaemonError(typeof value?.error === "string" ? value.error : `Kakoune answered ${status}`, status || 502))
      else finish(undefined, value)
    })
  })
}
