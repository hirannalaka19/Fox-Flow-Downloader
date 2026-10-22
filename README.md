# FoX Google Flow Easy

A private, rebranded and restructured build of the *ViralDNA Auto Flow* Chrome
extension. It batch-automates Google Flow **image** generation: queue a list of
prompts, optionally attach reference images, and let every result download itself.

Video generation has been removed — this build produces images only.

**You name the files yourself.** Put a label in front of a `||` separator and
each downloaded image takes that name:

```
1.1 || A press conference in a wood-panelled Pentagon briefing room...
1.2 || An engineering cutaway model of a crewed orbital laboratory...
2.1 || A single sheet of typed technical requirement text...
```

gives you `1.1.jpg`, `1.2.jpg`, `2.1.jpg`. Only the text after `||` reaches Flow.

---

## Install

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked**
4. Select the **`extension`** folder inside this project

Pin it to the toolbar. Clicking the icon opens the side panel.

> Loading unpacked assigns a new extension ID each time the folder moves.
> Keep the folder where it is and the ID — and your saved settings — stay put.

> **After updating (1.8.0, 1.9.0), press the reload ↻ icon on the extension's card,**
> then refresh the Flow tab. 1.8.0 asks for the `debugger` permission (see *Trusted
> input* below) and 1.9.0 for `power` (it keeps the screen on during a run, see *Human
> pace*); neither is active until the extension is reloaded.

### Microsoft Edge

FoX runs in Edge as well (tested on Edge 154: the extension loads, its service worker
starts, and trusted typing, clicks and the reference upload all pass the same tests as
in Chrome).

1. Open `edge://extensions`
2. Turn on **Developer mode** (left-hand panel)
3. Click **Load unpacked** and select the same **`extension`** folder

Pin it with the puzzle-piece menu. Differences from Chrome:

- The side panel stays open on every tab once opened. Edge does not bring a per-tab
  panel back when you return to its tab, so FoX uses Edge's global panel instead.
- During a run Edge shows the same "started debugging this browser" bar. Leave it.
- If **Settings → Downloads → "Ask me what to do with each download"** is on, Edge can
  ask about every 2K/4K file FoX saves through Flow's menu. Turn it off for unattended runs.
- Chrome and Edge keep separate settings, Library and logs; set FoX up in the one you use.

## Use

1. Open a Google Flow project (`labs.google` / `flow.google.com`) — preferably a
   fresh, empty one.
2. Open the side panel. It should say **Google Flow connected**.
3. Under **SETUP**, pick model, aspect ratio and how many images per prompt.
4. Paste your prompts into **PROMPT LIST**, one per line.
5. Turn on the **DOWNLOAD** switch and pick a resolution (1K is the gentlest on Flow).
6. Under **TIMING**, leave **PACE** on **Steady**. The panel tells you how long your list
   will take before you start.
7. Press **Start Flow**, and keep the Flow tab visible on screen while it runs.

While it runs, the **PROGRESS** card shows how long the run has taken, how much
is left, and roughly when it will finish. After the last prompt is sent it says
**Finishing up** while it checks that every image was generated and downloaded,
retrying whatever is missing; only then does it say **Completed** and stop the
clock.

Files land in your Downloads folder under `FoX-YYYYMMDD-HHMMSS/`.

### File naming

**With a label** — the label is the filename. If you ask Flow for more than one
image per prompt, the extras take a letter:

| Images per prompt | Files produced |
|---|---|
| 1 | `1.1`, `1.2`, `1.3`, `2.1` … (exactly your labels) |
| 3 | `1.1`, `1.1a`, `1.1b`, `1.2`, `1.2a`, `1.2b` … |

**Without a label** — lines with no `||` fall back to position numbering,
`<line number>.<image number>`: `1.1`, `2.1`, `3.1` at x1, or `1.1`, `1.2`,
`2.1`, `2.2` at x2. You can mix labelled and unlabelled lines freely.

The **PROMPT LIST** card previews exactly which files the current queue will
produce, and warns you if two lines share a label.

**Label rules**
- A label is one short token with no spaces — `1.1`, `2.14`, `shot_03` all work.
- Characters Windows forbids in filenames (`/ : * ? " < > |`) are stripped.
- A `||` that appears mid-sentence in a prompt is left alone; the line is sent
  whole. Only a short, space-free token in front of the separator counts.
- A line that is just `1.4 ||` with nothing after it is skipped, not sent.

### Model

**SETUP → MODEL** lists Flow's image models as of October 2026: **Nano Banana 2.1** (the
default), **Nano Banana 2 Lite** and **Nano Banana Pro**. FoX picks the model in Flow by
its exact name. If an older name is chosen (for example "Nano Banana 2"), it goes to that
model's newer version ("2.1"), never to a different variant such as "2 Lite". If the model
is not in Flow's list at all, Flow keeps its current model and the log says so; the log
also names the model that was picked at the start of each run.

### Image size per prompt

Put a size in square brackets in front of `||` to make that prompt in a different size
from the one chosen in **SETUP**:

```
1.1 || A wide view of a city at night           <- the SETUP size
1.2 [9:16] || A man standing in a doorway       <- tall
1.3 [1:1] || A logo on a white background       <- square
[3:4] A street market in the rain               <- no name, still 3:4
```

The sizes are the same five as in SETUP: `16:9`, `4:3`, `1:1`, `3:4`, `9:16`. FoX changes
Flow's size setting only when the next prompt needs a different one, checks that Flow
really switched, and writes `Size 9:16 from #1.2 on` in the log. If Flow's setting cannot
be found or does not change, the log says `Could not set the size …` and that prompt is
sent in the current size; the run goes on. The first time that happens in a run, the log
also gets one `SIZE closed: …` / `SIZE open: …` / `SIZE picked: …` line listing the buttons
in the lower half of Flow's page (how far FoX got, then each button's label), so a future
Flow change can be fixed without guessing. A list without any size tag never touches the
setting. A `[9:16]` inside the prompt text itself (after `||`) is left alone. Repairs at the
end of a run use the size of their own prompt.

> Note: labels are used exactly as you write them, with no zero-padding.
> Windows Explorer sorts text before numbers, so `1.10` lists right after `1.1`
> rather than after `1.9`. Sorting by **Date** keeps them in true order — or
> write `1.01`, `1.02` in your script if you want name-sorting to match.

---

## What changed from the original

### Naming
`background.js` produced `0001`, `0001b`, `0001c`. It now takes the name from
the prompt line's own label, falling back to position numbering when there is
none. The panel parses each line into `{label, text}` and sends both to the
engine; the surrounding logic that decides *which* prompt and *which* output a
file belongs to is untouched.

### Images only
Video generation is gone: the Image/Video type switch, the video duration field,
the video resolution row, and the whole Photo→Video tab. `genMode` is now fixed
at `IMAGE`. A session that had the Photo→Video tab open falls back to the main
tab instead of showing an empty panel.

The engine's video code paths were left in place rather than cut out of a
5,000-line file — nothing in the interface can reach them any more, and leaving
them alone means no risk to the image pipeline that shares that code.

### Fixed: downloads keeping their original name
Renaming only happened when the download URL literally contained `labs.google`.
But Flow serves the media file from a Google CDN (`googleusercontent.com` and
friends) and Chrome strips the referrer on a download the page starts, so that
test failed for everything that goes through Flow's built-in ⋮ download menu —
which is every 2K and 4K image. Those files kept their original Flow name and
landed in the plain Downloads folder instead of the run folder. Only 1K images
worked, because they take a different code path that passes the filename
straight to `chrome.downloads.download()`.

Detection now parses the actual hostname — including the origin inside a `blob:`
URL — and matches Google's media hosts. Unrelated downloads are still left
alone: a suffix like `evilgoogle.com` does not match, and any download from a
non-Google host is untouched. Each decision is logged to the service-worker
console as `[FoX][DL] adlandırıldı → 1.1.jpg | host: ...`.

### Removed
Everything tying the extension to its original vendor:

- Google sign-in and the Supabase project behind it. **The original required a
  sign-in before Start would work at all**; it could never have worked in a copy,
  because the OAuth redirect is bound to the original extension's ID. That gate
  is gone — there is no account and no login.
- Stripe upgrade link and the 20-per-day free limit.
- The "rate us on the Web Store" card, which pointed at the original listing.
- The cross-promo cards for the vendor's other extension and their website.
- The `popup/` folder — dead code; the manifest never referenced it.
- The `identity` permission, which existed only for the sign-in.

The extension now makes **no network requests of its own**.

### Wait time (the "Fast" pace)

With **PACE** set to **Fast**, FoX works the old way: **WAIT TIME** is the *floor*, and
before every prompt the engine picks a fresh random value between it and ten seconds
later, so the panel shows `5` and `random 5-15 s` underneath. The spread is a fixed ten
seconds (`INTERVAL_SPREAD`, defined in both `background.js` and `sidepanel.js`), so raising
the box to 30 gives 30-40 s. The first prompt of a run goes after 1 second.

A wait time only spaces prompts out; it puts no ceiling on how much FoX asks of Flow in an
hour. That is what **Steady** and **Careful** add — see *Human pace* below. Fast is the
pace that got generations refused on 2026-10-05 and is not recommended.

### Trusted input — clicks and typing Flow accepts (1.8.0)

Around 24 September 2026 Flow changed its page and runs stalled before the first
prompt was sent. The log showed `start` and then nothing: the engine was waiting,
three minutes per attempt and eight attempts per prompt, for a send button it no
longer recognised. Flow now lives at `flow.google.com`, its prompt editor is a
`div[role="textbox"]`, and it can ignore the synthetic clicks FoX used to send.

FoX now drives the composer the way *Auto Flow* 3.4.8 does, through Chrome's
debugger interface (`chrome.debugger`), which delivers input the page sees as a real
user's (`isTrusted`):

1. The page is only **searched** — editor, send button, Agent pill — and positions
   come back to the engine. Nothing is clicked from inside the page.
2. The prompt is **typed**: the editor is focused and its contents selected, then the
   text is inserted as real keyboard input, replacing whatever was left in the box.
3. It is **sent with Enter**, Auto Flow's main path. Only if Flow shows no sign of
   taking it (box cleared, button disabled, progress tile, Stop button) is the send
   button pressed. Each step checks first that the prompt has not already gone, so a
   prompt is never submitted twice.
4. **Agent Mode** is switched off before the run, using the same trusted input.

The button press uses Auto Flow's method, a real mouse click a quarter of the way
across the button, **only at 100% zoom**. FoX zooms the tab to 33% while
downloading, and there a mis-scaled click could hit something in the gallery. At any
other zoom FoX focuses the button and presses Space instead, which produces the same
trusted click without using coordinates.

If none of that works, the old synthetic methods still run as a fallback. When the
page cannot be read, the log gets a `COMPOSER …` line listing the editor and the
buttons around it, so a future Flow change can be diagnosed from the log alone.

While a run is active Chrome shows a bar saying **"FoX Google Flow Easy started
debugging this browser"**. That is expected, and it goes away when the run finishes
or is stopped. Pressing **Cancel** on it switches trusted input off for that run and
FoX falls back to the old methods.

**Reference images** go through the same trusted input. Flow's new composer ignores
synthetic clicks on its **+** button and on the image cards in its picker, so references
silently stopped attaching: the log showed `UPLOAD … injected:0`, and the picker search
picked up the Google account avatar as its only "card". Now:

- the page marks the element it needs, and the engine clicks it for real at the position
  Chrome itself reports for it (`DOM.getContentQuads`), which stays correct at 33% zoom.
  A double-click is a real double-click;
- if Flow's picker has no ready file input and opens a file chooser instead, FoX blocks
  the Windows file dialog *only for the duration of its own upload* and hands the
  reference files straight to Flow;
- a click only counts as done if the element really received it; otherwise the old
  method is tried;
- if no file reaches Flow, the log gets a `PICKER …` line describing the picker.
- every generated image in Flow's gallery has its own **+ Ingredient** button. FoX
  only ever uses the composer's own button ("Add ingredients to the prompt box") and
  only picks cards inside the picker it opened, matched by exact file name. It never
  picks from the page itself, which used to attach the last generated image and drop
  Flow into its image editor;
- if Flow does end up in the image editor (`/edit/` in the address), FoX presses
  **Done** before the next prompt, because prompts written there edit the open image;
- a reference already in the project is used as-is rather than reported as a failed upload.

What was taken from Auto Flow is the technique only. Its selectors are not in its
package: it downloads them from its developer's server, and FoX neither calls that
server nor makes any network requests of its own.

### Human pace (1.9.0)

FoX used to send a prompt every 5-15 seconds and download behind it as fast as it could.
On 2026-10-05 that ended with Flow answering *"We noticed some unusual activity"* for
hours. The timestamps Google signs into every image show what happened: one prompt every
15 s plus a 2K download for each is about **7 protected requests a minute**. After roughly
120-145 of them in 17-20 minutes the first 2K file never arrived; after 30 minutes none
did. FoX did not notice — its downloads were 25 minutes behind — and sent about 120 more
prompts whose images were never saved.

Human pace makes FoX **work at the speed and volume of a person using Flow by hand**. It
does not disguise anything: no fake mouse movement, no fake typing, nothing hidden from the
page. It asks less of Flow, and it stops when Flow says stop.

**PACE** is the first control in **TIMING**:

| Pace | Between prompts | Break | Ceilings | Images an hour (1K / 2K-4K) | 200 prompts (1K / 2K-4K) |
|------|-----------------|-------|----------|-----------------------------|--------------------------|
| **Steady** (default) | 45-75 s | 2-5 min every 15-25 prompts | 10 in 10 min, 50 an hour | about 45 / 25 | about 4 h 30 / 8 h |
| **Careful** | 70-110 s | 4-8 min every 10-15 prompts | 7 in 10 min, 35 an hour | about 28 / 17 | about 7 h / 12 h |
| **Fast** | the manual wait time | none | none | no limit | the pace that failed |

The ceilings count **protected requests** — everything Flow checks before it works: one
per generated image, and one more per 2K/4K download (Flow upscales that image on its
servers). That is why the same list takes about twice as long at 2K. With x2-x4 images
per prompt a prompt needs room for all its images at once, so images an hour stay about
the same or drop a little; the panel shows the figure for your settings. The numbers live in
one table, `extension/shared/pace-profiles.js`, read by both the engine and the panel.

What FoX does (at every pace unless a line says otherwise):

- **One at a time.** Under Steady and Careful the next prompt goes out only when the
  previous image is saved or has failed. Fast may run at most 4 prompts ahead of what is
  saved. Only this run's images count: cards and images that were in the project before
  the run do not hold the first prompt (old warning cards are passed over at once).
- **Distance** (Steady and Careful). A prompt and a 2K/4K request never reach Flow less
  than 10 s apart (15 s under Careful). Fast has no such spacing.
- **It looks before it sends.** Right before a prompt goes out — after the gap; under
  Fast, after its wait time — FoX reads the gallery. A *new* card saying *unusual
  activity* (or *"requesting generations too quickly"*) among the newest results starts
  a rest: **30 minutes, then 60, then 120**, each followed by a single test prompt. A
  fourth warning **pauses the run** and nothing is sent for another **2 hours** — you can
  press Resume at once, FoX waits out the rest by itself. Cards are told apart one by
  one, so a card that scrolls out of the page and back is not counted again, and cards
  that were in the project when the run started are history. Ten prompts in a row
  without a warning put the ladder back to its first step.
- **Missing 2K/4K files are a warning too.** Flow shows no card when it refuses an
  upscale; the file just never comes. FoX asks once more for a file that did not arrive
  (same image, same file name, no new prompt). Two missing among the last eight requests
  climb the same ladder as a card — in a run and in *Download later* alike.
- **Slower after a warning.** For the next 12 hours, in every run, gaps and breaks are
  doubled and the ceilings halved (a second warning: three times and a third). The panel
  shows the slower numbers and says why. FoX does not speed up again by itself. A warning
  under Fast moves the rest of the run to Steady.
- **Rests and counts belong to the account, not the run.** They are kept in the
  extension's own storage (`foxPace`), so Pause, Stop then Start, a new run or a browser
  restart cannot shorten a wait; a warning FoX had not yet looked at when you pressed
  Stop is still seen after Start. It only knows what *this* browser profile sent — use
  one browser at a time.
- **FoX only sends while it can see Flow.** If the Flow tab is hidden, covered or
  minimised, FoX waits (the panel says so, and one notification appears after a minute)
  and goes on by itself when the tab is back. So that long runs do not stall, FoX keeps
  the screen on while a run or a bulk download is active (the new `power` permission).
- **It stops when Flow takes nothing.** Three sends in a row that do not get through — a
  prompt that cannot be pasted or sent, or a send Flow never confirms — pause the run
  instead of marking the whole queue as skipped. This also holds when trusted input is
  off and FoX falls back to its old click.
- **It stops when images cannot be saved.** Three finished images in a row whose file
  cannot be downloaded (the download will not start, never completes, or Flow's download
  menu cannot be driven) pause the run, so prompts are not spent on images that are lost.
- **Download later follows the same rules.** A 2K/4K bulk download keeps to the ceilings,
  the distance and any rest, and says under its button what it is waiting for.
- **Refused prompts: two more tries, then a list to copy.** At the end of a run FoX sends
  every prompt that has no picture again, at most **2 times**. Prompts that still fail are
  listed in a box under PROGRESS, in the prompt-list format (`3.10 || prompt text`). Change
  the wording right in that box (keep the name in front of `||`) and press **Generate
  again**: FoX makes just those prompts again in the same Flow project (it must be the
  open tab), with the same 2 tries, and saves the new pictures under their own names in
  the same folder. Whatever still fails is listed again. **Copy** puts the lines on the
  clipboard instead. Generate again needs a run with auto-download on; without it FoX
  could not tell the new pictures apart, so the box only offers Copy.
- **A refused prompt keeps its file name empty.** When Flow refuses a prompt ("might
  violate our policies", "unusual activity"), its card uses up its number in *Download
  later* too, so the next picture keeps its own name.
- **Without auto-download, FoX does not re-send on a guess.** It then knows which picture
  belongs to which prompt only from the order of the gallery. It zooms the page out to
  read the whole gallery and re-sends refused prompts **once**. If it cannot see every
  picture, or after that one re-send (re-sent pictures land at the end of the gallery),
  it stops and says so in the log instead of spending more prompts. With auto-download
  on (1K is enough), FoX knows every picture and repairs reliably.
- **Download later continues where it stopped.** Pressing it again in the same Flow
  project at the same quality reuses the last download folder: FoX first looks at which
  files are already in it and only asks Flow for the missing ones (the log says how many
  were already there). A different quality — for example 1K during the run, then 2K —
  gets a new folder, because a 1K file of the same name is not the 2K one. FoX knows the
  folder's files from Chrome's download list: if you clear that list, it cannot see them
  and fetches them again (saved as `1.1 (1).jpg`).

The panel always says what FoX is waiting for (*Waiting 0:42 before the next prompt*,
*Short break*, *Limit reached*, *Flow asked to slow down — waiting until 14:30*, *2K/4K
files are not arriving — resting until 14:30*, *The Flow tab is hidden*, *Waiting for
downloads to catch up*), and when FoX pauses a run by itself it says which of the reasons
above it was. The finish time on the card includes a rest FoX has announced. The log starts every run with the
pace and what was already sent in the last hour, and records every warning together with
the load that came before it (`Flow warned after 38 requests in the last hour…`) — the
real limit is not published, so these lines are how you learn where it is for your account.

**What this cannot promise.** Google publishes no limit, says it keeps tuning them, and
people working entirely by hand get the same error. The numbers above are careful choices
taken from the failed run and from public reports (requests 45-120 s apart passed after a
rest; about 14 in ten minutes were refused), not proven safe values. If Flow warns under
Steady, switch to Careful. For long jobs the gentlest way is **1K downloads during the
run**, then **Download later** at 2K/4K (it follows the same pace rules), and one image
made by hand before the first run to see that Flow is accepting requests at all.

### Quiet mode

`QUIET_PAGE` in `background.js` is on by default: FoX does not replace Flow's
`window.fetch` and does not fake the tab being visible or focused, so it leaves Flow's own
page code untouched. Flow's error message itself says *"browser extensions that modify the
page may also cause issues"*. The cost is that **the Flow tab must stay visible during a
run**. Refresh the Flow tab once after updating so nothing left over from an older version
stays in the page.

If the error keeps coming back even by hand, the flag is on Google's side. Close Flow,
turn off any VPN or proxy and other extensions, and wait hours rather than minutes.

### Run clock
The progress card carries three readouts plus a finish time:

```
PROGRESS                                7 / 24
[======          ]
-> A ministry office in Moscow at night...
 ELAPSED     REMAINING      PER IMAGE
 7:00        ~18:00         1:00
 Should finish about 16:10 - 18 left
```

Under **Fast** the estimate is **measured, not assumed**. The engine timestamps every
file that finishes downloading, and the panel derives the pace from the gaps between them
— so it covers generation and download together, which is what you actually wait for.
Under **Steady** and **Careful** the pace is planned, so the card starts with the planned
rate of that pace (for your quality and images per prompt, and slower after a warning) and
switches to the average of the run so far once five files are saved.

Details worth knowing:

- Under Fast, until a few files have finished it says **measuring…** rather than
  inventing a number; two or three downloads in, a figure appears, taken from a rolling
  window of the last ten files.
- Under Steady and Careful the figure is the whole-run average (breaks included), so it
  does not jump after every break; a rest FoX has announced is added to the finish time.
- Time spent **paused does not count** as elapsed, and the clock freezes when
  the run ends.
- When the queue finishes, the card **stays on screen** showing how long that
  batch took — `Finished — 24 files in 24:00` — instead of disappearing. It
  clears the moment you press Start again. Pressing Stop hides it, since a
  cancelled run has no batch time to report.
- The target is every expected file, so at x3 per prompt a 24-prompt run counts
  towards 72.
- With auto-download off there are no files to time, so it falls back to prompts
  submitted and the label changes to **Per prompt**. That figure is less
  meaningful, because a submitted prompt is not a finished image — the run
  itself still waits for generation to settle before it ends (see below).

### Finishing: a run ends when every file is on disk

A run used to be called **Completed** the moment the last prompt was *sent* —
while images were still generating and files were still downloading. The clock
froze there too, so the reported batch time was short and anything that went
wrong on the way stayed missing.

Now the last prompt only ends the *sending* phase. The panel switches to
**Finishing up** and the engine:

1. waits for generating and downloading to go quiet;
2. compares what the run **should** have produced — every prompt × every image
   per prompt — against what is really in the download folder, asking the
   browser's own download records rather than trusting that a click worked;
3. repairs what is missing:
   - **an image that never generated** (Flow showed an error card instead of a
     picture, or the prompt could not be submitted) → the prompt is **sent
     again**, and the new image is saved under the number the missing one had,
     so `2.1` is still `2.1`;
   - **an image that generated but never downloaded** (the trigger did nothing,
     an upscale was refused, the transfer was interrupted) → it is
     **downloaded again**, keeping its original number;
4. re-checks, and only when nothing is missing does it say **Completed** and
   stop the clock.

Details worth knowing:

- File numbers follow the order of the cards in Flow's gallery; a refused card
  keeps its own number. FoX reads cards of every shape: until 2026-10-22 a card
  had to be 150 px wide, so tall 9:16 cards (narrow in Flow's grid) were never
  seen, the numbers after them moved up, and the repair re-sent the *last*
  prompts instead of the missing ones. As a safety net, when FoX has seen fewer
  cards than images expected **and** only the last numbers are missing, it
  sends nothing again on a guess and says so in the log.
- Each prompt is sent again at most **2 times** and each file re-downloaded at
  most **3 times**. If something truly cannot be produced, the run still ends —
  honestly: `Finished — 23/24 files generated and downloaded (1 could not be
  recovered)`, with the failed file named in the log.
- Retrying a prompt that asks for several images per prompt can produce more
  images than were missing. The **extra ones are skipped**, so the retry never
  adds a duplicate or a stray number to the folder.
- The progress bar counts **finished files**, not prompts submitted, so it can
  no longer read 100% while images are still on their way.
- Stopping auto-download during this phase ends it: if you turned downloading
  off yourself, the run finishes without chasing the remaining files.
- With auto-download off there is nothing on disk to check, so only generation
  is verified — a prompt that produced no image is still sent again.

### Interface
- New FoX identity: geometric fox mark, warm orange accent, new header.
- The main tab is now built from **collapsible sections** — SETUP, REFERENCE,
  DOWNLOAD, DOWNLOAD LATER, TIMING. Each shows a live summary while collapsed
  (`Nano Banana 2.1 · 16:9 · x2`), so the whole run configuration is readable at a
  glance instead of needing a long scroll.
- The auto-download master switch sits in the DOWNLOAD section header, so it is
  reachable whether or not the section is open.
- A section that hides a control you need mid-run (the *stop auto-download*
  button) opens itself.
- Open/closed state is remembered between sessions.
- A live filename preview under the prompt box.
- A "generated today" counter in the header, replacing the old account card.

### Untouched
The automation engine. `content.js` is untouched, and `background.js` changed in
only two places: the numbering line and the download-detection helper. Every
remaining feature works as before — Text→Image, Queue, Library, Logs, per-prompt
reference mapping, retry handling, and all six interface languages. The queue
preview and the per-prompt reference mapping show the stripped prompt text, so
they match what Flow actually receives.

---

## Project layout

```
extension/            the extension — load this folder in Chrome
  manifest.json
  background/         automation engine (queue, Flow driving, downloads)
  content/            types prompts into the Flow page
  shared/
    pace-profiles.js  the pace table, read by the engine AND the panel
  sidepanel/          the interface
    folds.js          collapsible sections + summaries (new)
  icons/
tests/
  pace/               human-pace tests: bash tests/pace/run.sh (see its README)
tools/
  make_icons.py       regenerates the fox icons at every size
reference/            NOT in git (see .gitignore) — local only
  original/           the pristine original, unpacked, for comparison
  ViralDNA-AutoFlow-1.2.3.crx
```

`reference/` is deliberately excluded from version control: it is the original
author's code, not ours. It stays on disk so changes can be diffed against the
source build, but it is never committed or published.

## Regenerating the icons

```
python tools/make_icons.py
```

Requires Pillow. Shapes are defined in normalised coordinates at the top of the
script; edit those to reshape the mark.

---

## Notes

- This is a private build for personal use. It is a derivative of a third-party
  extension, so do not publish it to the Chrome Web Store.
- FoX only works while the Flow tab is visible on screen: with the tab hidden, Flow
  stops updating its gallery, so FoX can neither see results nor download them. It
  waits and continues by itself. Keep the Flow window where you can see part of it
  (a second monitor is ideal) and do not minimise it.
- 1K downloads are the most reliable: they fetch the image URL directly. 2K and
  4K need a server-side upscale, so they go through Flow's own download menu,
  which is inherently more fragile. If a 2K/4K run misbehaves, try 1K, or use
  **Download later** in bulk once generation has finished.
- "We noticed some unusual activity" comes from Flow, not from Chrome: Flow has
  refused the request. See *Human pace* above for what FoX does about it. Switching to
  another browser on the same account does not help and hides the count from FoX.
- If the browser or the extension restarts in the middle of a run, the run stops. The
  log says after which prompt; start a new run with the prompts from there on.

---

## Running alongside other download extensions

Chrome lets exactly **one** extension decide any download's filename, and the
rule is harsher than it looks. Measured in Chromium with throwaway extensions:

| Setup | File produced |
|---|---|
| Downloader alone, asking for `WANTED.txt` | `WANTED.txt` |
| + another extension answering bare `suggest()` | `download.txt` |
| + another extension that never calls `suggest()` | `download.txt` |
| + that extension after `removeListener()` | `WANTED.txt` |

An extension that merely **has** a `downloads.onDeterminingFilename` listener
registered destroys everyone else's filenames — it makes no difference what it
answers, or whether it answers at all.

FoX therefore registers the listener when a download run starts and removes it
when the run ends. While FoX is **idle it is completely passive** and other
download extensions work normally — verified with FoX installed alongside
another downloader: every file kept its intended name.

### Can I run FoX and another batch tool at the same time?

**No — run one batch at a time.** While FoX is downloading it must be the
filename determiner (there is no other way to name files that Flow's own ⋮ menu
starts), so anything else saving files in that window gets the browser's default
name instead of its own. The moment FoX finishes, it stands down again.

Per-file arming was tried, so the two could overlap. It works, but it leaves
windows where FoX's own naming depends on no one else listening — not a trade
worth making against the core feature. Reliability first.

For any other extension of your own that downloads files: never register the
listener when idle, and if it names its files with
`downloads.download({filename})` or an `<a download="...">` attribute, it does
not need the listener at all.

Whenever a clash does happen, the **Logs** tab records it:

```
Naming overridden by another extension: wanted "1.1.jpg",
file saved as "…".
```
