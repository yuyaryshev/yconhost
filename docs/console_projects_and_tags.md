# Console folders, tags and inactivity TTL

The owner can create folders via **More → New folder…** or **Open folder or
project** for a mywins source. The explicit `yconsole_project_create({name})`
MCP tool (also available through LLM Entry) creates an empty manual folder
and returns its `FolderInfo`, including `id`, `name` and `type`. It trims the
name and rejects blank or existing names (case-insensitive), including the
built-in `Temp` and `Default`. It does not register or start consoles.

Agents must not call this tool without a direct instruction from the owner to
create the specific named folder. A general task, a missing folder, or a
Garden requirement is not permission. This instruction is a documented
caller policy, not proof of identity. The former `create_project` remains
unavailable. Folder settings over MCP cannot create, rename or recreate a
folder; editing an existing source entry remains a different operation.
The UI creation routes require same-origin browser request metadata and JSON.
This is a local interface boundary, not a new authentication system: a
program with unrestricted local HTTP access can forge browser headers.

## Creating consoles

`create_console`, `register_console`, `runtime_create_console`,
`POST /api/consoles` and `POST /api/runtime/consoles` all accept optional
`project`. Omit it, or send an empty/whitespace-only string, for the built-in
manual folder **Temp**. A nonempty name must resolve to an existing manual
folder after trimming, case-insensitively. An unknown name fails before
creating a slot or starting a process. No fallback and no implicit folder
registration. Null is not a string and is rejected. Existing folders and
slots are not migrated, renamed or removed.

Temp is always available on normal startup and cannot be closed or
repurposed through the folder UI. New Temp consoles are temporary;
`persistent:true` is rejected. `create_folder_entry` in Temp also produces
a temporary slot. Outside Temp, MCP shell tools still default to
`persistent:false` and accept explicit true; Runtime still requires an
explicit boolean. The UI's quick cmd and ordinary folder-shell shortcuts
continue to send `project:"Default"`.

**Garden:** the executor and the investigation launcher explicitly use
`project:"garden-<namespace>"`, `persistent:true` and a stable externalKey.
Before rolling this change out, those exact manual folders must exist for each
deployment namespace. The owner can create them in the UI or directly instruct
an agent to create each named folder; the deployment alone is not permission.
Do not omit project for Garden: Temp rejects persistence. Existing registered
slots stay in place.
A future restriction beyond Temp should be an owner-controlled policy on
pre-existing manual folders (allow persistence for dedicated Garden
folders); a global rejection or an allowlist based on a caller-supplied
`externalKey` would respectively break Garden or not provide authorization.

**Timeline and Lite:** the Timeline worker requests a temporary slot
without project. Lite and other one-off callers should also omit project;
explicit legacy `AGENTS_TEMP` still works where that folder already exists.

## Sliding TTL

The default TTL is four hours (`temporaryConsoles.ttlHours`, owner-configured).
Latest observed start, input, output or targeted access sets the clock.
Examples of targeted access: reading the console state, output or screen,
editing tags, or polling a particular Runtime run. Listing all consoles or
all Runtime runs does not keep them alive. Temporary consoles that keep receiving
activity can live indefinitely, but remain `persistent:false`. A single
action grants only a new inactivity window. No absolute-age cutoff or
special grace period for agents or children.

An unobserved, silent process can be stopped and its slot removed at TTL
even if it is still computing. PID existence/CPU activity are not a
heartbeat. ConsoleManager handles slots and local sessions; the durable
TerminalHost enforces the inactivity window independently when no HTTP
client is attached. Typically removal occurs at the next cleanup scan.
A global TTL of zero is the existing owner setting disabling the sweep.
These semantics do not require a terminal-host protocol change.

## Tags

Optional `tags: string[]` on the five creation/registration APIs above.
Omitted/legacy tags are `[]`. Trim each string, discard empty entries and
deduplicate exact matches in insertion order. Each tag is one line;
commas and internal spaces are allowed. No dictionary or tag count cap
beyond existing request/storage limits. Tags are metadata only, not
folders, permissions, source fields or leases.

- `list_consoles({project?,tag?})` and `GET /api/consoles?project=Temp&tag=FC`
  return `tags` on each record. The optional single tag combines with
  other filters; match after trim is exact and **case-sensitive**.
  Omitted or blank tag leaves all remaining results.
- `set_console_tags({id,tags})` and `PUT /api/consoles/:id/tags` with
  `{tags}` replace the entire list; returns `{tags}`. Use `[]` to clear.
  Only owned consoles are editable; source files are not changed.
- WebUI shows tags beside the console, offers a tag selector above the
  sidebar, and **Edit tags…** in the console row menu.
- LLM Entry proxy should pass optional project rather than supplying
  `Agents` or `AGENTS_TEMP`, accept/forward tags on creation, and apply
  the same single-tag filter before pagination. Compact list rows retain
  `tags:[]` where old YConsole returned no field. Do not translate a tag
  into a project name or retry unknown projects without the project.

## Verification

The LLM Entry proxy implements the same project and tag semantics in
`e110343` and `b6d3566`. Contracts were coordinated without editing the
Garden or LLM Entry worktrees. The YConsole test suite covers Temp policy,
the sliding TTL with a silent running process (including loss of the HTTP
connection), Timeline, Runtime, and tag persistence across restart.
Playwright verified tag editing, exact-case filtering and folder creation
through the same-origin UI, against an isolated build. Production port
4011 and its terminal host were not updated for this change.

The explicit creation tool passed the YConsole regression suite (268 passed,
3 opt-in tests skipped). LLM Entry commit `b944357` on `yconsole-project-create`
passed type checking and 25 focused tests, including its OAuth/OFF gate.
An isolated end-to-end check confirmed project creation, duplicate rejection,
and tagged idle console registration only after the project existed. The
proxy branch was handed to the LLM Entry maintainer for integration; neither
production service was changed during that verification.

## Production Rollout

2026-12-12, 14:48 MSK: after owner approval, deployed `55e6da4` to
`127.0.0.1:4011`. Only the existing PM2 HTTP app stopped and started (PID
41492 to 35716). Terminal host PID 25496 and all 24 live console PID/runId
pairs were unchanged, including the Symcode Lite and YStorage experiment.
Runtime had no active model runs at cutover. Settings, terminal/worker files
and PM2 recovery were not changed.

Health reported a connected terminal host, the new UI assets matched the
staged build, and MCP listed `yconsole_project_create` with the owner
instruction. A duplicate name was refused; no user-defined folder was
created. The built-in Temp appeared and existing folders were retained.
Garden was confirmed `legacy`; `garden-codexgarden-production` does not yet
exist and must be explicitly created before changing Garden's executor.
The LLM Entry maintainer received the rollout status; the proxy remains in
its integration branch and the production LLM Entry worker was not restarted.

Rollback files and pre/post inventories: `data/deploy-backups/console-policy-2026-12-12T11-47-58-643Z`.
Rollback covers HTTP/UI files only, not console or runtime state.
