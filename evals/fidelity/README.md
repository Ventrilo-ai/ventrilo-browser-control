# Screenshot fidelity and action accuracy eval

Measures how closely Ventrilo's `see_page` image matches what Chrome itself
paints, and whether clicking a point of that image acts on the element the image
shows there, on 200 live sites (`sites.ts`). It is a measurement you run on
request, not a check: `pnpm check` does not run it and nothing gates on it.

For each site, at the top of the page and about 1,800px down:

1. Load the page in Chrome at 1280×900, device pixel ratio 1, and wait for load,
   network quiet (up to 5 s) and 1.5 s more.
2. Screenshot the live viewport.
3. Capture the same tab through Capture's ordinary `seePage` path, using an eval
   build of the extension whose service worker exposes only that call
   (`worker/service-worker.ts`).
4. Screenshot the live viewport again; the difference between the two live
   screenshots is the page's own change during capture (`liveChange`).
5. Black out the scrollbar gutter, videos and ad frames in both images, then
   score the share of pixels that differ.
6. Action accuracy, on a 12×8 grid of points: ask Capture's click path which
   element it would act on (`resolveViewPoint`: the same `validatedPoint`
   routing, unavailable region, frame and layer checks as a click, without the
   100 ms wait or any input), and hit-test the same SVG markup the renderer
   drew, loaded as a document in the eval-only `worker/hit.html`, for the
   element the image shows there. Elements are compared by captured element ID
   (every snapshot carries them as attributes).
7. Scroll the live page 300px and resolve the same points again with the same
   view: the click path must refuse them, or resolve the same element (a fixed
   header, say). A different element is a click that would land on something the
   image did not show there.

Image scores:

- `strict`: a pixel differs when its largest colour channel is off by more than
  48 of 255. This is the jetpack page-snapshot benchmark's metric, so the two
  can be compared directly.
- `shifted`: as `strict`, but a pixel that matches anything within 1px in the
  other image counts as the same. It separates sub-pixel text placement from
  missing or wrong paint.

Action scores, summed over views (`actions` in `summary.json`):

- `rightTargetShare`: among points where the click path resolves a target and
  the image shows a captured element, the share where they are the same element
  or one contains the other.
- `mismatch`: the click path would act on an element other than the one shown.
  `mismatchImageDiffers` counts those where the image differs from the live
  screenshot within 4px of the point, outside the same masks the pixel scores
  use; the rest are hit-test differences at identical pixels (a point between
  two lines of text, say), where either element is a plausible reading of the
  image.
- `refusedUnavailable` / `refusedOther`: points the click path refuses, in an
  unavailable region or for another reason (`refusalReasons` counts them).
  `refusedOnShown` counts refusals where the image shows a captured element.
- `afterChange*`: after the 300px scroll, points refused, resolved to the same
  element, or resolved to a different element.

Pages that answer HTTP 4xx/5xx or a bot check are reported as `blocked` and left
out of every figure. A failed Ventrilo capture is reported as `capture-failed`,
separately from measured views.

## Running

The eval needs Chrome 155 or newer that loads unpacked extensions, such as
[Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/),
and open web access. Run it on a direct connection: through an HTTP proxy the
extension's public fallback fetches fail (ARCHITECTURE.md), so cross-origin
images and fonts the page cannot read are missing from Ventrilo's image.

```bash
pnpm build:eval
```

```bash
VENTRILO_EVAL_CHROME=/path/to/chrome pnpm eval:fidelity --headless
```

Options: `--workers N` (default 3), `--limit N`, `--only <url substring>`,
`--resume` (keep the measured and blocked sites an interrupted run already wrote
to `--out`, and run the rest), `--out <dir>` (default
`output/fidelity/<timestamp>`). Each site gets a folder with the live
screenshot, Ventrilo's image and a diff image (red: differs even allowing a 1px
shift; orange: differs only by placement). `results.json` holds every site;
`summary.json` the counts and distributions.

## Limits

Live pages change between runs, serve different content and ads, and some refuse
automated browsers; results describe the pages as they were on the day. Eval
Chrome runs with a fresh profile, without sign-in or consent cookies, so consent
banners appear as a user would first see them. The masks follow the jetpack
benchmark; a mask can miss an ad that is not in a frame. Pixel scores weigh
large flat regions and small text alike and do not measure whether a model can
read the image or act on it.

## Results, 2026-11-09 (SVG snapshot rendering)

Source a261468 (SVG snapshot capture, before three later image-accuracy fixes),
Chrome for Testing 157 headless on Linux, three workers, resumed across machine
restarts. Of 200 sites, 156 were measured, 41 refused the automated browser and
3 failed to load.

| View     | Measured | Within 1% | Within 2% | Median | Capture median / 90th pct |
| -------- | -------- | --------- | --------- | ------ | ------------------------- |
| Top      | 155      | 138       | 142       | 0.005% | 2.45 s / 6.0 s            |
| Scrolled | 116      | 89        | 92        | 0.001% | 2.21 s / 6.1 s            |

On the first 15 sites, the same harness measured the painter (source 8a1e26c) at
a median capture time of 4.06 s and this source at 3.27 s.

Action accuracy, over 96 points per view:

| Measure                                                      | Top          | Scrolled    |
| ------------------------------------------------------------ | ------------ | ----------- |
| Click target is the shown element, or one contains the other | 96.0%        | 93.7%       |
| Mismatches where the image differs from live within 4 px     | 22 of 13,411 | 50 of 9,907 |
| Old view resolves a different element after a 300 px scroll  | 0 of 11,924  | 0 of 9,907  |

The other mismatches sit at identical pixels, on boundaries between elements.
Most image-differs points are on Arabic Wikipedia (a sideways shift in
right-to-left layout) and Apple Developer (a style sheet the capture could not
load). The click path also refuses about 9% of points where the image shows an
element. These are its existing live-page guards being conservative, as they
were with the painter.

Known gap: a few scrolled views differ from Chrome's screenshot far more than
the research prototype's did on the same pages: TED 21%, Asahi 16%, NPR 13–18%,
TechCrunch 12–14%. This remains an open scrolled-view fidelity gap.

## Results, 2026-11-07 (painter)

Source ab46625 (extension 0.68.0), Chrome for Testing 157 headless on Linux,
three workers. Two independent runs of all 200 sites; 40 refused the automated
browser and up to 6 failed to load. Top of page, share of pixels that differ:

| Run                        | Measured | Within 1% | Within 2% | Median | Within 2%, 1px shift |
| -------------------------- | -------- | --------- | --------- | ------ | -------------------- |
| Side by side with jetpack  | 157      | 10        | 21        | 4.5%   | 72                   |
| `pnpm eval:fidelity` rerun | 153      | 10        | 21        | 4.5%   | 73                   |

Per-site scores agreed within one percentage point on 145 of the 152 pages both
runs measured. On the same page loads, jetpack's Original page snapshot (jetpack
main 0bbcdf99) came within 1% on 129 of 149 pages, median 0.02%.

Observed causes, from the saved images: page web fonts and icon fonts are not
loaded by the offscreen renderer, so text uses fallback faces (the typical 2–5%
difference); unsupported CSS becomes unavailable regions, covering more than 10%
of the viewport on 28 pages and refusing input there, including Spiegel's
consent buttons; dialog backdrops are painted black (4 pages) or dropped; the
renderer fetches image URLs again, and OpenStreetMap's tile server refused those
requests; gradient-clipped text, WebGL canvases, list markers and link
underlines are not reproduced. One capture failed intermittently on
merriam-webster.com ("The capture observation is missing or belongs to another
capture"); it succeeded in the other run. These are observations of one day's
pages, not verified causes in code beyond the font loading path.
