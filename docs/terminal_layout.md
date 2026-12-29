# Terminal Width

Keep the terminal host's horizontal gutters as margins, not padding. FitAddon
calculates columns from the host's computed width and subtracts padding on xterm
itself, but not padding on its parent. With border-box sizing, the former 10px
host padding on each side made the rendered screen wider than the available area.

2026-10-31: captured all three physical displays and inspected the installed
yconhost app on the primary display. Reproduced a 9px horizontal overflow in
Chrome. Replaced only horizontal host padding with equivalent 10px margins;
text position, 320px sidebar, terminal height and all overflow rules are unchanged.
At the app's 1920x1014 content viewport, verified scrollWidth equals clientWidth,
including with Default expanded and the outer vertical scrollbar present.
Production build passed; Chrome reported no warnings/errors. The viewed session's
PID and native dimensions remained unchanged (test-tab input/resize forwarding
was blocked). No service restart is needed; reload the installed app to load the
rebuilt static stylesheet. Wider native screens/content can still scroll normally.

## Shared Header and Scrolling Body

The app uses a fixed common header, one scrollable body and an optional input dock.
The header contains the app controls, Cards filters, console name/path and console
actions, in that order. TerminalPane portals its controls into the header so that
the same component continues to own the cards/terminal state and actions.

At a given window width, switching consoles keeps the header height stable
(#86). Name and directory each occupy one line. Long paths truncate before
the PID, with the full path available on hover. The toolbar reserves action
rows by available width, including when the selected console has fewer actions.
The pinned text and recent tasks below it still size to their contents.
At 1920x1014 the short and long path cases both use a 62px header; previously
the PID wrapped onto a third line and increased the height to 86px.

The body contains the project sidebar and console contents in a two-column grid.
Both columns move with the same scroll offset; neither has a separate vertical
scroll container. Cards remain above the terminal. Project expansion and large
card histories increase this shared body's content height, not the document's.
The app shell is viewport-constrained, so there is no outer page scrollbar.

The collapsed input tab occupies its own 20px bottom row, centered under the
terminal column (full width on narrow screens). It never covers terminal output
or scrolls with the body. The row takes no space when the input panel is open
or unavailable. The expanded editor remains part of the terminal stage.

On narrow screens, the header controls wrap and the body columns stack, retaining
the same single scroll container. Modal dialogs remain outside the shell's
stacking context. Ordinary shell wheel handling, initial console selection and the
Scroll to terminal button all target the shared body; stopped consoles use their
command surface as the terminal destination too.

### Local input panel (2026-12-29, #70)

Interactive terminals have a collapsed tab at the bottom of the window.
The expanded 150 px panel keeps a separate draft per console in page memory.
Folder settings (2026-12-29, #80) store `inputPanelOpen` with the folder.
Existing folders without this setting and new folders default to open for
`codexes` and `AGENTS_TEMP` (case-insensitive), collapsed elsewhere.
All existing and new interactive slots inherit that value unless the user
explicitly expanded or collapsed their panel in this browser. That preference
is kept in localStorage by console ID. Unlocking alone is not an override.
Output-only PM2 views and Runtime agents retain their own input policies.

Enter inserts a line break. Ctrl+Enter or the send icon submits to the original
console. Codex messages use the checked text operation with
`waitForUserConfirmation:false`. Explicit slash/shell commands and other
terminals use raw input with a final Enter and bracketed paste when enabled.
Plain command shells process each line as a command. A rejected or uncertain
submission retains the text; inspect the terminal before any manual retry.

Opening the panel blocks direct web terminal input including paste and the
toolbar Ctrl+C, not wheel scrolling, the native window or server-side YTasks.
Double-click the lock to unlock this run for five minutes or relock early.
Switching consoles does not restart the deadline. Collapsing restores normal
input. Reopening or reloading starts locked.

Checked in Playwright on 4348 with an isolated YCodex profile and loopback
model and work fixtures. During a local draft, YTasksWork delivered its signal;
the session journal then recorded the multiline Ctrl+Enter message separately,
each exactly once. YCodex can hide its shortcuts while composing; the server
must include the final row when verifying session ID and status before Enter.
Also checked cmd.exe, lock expiry with accelerated browser time, tab switching,
reload, clipboard input, failed submission and layout at 1920, 1366 and 390 px.

### Mouse wheel after reconnect (2026-12-25)

Applications that request mouse tracking receive the wheel via xterm. ConPTY
enables modes 1003 and 1006 together, but the serialized screen restores only
1003. On a managed snapshot the client restores SGR encoding too, so xterm
emits text reports through the existing input channel, including after switching
consoles. No-button pointer movement is not submitted as user input. Alternate
screens without tracking retain xterm's normal wheel handling.

Shift+wheel scrolls the shared body over a TUI. Ordinary shells without mouse
tracking and read-only terminals scroll that body directly, without synthesizing
history keys. Verified with Playwright and an isolated yopenconsole process:
the old client delivered no wheel input after reattaching, the corrected client
delivered one Windows wheel record in each direction and no keys to a plain shell.

Deployed the client-only wheel fix on 4011 (`index-Dd7mmBnG.js`) over the
existing header fix, without changing HTTP or terminal-host. All 12 active
PID/runId pairs matched. Playwright observed SGR 64 and 65 from the live UI
with outgoing terminal input and resizing blocked. Previous index and inventories:
`data/deploy-backups/wheel-20261225-103609`.

### Verification, 2026-10-31

- Captured the physical displays and followed the common-header prototype shown
  in the image editor. Chrome checked 1920x1014, 1280x800 and 390x844 viewports,
  both themes and the Preferences modal above the new header/body.
- With 500 retained cards, only console-scroll was vertically scrollable; the
  document's scrollHeight equalled the viewport height and horizontal overflow
  was zero. Scrolling 200px moved both columns by exactly 200px while header top
  remained zero. Filtering/collapsing cards and jumping to the terminal worked.
- With all 82 codexes slots expanded and a running terminal, the shared body grew
  to fit the sidebar. A 240px wheel event over the terminal moved both columns
  240px, with no outer-page or nested sidebar scrollbar.
- All 52 tests and the production build passed. Chrome reported no warnings or
  errors. Test-tab input/resize forwarding was disabled; no commands were sent,
  settings saved, or service/console processes restarted. Reload the browser/PWA
  to activate the rebuilt UI.

## Sidebar Density and List Expansion

Touch mode is a browser-wide preference, enabled by default and stored under
yconhost-touch-mode in localStorage. Its checkbox sits immediately before Gather
errors; it also remains available for read-only PM2 views. It is not a console or
server setting and never changes process state.

Disabling Touch mode halves project headers from 42px to 21px (and halves the
inter-project gap). Console rows become 24px high, matching the search field;
sidebar action buttons shrink to fit. Enabling it restores the existing roomy
spacing. Console output, cards, dialogs and toolbar sizing are unchanged.

Large-project lists have a reversible end-of-list button: Show all switches to
Свернуть компактно while expanded. Collapsing clears the search and restores the
nine most recent launches; project collapse still resets expansion as before.

2026-11-23: live consoles (`starting`, `running`, `ready`) are always first in
each project's list, in their original source order. Compact mode never hides
live consoles, including when more than nine are running or timestamps are
missing. Recent stopped consoles fill any remaining places up to nine total
rows. Small and expanded lists also put live consoles first; stopped entries
retain source order there. Search still filters all slots, with live matches
first. Expanding/collapsing the list never changes which live entries are visible.

Verified 2026-11-23: six selector tests and production build/typecheck passed.
Browser checks with 20 fixture slots and 15 live consoles covered compact and
expanded lists, collapsing back, search, status transitions and desktop/mobile
viewports (1440x1000 and 390x844). Fixture HTTP/WebSocket data stayed inside the
test browser; no real sessions were created or changed. Client assets were
updated on 4011 without restarting HTTP, terminal host or user consoles.
Screenshots: `output/playwright/running-list-desktop.png` and
`output/playwright/running-list-mobile.png`.

Verification: all 53 tests and the production build passed. Chrome verified
Touch mode defaults on, false survives reload, and enabling restores 42px headers
and 40px rows. Compact measurements were 21px headers and 24px rows/search fields,
with full-width menu icons inside 20px buttons. The large list expanded from its
eight current recent slots to 82 and collapsed back without reloading; the reverse
button remained last in the list. Desktop and 390x844 views retained the shared
scroll layout without page or horizontal overflow. No browser warnings/errors,
service restarts or console commands; only static frontend assets were rebuilt.

## Card View Selector

The former Cards disclosure button is now Hide, one of four mutually exclusive
toggle buttons in the Card filters group: Hide, Errors, Warnings and Info.
Hide hides the card feed without clearing it or changing error gathering.
Selecting a severity reveals the feed again with the existing threshold behavior
(Errors only errors, Warnings warnings/errors, Info all). Only the selected mode
is highlighted and aria-pressed, including when Hide is selected.

Chrome verified the selector on retained history: Hide displayed no cards,
Errors displayed 14, Warnings displayed 47 (warnings/errors), and Info restored
all 500. Each mode had exactly one pressed button; gathering remained enabled.
The production build passed, with no browser warnings/errors or service restart.
