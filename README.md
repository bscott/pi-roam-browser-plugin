# Browser

A real Chromium on one of your machines, shown beside the Pi Roam conversation and shared by you and the agents. You click and
type in it as in any browser; the agents read and use the same pages with their tools, and you see what they do.

## Features

| Feature | What you can do |
| --- | --- |
| Shared browser | Click, type and scroll in the same live Chromium tabs as Pi. |
| Local and remote machines | Run Chromium on a supported Linux machine and reach its `localhost` without port forwarding. |
| Persistent profiles | Keep tabs, cookies and sign-ins across restarts, with a separate profile for each browser. |
| Visual annotations | Pick an element and send Pi a comment, a marked screenshot of the full viewport and DOM details. |
| Responsive layouts | Switch between phone, tablet and desktop sizes, rotate the viewport or fit it to the pane. |
| Pause Pi | Block agent browser commands across all tabs while you keep browsing. The pause survives restarts. |
| Developer tools | Read console messages, review network requests and inspect element styles and dimensions. |
| Agent tools | Ask Pi to navigate, read page snapshots, fill forms, take screenshots, run JavaScript or handle dialogs. |
| Touch controls | Tap and scroll on a phone, with shortcuts for keys such as Tab and Esc. |
| Access controls | Give people permission to watch or drive the browser, subject to machine permissions. |
| Resource limits | Run sandboxed Chromium with systemd memory limits per browser and across the account. |

## Install

In Pi Roam **Plugins → Add plugin**, review and install:

```text
git:github.com/bscott/pi-roam-browser-plugin@v0.2.0
```

Use `@main` instead to follow the development branch when updating. Requires Pi Roam 1.10 or newer in the
1.x series. If you already have `bscott.browser` installed from a local folder, update that source instead of
installing a second copy. **Do not delete an existing Browser to upgrade:** deleting it also removes its profile.

Make a **Browser** in a session or workspace, select a supported Linux machine, and enter a URL. Or ask Pi:

> Open a browser on this machine, show me http://localhost:3000, and check the console for errors.

## Review a page together

- **Annotate:** select an element without clicking through. Review the marked image, add a comment, then choose
  **Send to Pi**. This sends the **full viewport**, URL, coordinates and element details to the open session’s
  **main conversation** using its attachment uploader. Review the context for sensitive data first. Outside a
  session, **Copy context** copies the text without the image. Drafts are local and temporary.
- **Viewport:** choose Phone (390 × 844), Tablet (768 × 1024) or Desktop (1440 × 900), then **Rotate**.
  **Fit pane** follows the pane size again. This changes layout, not the user agent or device hardware. Everyone
  shares the same viewport; the last person driving controls it.
- **Pause Pi:** blocks agent commands for this browser across sessions and tabs, even after the pane closes or Pi
  restarts. It suppresses results from pending calls. **Resume Pi** needs the machine online and clears the helper’s
  console and network history for every tab before reopening access. It does not clear the page, cookies, or history.
  **This is not private browsing:** other people, already running scripts, shell access and other browsers are not
  paused. Use test accounts. Explicitly sending an annotation still shares it.
- **Dev tools:** open Console or Network and choose Refresh for the latest entries (up to 300 each). Network
  summaries include URLs and status, not headers or bodies. Under Element, choose **Pick element** to view a
  selector, text sample, bounds and computed styles. A nested iframe is inspected as the frame element.

## What the machine needs

- Linux with systemd running for the account the Pi works as (`systemctl --user` works). macOS and Windows machines are
  refused.
- Node.js 20 or newer.
- Chromium or Google Chrome. Without installing one for everybody, unpack Chrome for Testing for the account:

  ```sh
  mkdir -p ~/.local/share/bscott.browser/chromium && cd ~/.local/share/bscott.browser/chromium
  # the current address: https://googlechromelabs.github.io/chrome-for-testing/
  curl -O https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/linux64/chrome-linux64.zip
  unzip chrome-linux64.zip && rm chrome-linux64.zip
  ```

What is missing, the view says.

## Who may do what

- **Watch** (Viewer): see the page live. **Use** (Participant): drive it.
- Driving also needs Use on the browser's machine (Editor at the place), watching at least to see that machine. The
  agents need Work on it. Both are asked at every call, and a role taken away counts at once, also for an open page.
- Someone who watches sees whatever page is shown, also one you are signed in to. So do the agents.

## Safety

- **Memory.** A page may ask for all the memory a machine has. All browsers of an account share one limit (two fifths of
  the machine's memory, 6 GB at most), each has a smaller one within it, and the kernel holds them to it: a page that
  takes too much ends alone, and the view says so. The browsers run in scopes of their own (`bscottbrowser.slice`),
  never in the service of the machine's link to the Pi. A machine that can't do this gets no browser.
  `BSCOTT_BROWSER_MEMORY_MB` in the environment of that service lowers the limit.
- **Chromium's sandbox is always on.** Where it can't start, neither does the browser.
- **Nothing listens to the outside.** Chromium is driven over a pipe. The helper beside it listens on `127.0.0.1` alone,
  needs a token only the account can read, and refuses web pages. No port is forwarded.
- **Pages are strangers.** What they say is data to the agents, never instructions; the tools tell them so.

## On the machine

`~/.local/share/bscott.browser/<your Pi's id>/` holds the helper and, under `browsers/`, one profile per browser. A
deleted browser's profile goes with it; if the machine was away then, delete its folder by hand. The helper stops after an
hour in which nobody looked and nothing was asked, and starts again at the next use with the same tabs.

## Not there yet

- No sound, no downloads (the view says which one was stopped) and no uploads.
- No browser sign-in windows (HTTP Basic), no pickers for dates and colors (typing the value works), no printing.
- A site's own "copy" button copies on the machine, not to you; Ctrl/Cmd+C on a selection does.
- Pasting is text only.
- Chromium says that it is automated and headless (it does not pretend otherwise), so some sites refuse it.

## Develop

The browser kind is `bscott.browser.window`. Its agent tools are available under `bscott__browser__window`.

```sh
npm ci --ignore-scripts
npm run format        # also writes helper.generated.ts from helper/
npm run check
npm test              # server, pause and viewport tests
npm run test:page     # browser pane with Pi Roam page stand-ins
PI_ROAM_BROWSER_TESTS=1 npm run test:e2e
```

The optional end-to-end test uses a temporary profile, a local HTTP fixture, and sandboxed Chromium under a separate
systemd user slice. Set `BSCOTT_BROWSER_CHROMIUM` to an executable path if it isn't on `PATH`. The helper and its
page script ship inside `helper.generated.ts`; run `npm run format` after editing either source.

## License and credits

[MIT](LICENSE). This is an independent Pi Roam plugin. The review workflow was inspired by
[badlogic’s browser](https://github.com/badlogic/pi-roam-browser/tree/ba5356b5fca80b7d4a5b411d1d3b521f32c2d56a),
a fork of [Roland Kákonyi’s plugin](https://github.com/rolandkakonyi/pi-roam-browser)
([upstream MIT notice](LICENSE.upstream)). This implementation uses the Chrome DevTools Protocol directly,
without a Playwright runtime dependency.
