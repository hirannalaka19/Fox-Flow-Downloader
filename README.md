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

## Use

1. Open a Google Flow project (`labs.google` / `flow.google.com`) — preferably a
   fresh, empty one.
2. Open the side panel. It should say **Google Flow connected**.
3. Under **SETUP**, pick model, aspect ratio and how many images per prompt.
4. Paste your prompts into **PROMPT LIST**, one per line.
5. Turn on the **DOWNLOAD** switch and pick a resolution.
6. Press **Start Flow**.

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

### Wait time is randomized

**WAIT TIME** is no longer a fixed pause. The number in the box is the *floor*;
before every prompt the engine picks a fresh random value between it and ten
seconds later, so the panel shows `5` and `random 5-15 s` underneath, and the
TIMING summary reads `5-15s`. The default was `1` second and is now `5`.

A constant gap is the easiest possible automation signature — 200 prompts
arriving exactly 1.000 s apart look like nothing a person does. A varying gap
also gives Flow's queue room to breathe on long runs. The spread is a fixed ten
seconds (`INTERVAL_SPREAD`, defined in both `background.js` and `sidepanel.js`),
so raising the box to 30 gives 30-40 s.

The first prompt of a run still goes after 1 second — nothing is queued behind
it yet, so there is nothing to space out. Every wait is logged with the range it
came from: `Gönderim için bekleniyor: 11 sn (5-15 rastgele)`.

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

The estimate is **measured, not assumed**. The engine timestamps every file that
finishes downloading, and the panel derives the pace from the gaps between them
— so it covers generation and download together, which is what you actually
wait for. The old readout multiplied the remaining prompts by the wait interval,
which said nothing about either and was wrong by a wide margin.

Details worth knowing:

- Until a few files have finished it says **measuring…** rather than inventing a
  number. Two or three downloads in, a figure appears.
- The pace comes from a rolling window of the last ten files, so a run that
  speeds up or slows down is followed, without lurching on a single slow image.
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

- Each prompt is regenerated at most **3 times** and each file re-downloaded at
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
  (`Nano Banana 2 · 16:9 · x2`), so the whole run configuration is readable at a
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
  sidepanel/          the interface
    folds.js          collapsible sections + summaries (new)
  icons/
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
- Downloads only run while the Flow tab is visible on screen — a Chrome
  restriction, not an extension one. On two monitors, keep Flow on the visible one.
- 1K downloads are the most reliable: they fetch the image URL directly. 2K and
  4K need a server-side upscale, so they go through Flow's own download menu,
  which is inherently more fragile. If a 2K/4K run misbehaves, try 1K, or use
  **Download later** in bulk once generation has finished.
- If Google shows "unusual activity detected", that is Chrome's own security
  check, not the extension.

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
