# Changelog

All notable changes to FoX Flow Downloader. Dates are in the format YYYY-MM-DD.

## [2.2.0] - 2026-12-09

### Changed
- **Pictures made at 2K (Nano Banana 3) download at once.** FoX now reads Flow's own words in its
  Download menu: a size marked "Original size" (2K for Nano Banana 3, 1K for older models) is the
  file as Flow made it, with no upscale and no 45-second wait. Only sizes marked "Upscaled" are paced.
- The size buttons say "original" or "upscaled" as Flow's menu does.
- In a project with older and newer pictures, FoX checks each picture's menu as it presses it: an
  older picture whose 2K is an upscale is still paced like one.

### Added
- **8K** pictures, where Flow offers them (greyed out when your plan does not include it).

## [2.1.0] - 2026-12-05

### Added
- **Videos.** **Check** now counts pictures and videos, and you choose **Pictures**, **Videos** or
  **Both**. Videos are downloaded at 720p (the original), 1080p or 4K through Flow's own menu; FoX
  waits up to 10 minutes (15 for 4K) while Flow makes an upscaled video. **1080p** (upscaled) is
  the default video size; pick 720p for the original file.
- With **Both**, pictures and videos go into separate folders, one per size, and are numbered
  separately, so adding a video never renumbers the pictures.
- The credits question covers videos, with the total per kind.

### Changed
- A video file is never taken for a picture's file, nor the other way round.
- A video that Google's file servers send directly (without Flow's page in between) is recognised.

## [2.0.3] - 2026-12-04

### Fixed
- Every size in Flow's Download menu was read as greyed out. Flow marks every menu entry with a
  "tooltip disabled" style; FoX now looks only at the entry's own state, so 1K and 2K are
  available and a size Flow really switches off (such as 4K on some plans) is greyed out.

## 2.0.2 - 2026-12-04

### Fixed
- A Download entry that only looked disabled stopped FoX. FoX now tries to open its list of sizes
  first and reports "disabled" only when nothing opens.

### Added
- Each **Check** keeps a short description of what FoX saw on the Flow page (the card, the ⋮ button,
  the menu entries and the sizes), so a change in Flow's page can be diagnosed from the log.

## 2.0.1 - 2026-12-04

### Fixed
- Flow's ⋮ menu opens on a real mouse press and ignored FoX's plain click. FoX now presses buttons
  with the full sequence of mouse events.
- **Check** reads the sizes from up to three pictures, in case the newest one has no Download.

### Changed
- When the sizes cannot be read, the message says what FoX saw.

## 2.0.0 - 2026-12-04

FoX became a download-only tool and was renamed from *FoX Google Flow Easy* to
*FoX Flow Downloader*.

### Added
- Download every picture of a Google Flow project at 1K, 2K or 4K through Flow's own menu.
- File names from Flow's titles, optionally numbered in the order the pictures were made.
- "Skip pictures FoX already saved", per project and size.
- "I already have some: choose the folder": skip the pictures a folder already holds and save the
  rest into it.
- Credits check before a size that costs credits.
- Pacing for upscales (one every 45 seconds), a 30-minute rest when Flow stops delivering, and an
  immediate stop on "unusual activity", limits, credit messages and questions from Flow.

### Removed
- Prompt sending and image generation, the prompt queue, reference uploads, the debugger
  permission and the content script.

## 1.x - 2026-08 to 2026-11

*FoX Google Flow Easy*: batch prompt automation for Google Flow. Retired in 2.0.0.

[2.1.0]: https://github.com/hirannalaka19/fox-flow-downloader/releases/tag/v2.1.0
[2.0.3]: https://github.com/hirannalaka19/fox-flow-downloader/releases/tag/v2.0.3
