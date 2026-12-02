# oc-kakoune

Lets OpenCode agents work in [Kakoune](https://kakoune.org) next to you: see what you see (the
file, the cursor, your selection), read buffers with your unsaved changes, point at code, and
edit through Kakoune, as one step you can undo with `u`. It needs
[kakophony](https://github.com/p-w-rs/kakophony), which brings OpenCode into Kakoune (ask about
the selection, follow the conversation, answer permission requests) and runs the small daemon
this plugin talks to. macOS and Linux; the current OpenCode (2.4.3).

| Tool | What agents can do | Permission it asks |
|---|---|---|
| `kak_state` | See the window you work in: buffer, cursor, visible lines, selections with their text; the other windows; the open buffers and which have unsaved changes | `read` of the files whose selected text it shows |
| `kak_read` | Read a buffer as Kakoune has it, unsaved changes included (`read` shows the file on disk) | `read` (and `external_directory` outside the project) |
| `kak_edit` | Edit a file that is open in Kakoune: exact-text replacements like the `edit` tool, matched against your buffer; one undo step; saved only when the buffer had no unsaved changes (your work is never written behind your back) | `edit`, with the diff, exactly like OpenCode's own edits |
| `kak_open` | Show a file in your window, at a line | `oc-kakoune.navigate` |
| `kak_select` | Select ranges, to show you what they mean | `oc-kakoune.navigate` |
| `kak_notify` | Leave you a message in Kakoune | `oc-kakoune.notify` |

Reads and edits use OpenCode's own `read`, `edit` and `external_directory` permissions, so your
rules apply to them as to OpenCode's own tools (an agent that may not edit cannot edit through
Kakoune either). `oc-kakoune.navigate` and `oc-kakoune.notify` are allowed unless you add rules
for them. Nothing of OpenCode's own tools is changed.

The tools appear once a Kakoune session with kakophony has attached, and then stay: OpenCode's
list of tools changes at most once, so the model's prompt cache keeps working (when no Kakoune
runs, the tools say so). They find the right Kakoune by themselves: the one talking to this
conversation, else the one working in its folder, else the only one (agents can name one with
`kak` when several are open; `kak_state` names the others).

## Install

```sh
pixi exec git clone https://github.com/p-w-rs/oc-kakoune.git && cd oc-kakoune   # git from conda-forge
pixi run --locked install          # runs the tests, then installs a verified snapshot into your OpenCode config
```

`install-status`, `rollback` and `uninstall` work as in the other oc-* plugins. kakophony itself
is installed with its own `scripts/install.sh`; its Kakoune sessions attach by themselves.

## How it works

kakophony runs a daemon for each Kakoune session (Node, one per Kakoune server). It registers
itself in `$XDG_STATE_HOME/kakophony/opencode/` and answers on a Unix socket in a private (0700)
folder; this plugin watches that folder and sends requests to the socket. The daemon carries
them out with `kak -p`; text from agents reaches Kakoune only as data, never as commands. An
edit is planned first (the diff goes into the permission prompt), then applied: planned again on
the buffer as it is then, refused when the text it replaces changed meanwhile, and applied with
one `R` over all its ranges, so a single `u` undoes it. Changed lines get a mark in Kakoune's
gutter until the next question.

Option: `registryDirectory` (absolute), where kakophony's daemons register.

## Development

```sh
pixi run --locked test             # type check and unit tests (fake OpenCode host, fake daemons, installer)
```

The whole chain (OpenCode with a scripted model, this plugin, kakophony's daemon, a live Kakoune)
runs in kakophony's tests: `test/run.sh opencode` there, with this checkout next to it.

Layout: `plugin/index.ts` (the tools, choosing the Kakoune session, permissions),
`plugin/daemon.ts` (finding and calling kakophony's daemons), `scripts/install.mjs` (snapshot
install). UNLICENSED, like the other oc-* plugins.
