import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { type FSWatcher, watch } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname, isAbsolute, relative, resolve } from "node:path"
import { type Attached, DaemonError, defaultRegistry, listAttached, request } from "./daemon.js"

export const PLUGIN_ID = "oc-kakoune"
export const VERSION = "1.0.1"

export interface KakouneOptions {
  /** Where kakophony's daemons register (absolute); default $XDG_STATE_HOME/kakophony/opencode. */
  readonly registryDirectory?: string
}

export function parseOptions(raw: unknown): KakouneOptions {
  const options = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const directory = options.registryDirectory
  if (directory !== undefined && (typeof directory !== "string" || !isAbsolute(directory))) throw new Error(`${PLUGIN_ID}: registryDirectory must be an absolute path`)
  return directory ? { registryDirectory: directory as string } : {}
}

const warn = (message: string, error?: unknown) => console.warn(`[${PLUGIN_ID}] ${message}${error ? `: ${error instanceof Error ? error.message : String(error)}` : ""}`)

/** Whether PATH is DIRECTORY or inside it. */
export const inside = (directory: string, path: string) => {
  const rel = relative(directory, path)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/** A buffer name such as *scratch* (not a file). */
const bufferName = (file: string) => /^\*[^/]*\*$/.test(file)

/** PATH as the agent should read it: relative to DIRECTORY when inside it. */
export const shown = (directory: string, path: string) => (inside(directory, path) ? relative(directory, path) || "." : path)

/** TEXT in a Markdown fence that its own backticks cannot close. */
export function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(match => match[0].length))
  const mark = "`".repeat(longest + 1)
  return `${mark}\n${text}${text.endsWith("\n") ? "" : "\n"}${mark}`
}

export interface Choice {
  readonly kak?: Attached
  readonly error?: string
  /** How it was chosen; "only" = the only one attached, not related to this conversation. */
  readonly why?: "named" | "bound" | "folder" | "only"
}

/**
 * Which Kakoune a call goes to: the one NAME names; else the one talking to this conversation
 * (or to a conversation it was started from, CHAIN = the session and its parents); else the one
 * working in this conversation's DIRECTORY (exactly, then the closest containing folder); else
 * the only one attached.
 */
export function chooseKakoune(attached: readonly Attached[], { name, chain = [], directory }: { name?: string; chain?: readonly string[]; directory?: string }): Choice {
  if (!attached.length) return { error: "no Kakoune session is attached: Kakoune runs with kakophony's OpenCode support, started with `kak` (it attaches by itself)" }
  const names = attached.map(kak => kak.kakSession).join(", ")
  if (name) {
    const kak = attached.find(candidate => candidate.kakSession === name)
    return kak ? { kak, why: "named" } : { error: `no Kakoune session named ${JSON.stringify(name)} is attached (attached: ${names})` }
  }
  for (const id of chain) {
    const kak = attached.find(candidate => candidate.session === id)
    if (kak) return { kak, why: "bound" }
  }
  if (directory) {
    const exact = attached.find(candidate => candidate.cwd === directory || candidate.directory === directory)
    if (exact) return { kak: exact, why: "folder" }
    const near = attached
      .filter(candidate => inside(candidate.cwd, directory) || inside(directory, candidate.cwd))
      .sort((a, b) => b.cwd.length - a.cwd.length)
    if (near[0]) return { kak: near[0], why: "folder" }
  }
  if (attached.length === 1) return { kak: attached[0]!, why: "only" }
  return { error: `several Kakoune sessions are attached and none works in this conversation's folder: name one with kak (${names})` }
}

// --- what the daemon answers (kakophony's lib/opencode/agent.mjs) ----------------------------

interface Point { readonly line: number; readonly column: number }
interface Selection { readonly from: Point; readonly to: Point; readonly text?: string; readonly truncated?: boolean }
interface WindowState {
  readonly client: string; readonly focused: boolean; readonly buffer: string; readonly file: string | null; readonly modified: boolean
  readonly cursor: Point; readonly visible: { readonly from: number; readonly to: number }; readonly selections: readonly Selection[]
}
export interface KakState {
  readonly kakSession: string; readonly cwd: string
  readonly conversation: { readonly id: string; readonly directory: string; readonly title: string } | null
  readonly focused: string | null
  readonly windows: readonly WindowState[]
  readonly buffers: readonly { readonly name: string; readonly file: string | null; readonly modified: boolean }[]
}

/**
 * kak_state's answer for the model. CHAIN: this conversation, then the ones it was started from
 * (a subagent's parent); OTHERS: the other attached Kakoune sessions ("name (folder)").
 */
export function describeState(state: KakState, directory: string, chain: readonly string[], others: readonly string[] = []): string {
  const name = (buffer: string, file: string | null) => (file ? shown(directory, file) : buffer)
  const lines: string[] = []
  const id = state.conversation?.id
  const talking = !state.conversation ? ""
    : id === chain[0] ? ", talking to this conversation"
    : id && chain.includes(id) ? ", talking to the conversation that started this one"
    : `, talking to another conversation (${JSON.stringify(state.conversation.title || state.conversation.id)})`
  lines.push(`Kakoune session ${JSON.stringify(state.kakSession)} in ${state.cwd}${talking}.`)
  const windows = [...state.windows].sort((a, b) => Number(b.focused) - Number(a.focused))
  if (!windows.length) lines.push("No Kakoune window is open.")
  for (const window of windows) {
    const head = window.focused ? `The user works in window ${window.client}` : `Window ${window.client}`
    const many = window.selections.length > 1 ? `, ${window.selections.length} selections` : ""
    lines.push(`${head}: ${name(window.buffer, window.file)}${window.modified ? " (unsaved changes)" : ""}, cursor at line ${window.cursor.line} column ${window.cursor.column}${many}, lines ${window.visible.from}-${window.visible.to} visible.`)
    for (const selection of window.selections) {
      if (selection.text === undefined) continue
      const span = selection.from.line === selection.to.line
        ? `line ${selection.from.line}, columns ${selection.from.column}-${selection.to.column}`
        : `line ${selection.from.line} column ${selection.from.column} to line ${selection.to.line} column ${selection.to.column}`
      lines.push(`Selected (${span}${selection.truncated ? ", cut short" : ""}):`, fence(selection.text))
    }
  }
  if (state.buffers.length) {
    const listed = state.buffers.slice(0, 40).map(buffer => `${name(buffer.name, buffer.file)}${buffer.modified ? " (unsaved changes)" : ""}`)
    lines.push(`Open buffers: ${listed.join(", ")}${state.buffers.length > 40 ? `, and ${state.buffers.length - 40} more` : ""}.`)
  }
  if (others.length) lines.push(`Other Kakoune sessions: ${others.join(", ")} (name one with kak).`)
  lines.push("kak_read shows a buffer with its unsaved changes (the read tool shows the file on disk).")
  return lines.join("\n")
}

const KAK_ARG = { type: "string", maxLength: 100, description: "The Kakoune session to use, when several are open (kak_state and errors name them); by default the one talking to this conversation or working in its folder" }
const STRING = (description: string, maxLength = 4096) => ({ type: "string", maxLength, description })
const LINE = (description: string) => ({ type: "integer", minimum: 1, description })

export function createPlugin(): Plugin.Plugin {
  return ({
    id: PLUGIN_ID,
    async setup(ctx) {
      const registrations: { dispose(): Promise<void> | void }[] = []
      const timers: { interval?: ReturnType<typeof setInterval>; debounce?: ReturnType<typeof setTimeout> } = {}
      let watcher: FSWatcher | undefined
      let stopped = false
      const cleanup = async () => {
        stopped = true
        clearInterval(timers.interval)
        clearTimeout(timers.debounce)
        watcher?.close()
        await Promise.allSettled(registrations.splice(0).reverse().map(async item => item.dispose()))
      }
      try {
        const options = parseOptions(ctx.options)
        const registry = options.registryDirectory ?? defaultRegistry()
        const text = (content: string, metadata: Record<string, unknown> = {}) => ({ content, metadata: { plugin: PLUGIN_ID, ...metadata } })

        // --- the attached Kakoune sessions -------------------------------------------------
        // The tools appear when a Kakoune session attaches for the first time, and then stay
        // (also when it ends), with descriptions that never change: a changing tool list would
        // throw away the model's prompt cache, so it changes at most once. Which sessions are
        // attached is looked up again when a tool is called.
        await mkdir(registry, { recursive: true, mode: 0o700 }).catch(() => {})
        let attached = await listAttached(registry)
        let attachedAt = Date.now()
        let offered = attached.length > 0
        const stopWatching = () => {
          clearInterval(timers.interval)
          clearTimeout(timers.debounce)
          watcher?.close()
          watcher = undefined
        }
        const refresh = async () => {
          if (stopped) return
          attached = await listAttached(registry)
          attachedAt = Date.now()
          if (!offered && attached.length) {
            offered = true
            stopWatching()
            await ctx.tool.reload().catch(error => warn("reload failed", error))
          }
        }
        const schedule = () => {
          clearTimeout(timers.debounce)
          timers.debounce = setTimeout(() => void refresh().catch(error => warn("refresh failed", error)), 150)
        }
        if (!offered) {
          // Until then: watch kakophony's registry, and look every few seconds in case a change is missed.
          try {
            watcher = watch(registry, () => schedule())
            watcher.on("error", () => { watcher?.close(); watcher = undefined })
            watcher.unref?.()
          } catch {}
          timers.interval = setInterval(schedule, 5_000)
          timers.interval.unref?.()
        }

        // --- the conversation a call belongs to ---------------------------------------------
        const sessions = new Map<string, { at: number; chain: string[]; directory: string }>()
        const sessionOf = async (sessionID: string) => {
          const cached = sessions.get(sessionID)
          if (cached && Date.now() - cached.at < 30_000) return cached
          const chain = [sessionID]
          let directory = ctx.location.directory as string
          let id: string | undefined = sessionID
          for (let depth = 0; id && depth < 6; depth++) {
            let info: { parentID?: string | null; location?: { directory?: string } }
            try { info = await ctx.session.get({ sessionID: id } as never) as never } catch { break }
            if (depth === 0 && info.location?.directory) directory = info.location.directory
            id = info.parentID ?? undefined
            if (id) chain.push(id)
          }
          const value = { at: Date.now(), chain, directory }
          sessions.set(sessionID, value)
          if (sessions.size > 200) sessions.delete(sessions.keys().next().value!)
          return value
        }

        /** Sends NAME to the Kakoune this call is for; once more after a refresh if that daemon went away. */
        const call = async (context: ToolContext, kakName: string | undefined, name: string, body: unknown) => {
          const conversation = await sessionOf(context.sessionID)
          // Which conversation each Kakoune talks to changes as the user switches: look again.
          if (Date.now() - attachedAt > 2000) await refresh()
          for (let attempt = 0; ; attempt++) {
            const choice = chooseKakoune(attached, { name: kakName, chain: conversation.chain, directory: conversation.directory })
            if (!choice.kak) {
              if (attempt === 0) { await refresh(); continue }
              throw new Error(choice.error)
            }
            try {
              return { kak: choice.kak, conversation, value: await request(choice.kak.socket, `/agent/${name}`, body, { signal: context.signal }) }
            } catch (error) {
              if (error instanceof DaemonError && error.status === 503 && attempt === 0) { await refresh(); continue }
              throw new Error(error instanceof Error ? error.message : String(error))
            }
          }
        }

        // --- permissions, as OpenCode's own tools ask them -----------------------------------
        const source = (context: ToolContext) => ({ type: "tool", messageID: context.messageID, id: context.id })
        const assert = (context: ToolContext, action: string, resources: string[], save: string[], metadata?: Record<string, unknown>) =>
          ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action, resources, save, ...(metadata && { metadata }), source: source(context) } as never)
        /** Native read/edit of FILES: paths inside the conversation's folder relative, others absolute after an external_directory check. */
        const assertFiles = async (context: ToolContext, directory: string, action: "read" | "edit", files: string[], metadata?: Record<string, unknown>) => {
          const unique = [...new Set(files)]
          const outside = unique.filter(file => !inside(directory, file))
          const folders = [...new Set(outside.map(file => `${dirname(file)}/*`))]
          if (folders.length) await assert(context, "external_directory", folders, folders)
          const resources = unique.map(file => shown(directory, file))
          await assert(context, action, resources, action === "edit" ? ["*"] : resources, metadata)
        }
        const absolute = (directory: string, file: string) => (bufferName(file) || isAbsolute(file) ? file : resolve(directory, file))

        // --- the tools ----------------------------------------------------------------------
        registrations.push(await ctx.tool.transform(editor => {
          if (!offered) return
          editor.add({
            name: "kak_state",
            description: "What the user sees in Kakoune (the editor they use with kakophony) right now: the window they work in (buffer, cursor, visible lines, selections with their text), other windows, and the open buffers with which ones have unsaved changes. Call it when the user says this, here, the selection, this file or this error, or asks about what they are looking at.",
            input: { type: "object", properties: { kak: KAK_ARG }, additionalProperties: false } as never,
            options: { codemode: false },
            execute: async (raw: unknown, context: ToolContext) => {
              const input = raw as { kak?: string }
              const { kak, conversation, value } = await call(context, input.kak, "state", { text: true })
              const state = value as KakState
              const withText = state.windows.filter(window => window.file && window.selections.some(selection => selection.text !== undefined)).map(window => window.file!)
              if (withText.length) await assertFiles(context, conversation.directory, "read", withText)
              const others = attached.filter(other => other.socket !== kak.socket).map(other => `${other.kakSession} (${other.cwd})`)
              return text(describeState(state, conversation.directory, conversation.chain, others), { kakSession: kak.kakSession })
            },
          })
          editor.add({
            name: "kak_read",
            description: "Read a buffer as it is in Kakoune, the user's unsaved changes included (the read tool shows the file on disk). file: a path (relative to the project) or a buffer name such as *scratch*; default: the buffer the user sees. offset/limit: lines (1-based; at most 2000 at a time).",
            input: {
              type: "object",
              properties: { file: STRING("Path or buffer name; default the buffer the user sees", 4096), offset: LINE("First line to read"), limit: LINE("How many lines"), kak: KAK_ARG },
              additionalProperties: false,
            } as never,
            options: { codemode: false },
            execute: async (raw: unknown, context: ToolContext) => {
              const input = raw as { file?: string; offset?: number; limit?: number; kak?: string }
              const conversation = await sessionOf(context.sessionID)
              let file = input.file ? absolute(conversation.directory, input.file) : undefined
              if (!file) {
                // The buffer the user sees: known only after asking Kakoune.
                const { value } = await call(context, input.kak, "state", { text: false })
                const focused = (value as KakState).windows.find(window => window.focused)
                if (!focused) throw new Error("Kakoune has no window open: name the file")
                file = focused.file ?? focused.buffer
              }
              if (!bufferName(file)) await assertFiles(context, conversation.directory, "read", [file])
              const { kak, value } = await call(context, input.kak, "read", { file, offset: input.offset, limit: input.limit })
              const read = value as { buffer: string; file: string | null; modified: boolean; lines: number; from: number; to: number; text: string }
              const label = read.file ? shown(conversation.directory, read.file) : read.buffer
              const rest = read.lines - read.to
              const more = rest > 0 ? `\n(${rest} more line${rest === 1 ? "" : "s"}: offset=${read.to + 1})` : ""
              return text(`Read ${label} from Kakoune (${read.modified ? "with unsaved changes" : "no unsaved changes"}), lines ${read.from}-${read.to} of ${read.lines}\n${read.text}${more}`,
                { kakSession: kak.kakSession, lines: read.lines, modified: read.modified })
            },
          })
          editor.add({
            name: "kak_edit",
            description: "Edit a file that is open in Kakoune, through Kakoune: exact-text replacements like the edit tool, matched against the buffer as the user has it (unsaved changes included). Applied as one step the user can undo with u; saved to disk when the buffer had no unsaved changes, otherwise left unsaved with the user's work. Use it for files open in Kakoune; for other files use the edit tool. Several replacements at once: edits.",
            input: {
              type: "object",
              properties: {
                file: STRING("The file to edit (relative to the project, or absolute); it must be open in Kakoune"),
                oldString: STRING("Exact text to replace, as it is in the buffer", 200_000),
                newString: STRING("The text to put instead", 200_000),
                replaceAll: { type: "boolean", description: "Replace every occurrence of oldString (otherwise it must occur exactly once)" },
                edits: {
                  type: "array", maxItems: 100, description: "Several replacements, applied together",
                  items: {
                    type: "object",
                    properties: { oldString: STRING("Exact text to replace", 200_000), newString: STRING("The text to put instead", 200_000), replaceAll: { type: "boolean" } },
                    required: ["oldString", "newString"], additionalProperties: false,
                  },
                },
                kak: KAK_ARG,
              },
              required: ["file"], additionalProperties: false,
            } as never,
            options: { codemode: false },
            execute: async (raw: unknown, context: ToolContext) => {
              const input = raw as { file: string; oldString?: string; newString?: string; replaceAll?: boolean; edits?: { oldString: string; newString: string; replaceAll?: boolean }[]; kak?: string }
              const edits = [
                ...(input.oldString !== undefined || input.newString !== undefined ? [{ oldString: input.oldString ?? "", newString: input.newString ?? "", replaceAll: input.replaceAll }] : []),
                ...(input.edits ?? []),
              ]
              if (!edits.length) throw new Error("give oldString and newString (or edits)")
              const conversation = await sessionOf(context.sessionID)
              const file = absolute(conversation.directory, input.file)
              const label = bufferName(file) ? file : shown(conversation.directory, file)
              const planned = await call(context, input.kak, "edit-plan", {
                file, label, edits: edits.map(edit => ({ oldText: edit.oldString, newText: edit.newString, replaceAll: edit.replaceAll === true })),
              })
              const plan = planned.value as { plan: string; file: string | null; patch: string; additions: number; deletions: number; replacements: number }
              const files = [{ file: label, patch: plan.patch, status: "modified", additions: plan.additions, deletions: plan.deletions }]
              if (bufferName(file) || !plan.file) await assert(context, "edit", [label], ["*"], { files })
              else await assertFiles(context, conversation.directory, "edit", [plan.file], { files })
              const applied = (await request(planned.kak.socket, "/agent/edit-apply", { plan: plan.plan }, { signal: context.signal }).catch(error => {
                throw new Error(error instanceof Error ? error.message : String(error))
              })) as { written: boolean; unsaved?: string; replacements: number; patch: string; additions: number; deletions: number }
              const count = `${applied.replacements} replacement${applied.replacements === 1 ? "" : "s"}`
              const saved = applied.written ? "and saved it" : `but did not save it: ${applied.unsaved ?? "it stays unsaved"}; the change is in Kakoune's buffer`
              return text(`Edited ${label} in Kakoune (${count}) ${saved}. The user can undo it with u.`, {
                kakSession: planned.kak.kakSession, written: applied.written,
                files: [{ file: label, patch: applied.patch, status: "modified", additions: applied.additions, deletions: applied.deletions }],
              })
            },
          })
          editor.add({
            name: "kak_open",
            description: "Show a file in the user's Kakoune window, at a line (and column), to point them at something. It does not read the file.",
            input: {
              type: "object",
              properties: { file: STRING("Path (relative to the project) or buffer name"), line: LINE("Line to show"), column: LINE("Column (characters) on that line"), kak: KAK_ARG },
              required: ["file"], additionalProperties: false,
            } as never,
            options: { codemode: false },
            execute: async (raw: unknown, context: ToolContext) => {
              const input = raw as { file: string; line?: number; column?: number; kak?: string }
              const conversation = await sessionOf(context.sessionID)
              const file = absolute(conversation.directory, input.file)
              await assert(context, "oc-kakoune.navigate", [bufferName(file) ? file : shown(conversation.directory, file)], ["*"])
              const { kak, value } = await call(context, input.kak, "open", { file, line: input.line, column: input.column })
              const opened = value as { window: string; buffer: string; line: number }
              return text(`Kakoune shows ${opened.buffer} at line ${opened.line} in window ${opened.window}.`, { kakSession: kak.kakSession })
            },
          })
          editor.add({
            name: "kak_select",
            description: "Select ranges in a Kakoune buffer to show the user what you mean. Lines from 1, columns in characters from 1, ends included; a range without columns covers whole lines. file: default the buffer the user sees (another file is opened first).",
            input: {
              type: "object",
              properties: {
                file: STRING("Path or buffer name; default the buffer the user sees"),
                ranges: {
                  type: "array", minItems: 1, maxItems: 200, description: "What to select",
                  items: {
                    type: "object",
                    properties: { line: LINE("First line"), column: LINE("First column (default: the line's start)"), endLine: LINE("Last line (default: line)"), endColumn: LINE("Last column (default: the last line's end)") },
                    required: ["line"], additionalProperties: false,
                  },
                },
                kak: KAK_ARG,
              },
              required: ["ranges"], additionalProperties: false,
            } as never,
            options: { codemode: false },
            execute: async (raw: unknown, context: ToolContext) => {
              const input = raw as { file?: string; ranges: { line: number; column?: number; endLine?: number; endColumn?: number }[]; kak?: string }
              const conversation = await sessionOf(context.sessionID)
              const file = input.file ? absolute(conversation.directory, input.file) : undefined
              await assert(context, "oc-kakoune.navigate", [file ? (bufferName(file) ? file : shown(conversation.directory, file)) : "*"], ["*"])
              const ranges = input.ranges.map(range => ({
                from: { line: range.line, ...(range.column && { column: range.column }) },
                ...(range.endLine || range.endColumn ? { to: { line: range.endLine ?? range.line, ...(range.endColumn && { column: range.endColumn }) } } : {}),
              }))
              const { kak, value } = await call(context, input.kak, "select", { ...(file && { file }), ranges })
              const done = value as { window: string; buffer: string; selections: number }
              return text(`Selected ${done.selections} range${done.selections === 1 ? "" : "s"} in ${done.buffer} in window ${done.window}.`, { kakSession: kak.kakSession })
            },
          })
          editor.add({
            name: "kak_notify",
            description: "Show the user a message in Kakoune: the status line, and an info box for longer text.",
            input: { type: "object", properties: { message: STRING("The message", 4000), kak: KAK_ARG }, required: ["message"], additionalProperties: false } as never,
            options: { codemode: false },
            execute: async (raw: unknown, context: ToolContext) => {
              const input = raw as { message: string; kak?: string }
              await assert(context, "oc-kakoune.notify", ["*"], ["*"])
              const { kak } = await call(context, input.kak, "notify", { message: input.message })
              return text("Shown in Kakoune.", { kakSession: kak.kakSession })
            },
          })
        }))
      } catch (error) {
        warn("disabled", error)
        await cleanup()
      }
      return cleanup
    },
  }) satisfies Plugin.Plugin
}

export default createPlugin()
