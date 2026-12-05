<p align="center">
  <img src="docs/images/banner.png" alt="FoX Flow Downloader: save every picture of a Google Flow project at 1K, 2K or 4K" width="100%">
</p>

<p align="center">
  <a href="https://github.com/hirannalaka19/fox-flow-downloader/releases/latest"><img alt="Version" src="https://img.shields.io/github/manifest-json/v/hirannalaka19/fox-flow-downloader?filename=extension%2Fmanifest.json&label=version&color=ff8a2b"></a>
  <img alt="Manifest V3" src="https://img.shields.io/badge/manifest-v3-ff8a2b">
  <img alt="Chrome and Edge" src="https://img.shields.io/badge/browser-Chrome%20%7C%20Edge-3a3027">
  <img alt="No network requests" src="https://img.shields.io/badge/network%20requests-none-3a3027">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/hirannalaka19/fox-flow-downloader?color=3a3027"></a>
</p>

<p align="center">
  <b>Save every picture of a Google Flow project in one go: 1K, 2K or 4K, named by its Flow title, numbered in the order it was made, and never downloaded twice.</b>
</p>

---

FoX Flow Downloader is a small Chrome and Edge extension for people who make many pictures in
[Google Flow](https://labs.google/flow), for example with Flow's **Agent**, and then need all of
them on their computer. Downloading 40 pictures at 2K by hand means 160 clicks. FoX does them for
you, one picture at a time, through Flow's own **⋮ → Download → size** menu, exactly as you would.

It only downloads. It does not write prompts, does not generate anything, sends nothing to any
server and needs no "debugging" bar.

## Contents

- [Screenshots](#screenshots)
- [Features](#features)
- [Install](#install)
- [How to use it](#how-to-use-it)
- [Options](#options)
- [Sizes and Flow plans](#sizes-and-flow-plans)
- [When something goes wrong](#when-something-goes-wrong)
- [Privacy and permissions](#privacy-and-permissions)
- [How it works](#how-it-works)
- [FAQ](#faq)
- [Development](#development)
- [Acknowledgements](#acknowledgements)
- [License and disclaimer](#license-and-disclaimer)

## Screenshots

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/images/panel-ready.png" alt="After Check: 40 pictures found, file names previewed, 2K chosen" width="100%"><br><sub><b>1. Check.</b> FoX finds every picture, previews the file names and greys out sizes your Flow does not offer.</sub></td>
    <td align="center" width="33%"><img src="docs/images/panel-running.png" alt="Downloading: 23 of 40 saved, waiting for the next file" width="100%"><br><sub><b>2. Download.</b> One picture at a time, with live progress and a log.</sub></td>
    <td align="center" width="33%"><img src="docs/images/panel-done.png" alt="Finished: 36 saved, 4 already saved before" width="100%"><br><sub><b>3. Done.</b> Pictures you already had were skipped.</sub></td>
  </tr>
</table>

## Features

- **Every picture of a project.** FoX scrolls through the whole project once, including the older
  pictures Flow loads only when you reach the bottom. Videos are left out.
- **1K, 2K or 4K.** 1K is the picture exactly as Flow made it. 2K and 4K are upscaled by Flow when
  you ask for them. FoX shows only the sizes your Flow offers.
- **Useful file names.** Each file is named after its Flow title (`Lighthouse at dawn over a calm sea.jpg`),
  or numbered and titled (`01 - Lighthouse at dawn over a calm sea.jpg`) in the order the pictures were
  made. Two pictures with the same title never overwrite each other.
- **Never twice.** FoX remembers what it saved, per project and size. Run it again and only the
  missing pictures are downloaded. A file you deleted is downloaded again.
- **Continue into a folder you already have.** Point FoX at a folder that already holds some of the
  pictures: it skips the ones that are there and saves the rest into the same folder.
- **Careful with Flow.** Upscales are requested one every 45 seconds. If Flow stops delivering, FoX
  rests for 30 minutes on its own. If Flow reports unusual activity, a limit or a credits question,
  FoX stops at once.
- **Your other downloads stay yours.** FoX names only the pictures a Flow page hands to the browser
  during a run. Every other download keeps its own name and place.
- **Private.** No servers, no analytics, no accounts. Everything stays in your browser.

## Install

FoX is not in the Chrome Web Store. You install it once from this page:

1. Download **`fox-flow-downloader-<version>.zip`** from the
   [latest release](https://github.com/hirannalaka19/fox-flow-downloader/releases/latest) and unzip it.
   *(Or clone this repository: the extension is the `extension` folder.)*
2. Open `chrome://extensions` (in Edge: `edge://extensions`) and switch on **Developer mode**.
3. Click **Load unpacked** and choose the unzipped `fox-flow-downloader` folder.
4. Pin FoX to the toolbar. A click on its icon opens the side panel.

**Updating:** replace the folder with the new one, press the reload ↻ button on FoX's card in
`chrome://extensions`, then refresh the Flow tab (F5).

## How to use it

1. Open your project in Google Flow and keep that tab in front.
2. Press **Check this project.** FoX scrolls through the project once, counts the pictures and shows
   a few of the file names it will use.
3. Pick a size: **1K**, **2K** or **4K**.
4. Press **Download.** Files are saved to `Downloads/FoX Flow/<project name> <size>/`.

> **Keep the Flow tab visible while FoX works.** Flow's menus only work in a tab you can see. If you
> minimize the browser or switch tabs, FoX pauses and goes on by itself when the tab is back. To keep
> working meanwhile, drag the Flow tab into a window of its own and leave it visible at the side of
> the screen. Don't click inside the Flow tab during a run.

## Options

| Option | What it does |
| --- | --- |
| **File names** | **Flow's title** or **Number + title**. A picture without a title gets a number. A title that appears twice gets `(2)`. |
| **Only the newest … pictures** | Leave empty for all. `40` downloads the 40 newest pictures, still numbered by their place in the whole project. |
| **Skip pictures FoX already saved** | On by default. FoX keeps a list per project and size. Run it again and only the missing pictures are downloaded. |
| **I already have some: choose the folder** | Show FoX a folder that already holds some pictures. It skips those with the same name and downloads the rest. If the folder is inside Downloads, the rest is saved **into that same folder**. Elsewhere, the rest goes to FoX's own folder, because a browser lets an extension save only inside Downloads. |

## Sizes and Flow plans

| Size | What it is | Speed |
| --- | --- | --- |
| **1K** | The original picture, as Flow made it. Free. | About 1 second each |
| **2K** | Upscaled by Flow's servers when you ask. | One every 45 seconds (40 pictures ≈ 30 min) |
| **4K** | Upscaled by Flow's servers when you ask. | One every 45 seconds |

Which sizes you can use depends on your Google AI plan, and Google changes this from time to
time. FoX reads Flow's own menu: a size that Flow switches off is greyed out in FoX too. If Flow
writes a credit price next to a size, FoX tells you the total and asks before it starts, and it
never presses a size that would cost more than you agreed to.

The 45 seconds are a careful choice, not a number published by Google: asking for 14 upscales in
4 minutes ended with Flow no longer delivering them.

## When something goes wrong

| What happens | What FoX does |
| --- | --- |
| A file does not arrive | Asks once more. A file that arrives late is still named and counted. |
| Flow stops delivering 2K / 4K files | Marks that picture as failed and rests 30 minutes before the next request. **Do not wait** in the panel skips the rest. |
| Flow shows "unusual activity", a limit or a credits message | Stops at once. Nothing more is requested. |
| Flow asks a question (credits, upgrade) | Stops. FoX never answers such a question and never presses Upgrade or Buy. |
| The browser cannot save a file (disk full, cancelled by hand) | Marks that picture as failed. Flow is not asked again for it. |
| The Flow tab is hidden | Waits, and goes on when the tab is in front again. |
| 3 pictures in a row fail | Stops. |
| You press **Stop**, or the browser restarts | Run it again: what is already saved is skipped. |

Every run writes a log in the panel (**Log → Copy**). After **Check**, the first log line describes
what FoX found on the Flow page. Please include it when you
[report a problem](https://github.com/hirannalaka19/fox-flow-downloader/issues/new/choose).

## Privacy and permissions

FoX makes **no network requests** of its own and collects nothing. It reads the Flow page only
when you press **Check** or **Download**, and it never changes Flow's page.

| Permission | Why FoX needs it |
| --- | --- |
| `downloads` | To give each picture its folder and name, and to see whether a saved file still exists. |
| `scripting` | To read the open Flow project and press its Download menu when you ask. |
| `storage` | To remember your settings, which pictures were saved, and the last log, in your browser. |
| `sidePanel` | To show the panel. |
| `power` | To keep the computer awake during a long run. |
| Access to `flow.google.com`, `labs.google` | The only sites FoX works on. |

## How it works

```mermaid
sequenceDiagram
    actor You
    participant Panel as Side panel
    participant Worker as Service worker
    participant Flow as Flow tab
    participant Browser as Browser downloads
    You->>Panel: Check / Download
    Panel->>Worker: start (size, names, options)
    Worker->>Flow: read the project (flow-page.js)
    Flow-->>Worker: pictures: id, title, place
    loop one picture at a time
        Worker->>Flow: ⋮ → Download → 2K
        Flow->>Browser: hands over the picture
        Browser->>Worker: which file is this? (claim.js)
        Worker-->>Browser: Downloads/FoX Flow/<project> 2K/<name>.jpg
    end
    Worker-->>Panel: progress, log, result
```

- **`page/flow-page.js`** runs in the Flow tab only when needed. It finds the pictures by the media id
  Flow puts on each one, and presses Flow's menu with a real sequence of mouse events.
- **`background/claim.js`** decides which browser download is the picture FoX just asked for, by the
  media id in Flow's file name when there is one, and otherwise by timing. It listens only during a
  run, so other extensions' downloads are never renamed.
- **`background/background.js`** runs the whole job: pacing, retries, rests, what is already saved,
  and the folder you chose.

## FAQ

**Does it work with pictures made by Flow's Agent?**
Yes. FoX downloads every picture in the project, whoever made it.

**Why are my file names cut off?**
Flow gives each picture a short title, the first words of its prompt. FoX uses that title as it is.

**Why is 4K (or 2K) greyed out?**
Because Flow's own menu has it switched off for your account. FoX shows what Flow offers.

**Can it save outside the Downloads folder?**
No. Browsers let an extension save only inside Downloads. Subfolders are fine.

**Does it also download uploaded reference pictures?**
Yes, they are pictures in the project too. Use **Only the newest …** to leave older ones out.

**Can it generate images too?**
No. Versions 1.x did; since 2.0 FoX only downloads. See the [changelog](CHANGELOG.md).

## Development

There is no build step: the `extension` folder is the extension. The tests run the real extension
code against a fake Flow page and a fake browser in headless Chrome, plus one test in the real
Microsoft Edge with real downloads.

```bash
bash tests/run.sh          # naming, page, engine and panel tests (needs Google Chrome)
bash tests/run.sh --edge   # also the real-browser test (needs Microsoft Edge and Python 3)
```

```
extension/
  manifest.json
  background/background.js   the run: check, pace, retries, rests, what is already saved
  background/claim.js        which browser download is ours, and its name
  page/flow-page.js          runs in the Flow tab: finds the pictures, presses Flow's menu
  shared/naming.js           file names and matching (no browser needed)
  sidepanel/                 the panel
tests/                       run.sh, test pages, fake browser, real-Edge test
docs/images/                 screenshots for this page
```

Flow changes its page from time to time. If FoX stops finding the pictures or the menu, the log
line after **Check** shows what it saw; please open an issue with it.

## Acknowledgements

How Flow's page is built and how its download menu behaves was learned by reading three published
tools: *Bulk Downloader for Google Flow*, *AutoQueue for Google Flow* and
[kankanmeli/Flow-Bulk-Downloader](https://github.com/kankanmeli/Flow-Bulk-Downloader).
No code was copied.

## License and disclaimer

[MIT](LICENSE) © Hiran Nalaka

Google Flow is a trademark of Google LLC. FoX Flow Downloader is an independent tool and is not
made by, endorsed by, or affiliated with Google. Use it in line with Google's terms for Flow.
