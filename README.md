<p align="center">
  <img src="docs/images/banner.png" alt="FoX Flow Downloader: save the pictures and videos of a Google Flow project" width="100%">
</p>

<p align="center">
  <a href="https://github.com/hirannalaka19/fox-flow-downloader/releases/latest"><img alt="Version" src="https://img.shields.io/github/manifest-json/v/hirannalaka19/fox-flow-downloader?filename=extension%2Fmanifest.json&label=version&color=ff8a2b"></a>
  <img alt="Manifest V3" src="https://img.shields.io/badge/manifest-v3-ff8a2b">
  <img alt="Chrome and Edge" src="https://img.shields.io/badge/browser-Chrome%20%7C%20Edge-3a3027">
  <img alt="No network requests" src="https://img.shields.io/badge/network%20requests-none-3a3027">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/hirannalaka19/fox-flow-downloader?color=3a3027"></a>
</p>

<p align="center">
  <b>Save the pictures and videos of a Google Flow project in one go: pictures at 1K, 2K, 4K or 8K, videos at 720p, 1080p or 4K, named by their Flow title, numbered in the order they were made, and never downloaded twice.</b>
</p>

---

FoX Flow Downloader is a small Chrome and Edge extension for people who make many pictures and
videos in [Google Flow](https://labs.google/flow), for example with Flow's **Agent**, and then need
all of them on their computer. Downloading 40 pictures at 2K and 6 videos at 1080p by hand means
about 180 clicks. FoX does
them for you, one at a time, through Flow's own **⋮ → Download → size** menu, exactly as you would.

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
    <td align="center" width="25%"><img src="docs/images/panel-ready.png" alt="After Check: 40 pictures and 6 videos found, Both chosen, 2K for pictures and 1080p for videos" width="100%"><br><sub><b>1. Check.</b> FoX finds every picture and video, previews the file names and greys out sizes your Flow does not offer.</sub></td>
    <td align="center" width="25%"><img src="docs/images/panel-videos.png" alt="Videos only: 6 videos at 1080p upscaled, 2 of 6 saved, waiting for Flow to deliver the third" width="100%"><br><sub><b>2. Videos.</b> Choose <b>Videos</b> and a size: 1080p is upscaled by Flow, then FoX downloads it.</sub></td>
    <td align="center" width="25%"><img src="docs/images/panel-running.png" alt="Both: 29 of 46 saved, waiting for a 1080p video" width="100%"><br><sub><b>3. Download.</b> Pictures and videos, one file at a time, with live progress and a log.</sub></td>
    <td align="center" width="25%"><img src="docs/images/panel-done.png" alt="Finished: 42 saved, 4 already saved before, in two folders" width="100%"><br><sub><b>4. Done.</b> One folder per size; files you already had were skipped.</sub></td>
  </tr>
</table>

## Features

- **Every picture and video of a project.** FoX scrolls through the whole project once, including
  the older ones Flow loads only when you reach the bottom, and tells you how many of each it found.
- **Pictures, videos or both.** Pictures at **1K, 2K, 4K or 8K**, videos at **720p, 1080p or 4K**.
  FoX reads Flow's own menu: a size marked **Original size** is the file exactly as Flow made it and
  downloads at once. Pictures made with **Nano Banana 3** are 2K originals, so 2K needs no upscale.
  A size marked **Upscaled** is made by Flow when you ask, and FoX paces those.
  Videos start at **1080p**: Flow upscales each one and FoX downloads it.
  FoX shows only the sizes your Flow offers.
- **Useful file names.** Each file is named after its Flow title (`Lighthouse at dawn over a calm sea.jpg`),
  or numbered and titled (`01 - Lighthouse at dawn over a calm sea.jpg`) in the order they were made.
  Pictures and videos are numbered separately. Two files with the same title never overwrite each other.
- **Never twice.** FoX remembers what it saved, per project and size. Run it again and only the
  missing files are downloaded. A file you deleted is downloaded again.
- **Continue into a folder you already have.** Point FoX at a folder that already holds some of the
  files: it skips the ones that are there and saves the rest into the same folder.
- **Careful with Flow.** Upscales are requested one every 45 seconds at most. If Flow stops delivering, FoX
  rests for 30 minutes on its own. If Flow reports unusual activity, a limit or a credits question,
  FoX stops at once.
- **Your other downloads stay yours.** FoX names only the pictures and videos Flow hands to the
  browser during a run. Every other download keeps its own name and place.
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
2. Press **Check this project.** FoX scrolls through the project once, counts the pictures and
   videos, and shows a few of the file names it will use.
3. Choose **Pictures**, **Videos** or **Both**, and a size for each.
4. Press **Download.** Files are saved to `Downloads/FoX Flow/<project name> <size>/`, so with
   **Both** you get one folder for the pictures and one for the videos.

> **Keep the Flow tab visible while FoX works.** Flow's menus only work in a tab you can see. If you
> minimize the browser or switch tabs, FoX pauses and goes on by itself when the tab is back. To keep
> working meanwhile, drag the Flow tab into a window of its own and leave it visible at the side of
> the screen. Don't click inside the Flow tab during a run.

## Options

| Option | What it does |
| --- | --- |
| **Pictures / Videos / Both** | What to download. A kind the project does not have is greyed out. |
| **File names** | **Flow's title** or **Number + title**. A file without a title gets a number. A title that appears twice gets `(2)`. Pictures and videos are numbered separately. |
| **Only the newest … files** | Leave empty for all. `40` downloads the 40 newest, still numbered by their place in the whole project. |
| **Skip files FoX already saved** | On by default. FoX keeps a list per project and size. Run it again and only the missing files are downloaded. |
| **I already have some: choose the folder** | Show FoX a folder that already holds some files. It skips those with the same name and downloads the rest. If the folder is inside Downloads, the rest is saved **into that same folder**. Elsewhere, the rest goes to FoX's own folder, because a browser lets an extension save only inside Downloads. |

## Sizes and Flow plans

| Size | What it is | Speed |
| --- | --- | --- |
| **1K** or **2K** picture marked **Original size** | The picture as Flow made it (Nano Banana 3 makes 2K). Free. | About 1 second each |
| **2K / 4K / 8K** picture marked **Upscaled** | Upscaled by Flow's servers when you ask. | One every 45 seconds (40 pictures ≈ 30 min) |
| **720p** video | The original video, as Flow made it. Free. | A few seconds each |
| **1080p / 4K** video | Upscaled by Flow's servers when you ask. | Flow may take several minutes per video; FoX waits up to 10 minutes (15 for 4K) |

Which sizes you can use depends on your Google AI plan, and Google changes this from time to
time. FoX reads Flow's own menu: a size that Flow switches off is greyed out in FoX too. If Flow
writes a credit price next to a size, FoX tells you the total and asks before it starts, and it
never presses a size that would cost more than you agreed to.

The 45 seconds are a careful choice, not a number published by Google: asking for 14 upscales in
4 minutes ended with Flow no longer delivering them.

## When something goes wrong

| What happens | What FoX does |
| --- | --- |
| A file does not arrive | Asks once more. A file that arrives late is still named and counted. A 1080p or 4K video gets up to 10–15 minutes before that. |
| Flow stops delivering upscaled files | Marks that file as failed and rests 30 minutes before the next request. **Do not wait** in the panel skips the rest. |
| Flow shows "unusual activity", a limit or a credits message | Stops at once. Nothing more is requested. |
| Flow asks a question (credits, upgrade) | Stops. FoX never answers such a question and never presses Upgrade or Buy. |
| The browser cannot save a file (disk full, cancelled by hand) | Marks that file as failed. Flow is not asked again for it. |
| The Flow tab is hidden | Waits, and goes on when the tab is in front again. |
| 3 files in a row fail | Stops. |
| You press **Stop**, or the browser restarts | Run it again: what is already saved is skipped. |

Every run writes a log in the panel (**Log → Copy**). After **Check**, the first log line describes
what FoX found on the Flow page. Please include it when you
[report a problem](https://github.com/hirannalaka19/fox-flow-downloader/issues/new/choose).

## Privacy and permissions

FoX makes **no network requests** of its own and collects nothing. It reads the Flow page only
when you press **Check** or **Download**, and it never changes Flow's page.

| Permission | Why FoX needs it |
| --- | --- |
| `downloads` | To give each picture and video its folder and name, and to see whether a saved file still exists. |
| `scripting` | To read the open Flow project and press its Download menu when you ask. |
| `storage` | To remember your settings, which files were saved, and the last log, in your browser. |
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
    Flow-->>Worker: pictures and videos: id, title, place
    loop one file at a time
        Worker->>Flow: ⋮ → Download → 2K (picture) or 1080p (video)
        Flow->>Browser: hands over the file (an upscaled video may take minutes)
        Browser->>Worker: which file is this? (claim.js)
        Worker-->>Browser: Downloads/FoX Flow/<project> <size>/<name>.jpg or .mp4
    end
    Worker-->>Panel: progress, log, result
```

- **`page/flow-page.js`** runs in the Flow tab only when needed. It finds pictures and videos by the
  media id Flow puts on each card, and presses Flow's menu with a real sequence of mouse events.
- **`background/claim.js`** decides which browser download is the file FoX just asked for, by the
  media id in Flow's file name when there is one, and otherwise by timing and type (a video file is
  never taken for a picture). It listens only during a run, so other extensions' downloads are
  never renamed.
- **`background/background.js`** runs the whole job: pacing, retries, rests, what is already saved,
  and the folder you chose.

## FAQ

**Does it work with pictures and videos made by Flow's Agent?**
Yes. FoX downloads every picture and video in the project, whoever made it.

**Why are my file names cut off?**
Flow gives each picture and video a short title, the first words of its prompt. FoX uses that title as it is.

**Why is 4K (or 8K, or 1080p) greyed out?**
Because Flow's own menu has it switched off for your account. FoX shows what Flow offers.

**Why is 1K greyed out?**
Pictures made with Nano Banana 3 are generated at 2K, so Flow's menu starts at 2K ("Original size").
Pick 2K: it downloads at once, without an upscale.

**My project has older pictures and Nano Banana 3 pictures. Does 2K work for both?**
Yes. FoX reads each picture's menu: the new ones download at once, the older ones (made at 1K) are
upscaled to 2K by Flow, one every 45 seconds.

**Why is a 1080p video so slow?**
Flow makes the bigger video only when you ask for it, and that can take minutes. FoX waits for it
and goes on with the next file afterwards. 720p is the video as Flow made it and comes at once.

**Can it save outside the Downloads folder?**
No. Browsers let an extension save only inside Downloads. Subfolders are fine.

**Does it also download uploaded reference pictures?**
Yes, they are pictures in the project too. Use **Only the newest …** to leave older ones out.

**Can it make GIFs?**
Not yet. Flow offers a 270p GIF for videos; FoX reads it but does not offer it.

**Can it generate pictures or videos too?**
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
  page/flow-page.js          runs in the Flow tab: finds pictures and videos, presses Flow's menu
  shared/naming.js           file names and matching (no browser needed)
  sidepanel/                 the panel
tests/                       run.sh, test pages, fake browser, real-Edge test
docs/images/                 screenshots for this page
```

Flow changes its page from time to time. If FoX stops finding the pictures, the videos or the menu, the log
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
