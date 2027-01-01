# Look

A window for Pi Roam shaped after Google Antigravity (plugin `work.look`): the list and the heads of the panes lie on one
dark ground, content lies on rounded cards, and the message box holds the model, the location and the context itself.
The font is Google Sans, with Vietnamese.

![A session with a file beside it, in the theme Sunset Flight](docs/session.webp)

It has no colours of its own. Those come from Pi's theme, or from `work.theme`, which also reads Antigravity's own theme
folders: copy one from `~/.gemini/config/plugins/` to `~/.pi/roam-themes/` and apply it in your settings.

## What it changes

| Part | How |
| --- | --- |
| Projects above sessions, each under a heading | `rail.tsx`: Pi Roam's own section, drawn over two models |
| The session's name on its tab | `session-tab.tsx` |
| Live inline step checklists (`update_steps`) | `worker.ts` + `steps-card.tsx`: direct main-conversation tool updating a single inline card in place |
| Hover-revealed message actions & Undo to this point | `undo-overlay.tsx`, `undo-composer.tsx`, `undo-service.ts`, `undo-hook.ts`: hover/focus/tap bar (`time · Copy · Undo`), rewind with composer prefill, local file checkpoints with conflict detection, and one-click Redo |
| Everything else | `look.css`: tokens first, then `data-*` names |

A phone, a touch screen, a pane under 28rem and a failed change of the location keep Pi Roam's row below the message box.

The model and the figures stay after Send in the document, as in Pi Roam, so Tab reaches them last. Beside a small list
the head has only the session's name, not its project and state.

## What it leaves out

- Antigravity's permission mode, thumbs and Automations row: Pi Roam has nothing behind them.
- One row at the top of the desktop app. Pi Roam gives the app a bar of its own, and a plugin can only go round that with
  unofficial parts, so the tabs stand in a second row there. A browser has one row.

![The same with the bar of the desktop app, drawn by WebKit in a test window](docs/desktop-app.webp)

Don't run it together with `svx.look`: both replace the same parts.

## When Pi Roam updates

`data-*` names and the built-in list and tab (`built-in.ts`) are not promised by Pi Roam. Run the tests:
`test/names.test.ts` names each token and each `data-*` name that is gone, the type check each component.

## Install

Needs Pi Roam 1.12 or newer, and it asks for `pi.coding`, `pi.harness`, `pi.layout` and `pi.transcript`.

From the shell, on the running Pi:

```sh
git clone https://github.com/heyhuynhgiabuu/pi-roam-look
pi-roam plugin install pi-roam-look
```

Or on the Plugins page, add `pi-roam-look` as a source.

## Develop

```sh
PI_ROAM_BROWSER_TESTS=1 npm test
```

To go back, turn **Look** off on the Plugins page and reload.
