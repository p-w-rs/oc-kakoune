// The plugin against a fake OpenCode host and fake kakophony daemons (Unix sockets that answer
// like kakophony's lib/opencode/agent.mjs). The real daemon is tested in kakophony itself; the
// whole chain (OpenCode, this plugin, kakophony, Kakoune) in kakophony's test/run.sh.
import { after, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import plugin, { chooseKakoune, createPlugin, fence, parseOptions, PLUGIN_ID } from "./index.js"
import { type Attached, listAttached, parseEntry, request } from "./daemon.js"

const dirs: string[] = []
const servers: { close(): Promise<void> }[] = []
// Also what a failed test left open.
after(async () => {
  await Promise.allSettled(servers.map(server => server.close()))
  await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })))
})
const scratch = async () => { const dir = await mkdtemp(join(tmpdir(), "ock-")); dirs.push(dir); return dir }
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, timeout = 8000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting")
    await sleep(25)
  }
}
/** The pid of a process that has exited. */
const deadPid = () => new Promise<number>(resolve => { const child = spawn(process.execPath, ["-e", ""]); child.on("exit", () => resolve(child.pid!)) })

class Fail {
  constructor(readonly status: number, readonly message: string) {}
}

/** A daemon answering /agent/<name> with HANDLERS[name](body); every request is recorded. */
async function fakeDaemon(handlers: Record<string, (body: any) => unknown> = {}) {
  const socket = join(await scratch(), "sock")
  const calls: { path: string; body: any }[] = []
  const server = createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : {}
    calls.push({ path: req.url ?? "", body })
    const handler = handlers[(req.url ?? "").replace(/^\/agent\//, "")]
    const out = handler ? handler(body) : new Fail(404, "no such request")
    const [status, value] = out instanceof Fail ? [out.status, { error: out.message }] : [200, out]
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(value))
  })
  await new Promise<void>(resolve => server.listen(socket, resolve))
  // A fake daemon never keeps the test process alive (a failed test does not hang the file).
  server.unref()
  const handle = { socket, calls, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
  servers.push(handle)
  return handle
}

/** Registers a daemon the way kakophony does: a JSON file in the registry folder. */
async function register(registry: string, daemon: { socket: string }, entry: Partial<Attached> = {}) {
  await mkdir(registry, { recursive: true })
  const value = { kakSession: "kak", kakPid: process.pid, pid: process.pid, socket: daemon.socket, cwd: "/p", session: null, directory: null, updated: Date.now(), ...entry }
  const path = join(registry, `${value.kakSession}.json`)
  await writeFile(path, JSON.stringify(value))
  return path
}

type Sessions = Record<string, { parentID?: string; location: { directory: string } }>

async function host({ registry, project, sessions = {}, deny = [] }: { registry: string; project: string; sessions?: Sessions; deny?: string[] }) {
  const tools = new Map<string, any>(), hooks: Record<string, any[]> = {}
  const transforms: any[] = [], asserts: any[] = []
  const counts = { reloads: 0 }
  const rebuild = () => { tools.clear(); for (const transform of transforms) transform({ add: (tool: any) => tools.set(tool.name, tool) }) }
  const hook = async (name: string, callback: any) => { (hooks[name] ??= []).push(callback); return { dispose: async () => {} } }
  const ctx = {
    options: { registryDirectory: registry },
    location: { directory: project },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions[sessionID]
        if (!session) throw new Error(`no session ${sessionID}`)
        return session
      },
      hook: (name: string, callback: any) => hook(`session.${name}`, callback),
    },
    tool: {
      transform: async (callback: any) => { transforms.push(callback); rebuild(); return { dispose: async () => {} } },
      reload: async () => { counts.reloads++; rebuild() },
      hook: (name: string, callback: any) => hook(`tool.${name}`, callback),
    },
    permission: {
      assert: async (input: any) => {
        asserts.push(input)
        if (deny.includes(input.action)) throw new Error(`${input.action} was denied`)
      },
    },
  }
  const cleanup = await createPlugin().setup(ctx as unknown as Plugin.Context) as () => Promise<void>
  const context = (sessionID: string) => ({ sessionID, agent: "build", messageID: "msg_1", id: "call_1", signal: new AbortController().signal, progress: async () => {} })
  const run = (name: string, input: unknown, sessionID = "ses_a") => tools.get(name).execute(input, context(sessionID))
  return { tools, asserts, run, counts, hooks, cleanup }
}

const kak = (name: string, cwd: string, session: string | null = null): Attached =>
  ({ kakSession: name, kakPid: 1, pid: 1, socket: "/s", cwd, session, directory: session ? cwd : null, updated: 0 })

test("identity and options", () => {
  assert.equal(plugin.id, PLUGIN_ID)
  assert.deepEqual(parseOptions(undefined), {})
  assert.deepEqual(parseOptions({ registryDirectory: "/x" }), { registryDirectory: "/x" })
  assert.throws(() => parseOptions({ registryDirectory: "relative" }), /absolute/)
})

test("which Kakoune: the named one, this conversation's, the one in its folder, the only one", () => {
  const a = kak("a", "/p/app", "ses_1"), b = kak("b", "/p"), c = kak("c", "/q")
  assert.match(chooseKakoune([], {}).error!, /no Kakoune session is attached/)
  assert.deepEqual(chooseKakoune([a, b, c], { name: "c" }), { kak: c, why: "named" })
  assert.match(chooseKakoune([a, b], { name: "z" }).error!, /no Kakoune session named "z" is attached \(attached: a, b\)/)
  assert.deepEqual(chooseKakoune([a, b, c], { chain: ["ses_9", "ses_1"], directory: "/q" }), { kak: a, why: "bound" }, "a subagent's parent")
  assert.deepEqual(chooseKakoune([a, b, c], { directory: "/q" }), { kak: c, why: "folder" })
  assert.deepEqual(chooseKakoune([a, b, c], { directory: "/p/app/src" }), { kak: a, why: "folder" }, "the closest folder")
  assert.deepEqual(chooseKakoune([b, c], { directory: "/p/lib" }), { kak: b, why: "folder" })
  assert.deepEqual(chooseKakoune([c], { directory: "/elsewhere" }), { kak: c, why: "only" })
  assert.match(chooseKakoune([b, c], { directory: "/elsewhere" }).error!, /several Kakoune sessions .*\(b, c\)/)
})

test("fence: text the agent sees cannot close its own fence", () => {
  assert.equal(fence("a"), "```\na\n```")
  assert.equal(fence("x ``` y\n"), "````\nx ``` y\n````")
})

test("only live, reachable daemons count as attached, newest first", async () => {
  const registry = await scratch()
  const daemon = await fakeDaemon()
  await register(registry, daemon, { kakSession: "live", updated: 2 })
  await register(registry, daemon, { kakSession: "older", updated: 1 })
  await register(registry, daemon, { kakSession: "dead", pid: await deadPid() })
  await register(registry, { socket: join(registry, "no.sock") }, { kakSession: "nosocket" })
  await writeFile(join(registry, "junk.json"), "{ not json")
  assert.deepEqual((await listAttached(registry)).map(entry => entry.kakSession), ["live", "older"])
  assert.deepEqual(await listAttached(join(registry, "missing")), [])
  assert.equal(parseEntry({ kakSession: "x" }), undefined)
  await daemon.close()
})

test("request: the daemon's answer, its own error, or why it cannot be reached", async () => {
  const daemon = await fakeDaemon({ echo: body => ({ got: body }), refuse: () => new Fail(404, "x.txt is not open in Kakoune") })
  assert.deepEqual(await request(daemon.socket, "/agent/echo", { a: "ü" }), { got: { a: "ü" } })
  await assert.rejects(request(daemon.socket, "/agent/refuse", {}), (error: any) => error.status === 404 && /x\.txt is not open/.test(error.message))
  await assert.rejects(request(join(await scratch(), "none"), "/agent/echo", {}), (error: any) => error.status === 503)
  await daemon.close()
})

test("the tools appear when a Kakoune session first attaches, then stay the same (OpenCode's tool list changes once)", async () => {
  const registry = await scratch(), project = await scratch()
  const h = await host({ registry, project })
  assert.equal(h.tools.size, 0, "no Kakoune has attached yet")
  const daemon = await fakeDaemon()
  const entry = await register(registry, daemon, { kakSession: "work", cwd: project })
  await until(() => h.tools.size > 0)
  assert.deepEqual([...h.tools.keys()].sort(), ["kak_edit", "kak_notify", "kak_open", "kak_read", "kak_select", "kak_state"])
  assert.equal(h.counts.reloads, 1)
  const descriptions = JSON.stringify([...h.tools.values()].map(tool => [tool.description, tool.input]))
  assert.ok(!descriptions.includes(project), "descriptions do not change with the sessions attached")
  // Kakoune ends, another one starts: the tools stay as they are, nothing reloads.
  await rm(entry)
  await register(registry, daemon, { kakSession: "other", cwd: "/elsewhere" })
  await sleep(600)
  assert.equal(h.tools.size, 6)
  assert.equal(h.counts.reloads, 1)
  assert.deepEqual(Object.keys(h.hooks), [], "nothing is added to the conversation's context")
  await daemon.close()
  await h.cleanup()
})

test("with Kakoune attached before OpenCode starts, the tools are there from the start", async () => {
  const registry = await scratch(), project = await scratch()
  const daemon = await fakeDaemon()
  await register(registry, daemon, { kakSession: "work", cwd: project })
  const h = await host({ registry, project })
  assert.equal(h.tools.size, 6)
  assert.equal(h.counts.reloads, 0)
  await daemon.close()
  await h.cleanup()
})

const project = await scratch()
const file = join(project, "src", "a.rs")
const stateOf = (selectionText?: string) => ({
  kakSession: "work", cwd: project, conversation: { id: "ses_a", directory: project, title: "Fix" }, focused: "client0",
  windows: [{
    client: "client0", focused: true, buffer: "src/a.rs", file, modified: true, cursor: { line: 3, column: 5 }, visible: { from: 1, to: 40 },
    selections: [{ from: { line: 2, column: 1 }, to: { line: 3, column: 4 }, ...(selectionText !== undefined && { text: selectionText }) }],
  }],
  buffers: [{ name: "src/a.rs", file, modified: true }, { name: "*scratch*", file: null, modified: false }],
})
const sessions: Sessions = { ses_a: { location: { directory: project } }, ses_sub: { parentID: "ses_a", location: { directory: project } } }

async function attached(handlers: Record<string, (body: any) => unknown>, deny: string[] = []) {
  const registry = await scratch()
  const daemon = await fakeDaemon(handlers)
  await register(registry, daemon, { kakSession: "work", cwd: project, session: "ses_a", directory: project })
  const h = await host({ registry, project, sessions, deny })
  return { h, daemon, done: async () => { await h.cleanup(); await daemon.close() } }
}

test("kak_state: what the user sees, the selection's text after a read permission", async () => {
  const { h, daemon, done } = await attached({ state: () => stateOf("fn main() {\n    x") })
  const out = await h.run("kak_state", {})
  assert.match(out.content, /^Kakoune session "work" in .*, talking to this conversation\./)
  assert.match(out.content, /The user works in window client0: src\/a\.rs \(unsaved changes\), cursor at line 3 column 5, lines 1-40 visible\./)
  assert.match(out.content, /Selected \(line 2 column 1 to line 3 column 4\):\n```\nfn main\(\) \{\n    x\n```/)
  assert.match(out.content, /Open buffers: src\/a\.rs \(unsaved changes\), \*scratch\*\./)
  assert.deepEqual(h.asserts.map(item => [item.action, item.resources, item.source]), [["read", ["src/a.rs"], { type: "tool", messageID: "msg_1", id: "call_1" }]])
  assert.deepEqual(daemon.calls, [{ path: "/agent/state", body: { text: true } }])
  assert.equal(out.metadata.kakSession, "work")
  await done()
})

test("kak_state: a denied read keeps the selection's text from the agent", async () => {
  const { h, done } = await attached({ state: () => stateOf("secret") }, ["read"])
  await assert.rejects(h.run("kak_state", {}), /read was denied/)
  await done()
})

test("kak_read: the buffer as Kakoune has it; files need read permission, files elsewhere external_directory too", async () => {
  const { h, daemon, done } = await attached({
    state: () => stateOf(),
    read: body => ({ buffer: body.file.startsWith("*") ? body.file : "src/a.rs", file: body.file.startsWith("*") ? null : body.file, modified: true, lines: 3, from: 1, to: 2, text: "1: one\n2: two" }),
  })
  const out = await h.run("kak_read", { limit: 2 })
  assert.equal(out.content, "Read src/a.rs from Kakoune (with unsaved changes), lines 1-2 of 3\n1: one\n2: two\n(1 more line: offset=3)")
  assert.deepEqual(daemon.calls.map(call => [call.path, call.body]), [["/agent/state", { text: false }], ["/agent/read", { file, limit: 2 }]])
  assert.deepEqual(h.asserts.map(item => [item.action, item.resources, item.save]), [["read", ["src/a.rs"], ["src/a.rs"]]])

  h.asserts.length = 0
  await h.run("kak_read", { file: "/etc/hosts" })
  assert.deepEqual(h.asserts.map(item => [item.action, item.resources]), [["external_directory", ["/etc/*"]], ["read", ["/etc/hosts"]]])

  h.asserts.length = 0
  await h.run("kak_read", { file: "*scratch*" })
  assert.deepEqual(h.asserts, [], "a buffer without a file needs no file permission")
  await done()
})

test("kak_edit: planned, asked like the edit tool (with its diff), then applied", async () => {
  const patch = "Index: src/a.rs\n" + "=".repeat(67) + "\n--- src/a.rs\n+++ src/a.rs\n@@ -1,1 +1,1 @@\n-one\n+ONE\n"
  let written = true
  const { h, daemon, done } = await attached({
    "edit-plan": body => (body.edits[0].oldText === "missing" ? new Fail(409, "oldString was not found") : { plan: "p1", buffer: "src/a.rs", file: body.file, modified: false, replacements: 1, line: 1, patch, additions: 1, deletions: 1 }),
    "edit-apply": () => ({ applied: true, written, ...(!written && { unsaved: "the buffer had unsaved changes of the user" }), buffer: "src/a.rs", file, replacements: 1, line: 1, patch, additions: 1, deletions: 1 }),
  })
  const out = await h.run("kak_edit", { file: "src/a.rs", oldString: "one", newString: "ONE" })
  assert.equal(out.content, "Edited src/a.rs in Kakoune (1 replacement) and saved it. The user can undo it with u.")
  assert.deepEqual(out.metadata.files, [{ file: "src/a.rs", patch, status: "modified", additions: 1, deletions: 1 }])
  const [edit] = h.asserts
  assert.deepEqual([edit.action, edit.resources, edit.save, edit.agent, edit.sessionID], ["edit", ["src/a.rs"], ["*"], "build", "ses_a"])
  assert.equal(edit.metadata.files[0].patch, patch)
  assert.deepEqual(daemon.calls.map(call => [call.path, call.body]), [
    ["/agent/edit-plan", { file, label: "src/a.rs", edits: [{ oldText: "one", newText: "ONE", replaceAll: false }] }],
    ["/agent/edit-apply", { plan: "p1" }],
  ])

  written = false
  const kept = await h.run("kak_edit", { file: "src/a.rs", edits: [{ oldString: "one", newString: "ONE", replaceAll: true }] })
  assert.match(kept.content, /but did not save it: the buffer had unsaved changes of the user; the change is in Kakoune's buffer/)
  assert.equal(daemon.calls.at(-2)!.body.edits[0].replaceAll, true)

  await assert.rejects(h.run("kak_edit", { file: "src/a.rs", oldString: "missing", newString: "x" }), /oldString was not found/)
  await assert.rejects(h.run("kak_edit", { file: "src/a.rs" }), /give oldString and newString/)
  await done()
})

test("kak_edit: a rejected permission applies nothing", async () => {
  const { h, daemon, done } = await attached({
    "edit-plan": body => ({ plan: "p1", buffer: "src/a.rs", file: body.file, modified: false, replacements: 1, line: 1, patch: "", additions: 1, deletions: 1 }),
    "edit-apply": () => ({ applied: true }),
  }, ["edit"])
  await assert.rejects(h.run("kak_edit", { file: "src/a.rs", oldString: "one", newString: "ONE" }), /edit was denied/)
  assert.deepEqual(daemon.calls.map(call => call.path), ["/agent/edit-plan"])
  await done()
})

test("kak_open, kak_select, kak_notify: Kakoune's own permissions, and what reaches the daemon", async () => {
  const { h, daemon, done } = await attached({
    open: () => ({ window: "client0", buffer: "src/a.rs", line: 7 }),
    select: () => ({ window: "client0", buffer: "src/a.rs", selections: 2 }),
    notify: () => ({ shown: 1 }),
  })
  assert.equal((await h.run("kak_open", { file: "src/a.rs", line: 7 })).content, "Kakoune shows src/a.rs at line 7 in window client0.")
  assert.equal((await h.run("kak_select", { ranges: [{ line: 3 }, { line: 5, column: 2, endLine: 6, endColumn: 4 }] })).content, "Selected 2 ranges in src/a.rs in window client0.")
  assert.equal((await h.run("kak_notify", { message: "Done" })).content, "Shown in Kakoune.")
  assert.deepEqual(h.asserts.map(item => [item.action, item.resources]), [["oc-kakoune.navigate", ["src/a.rs"]], ["oc-kakoune.navigate", ["*"]], ["oc-kakoune.notify", ["*"]]])
  assert.deepEqual(daemon.calls.map(call => [call.path, call.body]), [
    ["/agent/open", { file, line: 7 }],
    ["/agent/select", { ranges: [{ from: { line: 3 } }, { from: { line: 5, column: 2 }, to: { line: 6, column: 4 } }] }],
    ["/agent/notify", { message: "Done" }],
  ])
  await done()
})

test("several Kakoune sessions: this conversation's is used, kak_state names the others, kak picks one", async () => {
  const registry = await scratch(), other = await scratch()
  const work = await fakeDaemon({ state: () => stateOf() })
  const second = await fakeDaemon({ state: () => ({ ...stateOf(), kakSession: "second", cwd: other, conversation: null }) })
  await register(registry, work, { kakSession: "work", cwd: project, session: "ses_a", directory: project })
  await register(registry, second, { kakSession: "second", cwd: other })
  const h = await host({ registry, project, sessions })
  const out = await h.run("kak_state", {}, "ses_sub")
  assert.match(out.content, /^Kakoune session "work" .*talking to the conversation that started this one\./, "a subagent uses its parent's Kakoune")
  assert.match(out.content, new RegExp(`Other Kakoune sessions: second \\(${other.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\) \\(name one with kak\\)\\.`))
  assert.match((await h.run("kak_state", { kak: "second" })).content, /^Kakoune session "second" in /)
  await assert.rejects(h.run("kak_state", { kak: "nope" }), /no Kakoune session named "nope" is attached \(attached: /)
  assert.equal(work.calls.length, 1)
  assert.equal(second.calls.length, 1)
  await h.cleanup()
  await work.close()
  await second.close()
})

test("a daemon that went away: the tools stay, and say no Kakoune is attached", async () => {
  const { h, daemon } = await attached({ state: () => stateOf() })
  await daemon.close()
  assert.equal(h.tools.size, 6)
  await assert.rejects(h.run("kak_state", {}), /no Kakoune session is attached/)
  await h.cleanup()
})
