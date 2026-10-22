// FoX Google Flow Easy — pace profiles.
// ONE table, read by both the engine (background.js, importScripts) and the panel
// (sidepanel.html, <script>), so the panel can never describe a pace the engine is not running.
//
// A pace makes FoX WORK at the speed and volume of a person using Flow by hand: one prompt at a
// time, a pause between prompts, a longer pause now and then, and a ceiling on how much is asked
// of Flow per hour. It does not disguise anything (no fake mouse or typing); it reduces the load.
//
//   gap    seconds between two sends, picked at random in [min, max]
//   look   seconds between pasting a prompt and sending it, [min, max]
//   brk    [every-min, every-max, seconds-min, seconds-max] — a break after every N sends
//   space  minimum seconds between ANY two protected requests, so a send and a 2K/4K upscale
//          never reach Flow back to back
//   lead   how many prompts FoX may be ahead of what it has saved (1 = strictly one at a time)
//   limits rolling-window ceilings on "protected requests": one per generated image, plus one
//          per 2K/4K download (Flow upscales that image on its servers, and checks that request
//          the same way). The FIRST entry must be the 10-minute window, the second the hour.
//   rate   images per hour at 1K with one image per prompt, as the gaps and breaks allow.
//          imagesPerHour() below cuts it down by the ceilings for 2K/4K and x2…x4. Both are
//          checked against whole-run simulations of the real engine (tests/pace/rates_test.html):
//          the panel must never promise more than the engine delivers.
//
// Evidence behind the numbers (they are careful, not proven safe — Google publishes no limit):
// - Run of 2026-10-05 (signed timestamps inside the saved files): one prompt every 15 s with
//   2K downloads = about 7 protected requests a minute. The first 2K file went missing after
//   ~120-145 requests in 17-20 minutes; after 188 requests in 30 minutes nothing was saved again.
// - Public measurements: requests a few seconds apart get refused in a burst; ~14 image requests
//   in 10 minutes were refused on one account; single requests 45-120 s apart passed after a rest.
//   That is why no gap here is under 45 s and no 10-minute ceiling is above 10.
self.FOX_PACE = {
  // After a warning from Flow the engine works slower (longer gaps, lower ceilings) for this long,
  // in every run. The panel reads the same value to describe the pace truthfully.
  flagMemoryMs: 12 * 3600000,
  profiles: {
    steady: {
      gap: [45, 75], look: [2, 6], brk: [15, 25, 120, 300], space: 10, lead: 1,
      limits: [{ windowMs: 600000, max: 10 }, { windowMs: 3600000, max: 50 }],
      rate: 45
    },
    careful: {
      gap: [70, 110], look: [2, 6], brk: [10, 15, 240, 480], space: 15, lead: 1,
      limits: [{ windowMs: 600000, max: 7 }, { windowMs: 3600000, max: 35 }],
      rate: 28
    }
  }
};

// Images an hour a pace delivers: the planned rate, cut down by the ceilings when one prompt costs
// several protected requests (x2…x4 images, 2K/4K), and by the slow-down after a warning (slow = 2
// or 3: longer gaps AND lower ceilings). A prompt is all-or-nothing, so a ceiling of 10 with 4
// requests per prompt gives 2 prompts per window, not 2.5.
self.FOX_PACE.imagesPerHour = function (prof, count, hiRes, slow) {
  const k = Math.max(1, slow || 1), n = Math.max(1, count || 1), cost = n * (hiRes ? 2 : 1);
  const promptsPerHour = (windowMs, max) => {
    const m = Math.max(1, Math.floor(max / k)), windows = 3600000 / windowMs;
    return cost <= m ? windows * Math.floor(m / cost) : windows / Math.ceil(cost / m);
  };
  const prompts = Math.min(prof.rate / k, ...prof.limits.map(l => promptsPerHour(l.windowMs, l.max)));
  return n * prompts * (n > 1 ? 0.95 : 1);
};
