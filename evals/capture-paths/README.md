# Capture paths eval

Exercises every Capture path that returns an image, in the tab states and
screens the fidelity eval does not cover: a background tab that was never shown,
and a device pixel ratio above 1. Like `evals/fidelity`, it is a measurement you
run on request; `pnpm check` does not run it and nothing gates on it.

```bash
pnpm build:eval
pnpm eval:capture-paths --chrome /path/to/chrome --dpr 1
pnpm eval:capture-paths --chrome /path/to/chrome --dpr 2
```

`--cases` and `--sites` take comma-separated lists (the defaults are every case
and 24 live sites); `--headed` runs a visible browser; `--out` sets the output
directory (default `output/capture-paths/<time>`). Chrome can also come from
`VENTRILO_EVAL_CHROME`. The fixture's web font is the first bold sans face found
in common Linux, macOS and Windows locations; `--font` names a TrueType file
instead.

## Method

The eval extension is the built product extension with its service worker
replaced by `worker/service-worker.ts`, which exposes Capture's `seePage`,
`findText`, `writeFields`, `clickSequence`, `pressKey`, `uploadFile` and the
monitor's capture, and opens, inspects and screenshots tabs through extension
APIs. The runner drives Chrome over the DevTools protocol attached only to that
worker: a page a debugger client attaches to (Playwright attaches to every page)
reports itself visible, so it could never be a hidden background tab.

Each case runs twice on a local fixture (`fixture.ts`: a web font, natively and
script-lazy images, a 2D canvas, a canvas and a WebGL canvas redrawn every
frame, a default-styled link, form fields, a file input, a two-step menu, and
text and a natively and a script-lazy image far below the first screen): in a
foreground tab, and in a tab opened with `active: false` and never shown, as
`open_link` opens tabs: muted, with Capture's `loadMediaWhileHidden` applied.
Each case checks its own effect in the live page (fields written, menu item
clicked, file attached, match scrolled into view) and compares the image it
returns with Chrome's screenshot of the tab, overall and per fixture element.
The script-lazy images get their source from an `IntersectionObserver` callback:
`see` checks the one in the first screen (`#scripted`), and `scroll` scrolls
down with Capture's `scroll` until the far one (`#farscripted`) is wholly in
view and requires it to have loaded. Each line prints `loaded`, the in-view
images with decoded pixels before the capture, and `loadedAfter`, the same right
after it, while a background tab is still hidden. Two more upload cases check
the file label's edges: `upload-covered` puts a panel over the right part of the
label, which Capture then leaves undrawn rather than paint over the panel, and
`upload-clipped` scrolls half the input above the viewport, where the label must
stay in place. `see-throwing` adds an intersection, a resize and an
animation-frame callback that throw, as a broken tracker's do; a hidden capture
must still succeed and report them in `script_errors`. `see-shadowed` adds a
form whose controls are named after every member of its interface, so each
replaces that member on the form itself (`form.matches` is a control), and an
SVG with a child whose name XML rejects; the image must show the form's text and
the SVG as the live tab does, with under 2% of their pixels differing.
`act-shadowed` writes into that form's text field, presses Enter there, which
submits the form, and clicks its button; the page must record all three.
`see-policy` serves the fixture with `img-src 'self' data:` and adds, as
injected markup would, a style rule and an attribute naming images on a second
local origin: two the page asks for and is refused (a background behind a
gradient, a pseudo-element's content) and three it never asks for (the
background of a pseudo-element with no content, an `image-set()` candidate below
any screen's resolution, a `src` on a `div`). Two more come only after the eval
has inspected the page, which it does in the page's world and so resolves its
styles there: the runner then sends `fixture-late` (the worker's `notify`),
which gives `#late` a refused background and adds `#refusedlazy`, a natively
lazy `sizes="auto"` image 40px wide whose wide candidate is allowed and whose
narrow candidate is refused. Nothing reads layout after that, so in a hidden tab
Capture's reads are the first to resolve the background and the probe is the
first to choose the narrow candidate. That origin answers every request,
uncached, and lists their paths; the fixture also keeps the paths its policy
refused, as the page is told. The case passes when the origin receives no
request from the time the tab opens until the capture returns, the page was told
of both late refusals, and in a hidden tab the lazy image is still not complete,
so its refusal was the probe's. The same event gives `#status` an `image-set()`
whose chosen candidate never answers and whose other candidate is on the second
origin, and gives the body one, whose background reaches the image as a computed
value, only for how a field's value starts (`:has()`). Capture waits its 5
seconds for the candidate that never answers, as for any resource that does not.
`click-policy` clicks into `#city` on that page, which has a value and two rules
that name the second origin only while it has focus, one of them only for how
its value starts; it passes when the origin receives no request and, in a
foreground tab, the page was told of both refusals (a hidden tab's page has no
focus, so nothing matches `:focus` there). `turning-policy` gives `#late` a
refused background whose address changes every millisecond and captures five
times; whichever address is current when a snapshot starts was first refused by
that snapshot's own page-world read, and Chrome tells the record of a refusal
only in a later task. It passes when the second origin receives no request.
Every case also shows `#imageset`, a background whose `image-set()` has one
candidate per pixel ratio, each a different color.

Each live site is captured in a foreground tab, then opened again in a
background tab and captured while hidden. That tab is then shown and
screenshotted at the hidden capture's viewport height (Chrome gives a
never-shown tab a 57px shorter viewport than it gets when shown, so the window
is resized to match), and captured again while visible.

Scores are the fidelity eval's `strict` share. At a device pixel ratio above 1
the reference is Chrome's screenshot scaled down to CSS pixels, whose text and
edges blend differently from an image drawn at CSS pixels; `blurred` scores
compare both after a 1px Gaussian blur, which leaves those resampling
differences below the threshold and keeps missing or misplaced content.

## Chrome 155 to 158, 2026-11-21

Snapshot resource policy verification. Headless Chrome for Testing
155.0.8059.84, 157.0.8103.78 and 158.0.8127.36 with the unmodified manifest; the
eval extension built from this branch at `a55fb3d` and from main `5927186` with
this branch's cases. The section below was measured on 153.

- **Every case, ratio 1.** On 155 all 18 cases pass in both tab states. On 157
  and 158 all pass but `click-policy` in a foreground tab. On 155 and 158 the 30
  runs other than the three policy cases have main's `ok` and strict score to
  four decimals, and the 36 captures took 230.2 seconds against main's 229.6 on
  158, and 230.9 against 232.9 on 155.
- **`see-policy` and `turning-policy`.** 0 requests to the second origin in both
  tab states on all three versions, with the page told of both late refusals;
  main sends requests in both. The branch as it stood on 153 (`28ebccb`) passed
  `see-policy` on 155 and failed it on 157 in a hidden tab and on 158 in both:
  from 157 Chrome refuses, but no longer reports, a load whose refusal an
  extension's script is on the stack for, so the record never held `/late.png`
  and the snapshot read it. The page's world now reads with no script running,
  and the snapshot waits one task for the refusals its own reads caused.
- **`click-policy`, foreground, 157 and 158: fails.** The second origin receives
  `/focused.png` and `/value-prefix.png` and the page is told of neither. The
  click places focus between its `mousedown` and `pointerup`, where Capture does
  not wait, so the page's world focuses and resolves under the listener's own
  frame: the load is refused, unreported, and the snapshot then reads the URL.
  On 155 it passes. In a hidden tab nothing matches `:focus` and it passes
  everywhere.
- **Ratio 2 on 158.** `see`, `see-policy`, `turning-policy`, `find`, `scroll`
  and `sequence` pass in both tab states; `click-policy` fails in the foreground
  as at ratio 1.
- **Live sites, 158, ratio 1.** 20 of the 24 score as on main in all three
  captures to four decimals. The other four vary between runs of one build:
  captured three more times on each, FastAPI's hidden capture scored 0.0120 to
  0.0211 on the branch and 0.0124 to 0.0213 on main, TED's first capture 0.0000
  on both but for one 0.0958 on main, Yahoo Finance's first capture 0.0016 to
  0.0062 and 0.0023 to 0.0059, and css-tricks within 0.0001.

## Refused resources and unloaded alternatives, 2026-11-20

Snapshot resource policy baseline. Headless Chrome for Testing 153.0.8010.12,
the eval extension built from main `2351b88` and from this branch, each with
`minimum_chrome_version` lowered to 153 in a scratch copy because no newer
Chrome was available to the run.

- **`see-policy fg` and `bg`:** on main the second origin received 5 requests
  during each capture and the image drew the refused images (strict 0.0310
  against the shown tab, `#injected` 95% different). With the change it received
  0 and the image matches the shown tab (strict 0.0000), at both ratios.
- **`#imageset` at ratio 2:** main drew the 1x candidate where the shown tab
  shows the 2x one (29% of the element different, `see` strict 0.0032). Now it
  draws the candidate the page requested (`see` and `see-policy` strict 0.0007;
  what remains is `#open`, 7% on both builds). In an earlier fixture, where the
  page also requested the 1x file for another element, both candidates stayed
  and the element was still 29% different.
- **Every other case, ratio 1:** `ok` and strict unchanged from main, to four
  decimals, in both tab states.
- **Live sites, ratio 1:** 22 of the 24 scored as on main in all three captures,
  to four decimals. IKEA's first capture scored 0.0001 or 0.0023 on both builds
  across runs. Yahoo Finance's first capture ranged 0.0053 to 0.0103 on main
  (six runs) and 0.0033 to 0.0098 with the change (six of seven runs; one scored
  0.0522, with 0.1876 hidden).
- **Loads only Capture's reads start (`fixture-late`), hidden tab:** main's
  capture sent the refused origin 9 requests and the build before page-world
  loads 4 (`/late.png` and `/lazy-narrow.png` twice each); in both the page was
  told of neither refusal, and the image drew the refused narrow candidate
  (`#refusedlazy` 78% different from the shown tab). With page-world loads it
  received none, the page was told of both refusals while the lazy image was
  still not complete, and the image shows it as not loaded, as the foreground
  capture does (17%, the label against the live empty box), at both ratios. The
  other 14 cases at ratio 1, and `see`, `find`, `scroll` and `sequence` at ratio
  2, scored as on the build before, to four decimals; hidden-tab capture times
  fell at about 2.8 or 3.6 seconds on both builds.
- **Focus (`click-policy`), foreground tab:** the build before page-world focus
  sent the refused origin `/focused.png` and `/value-prefix.png` twice each and
  the page was told of neither; now none is sent and the page is told of both,
  at both ratios. In a hidden tab neither build sends any, since nothing matches
  `:focus` there.
- **A set whose choice never answers:** with it on `#status`, the build before
  sent the refused origin `/unchosen-hanging.png`; with it on the body, the
  build that emptied only sets in listed styles still sent `/unchosen-body.png`.
  The build that keeps the candidate Chrome chooses sends neither, in both tab
  states and at both ratios. `see-policy` then takes about 7.5 seconds, 5 of
  them the wait for the candidate that never answers.
- **After those two changes:** all 16 cases at ratio 1 and six at ratio 2 passed
  in both tab states, with the strict scores of the build before. Of the 24 live
  sites, 19 scored as on the build before in all three captures; IKEA, FastAPI,
  Yahoo Finance, CSS-Tricks and Le Figaro differed as they do between runs of
  one build.
- **A rejected candidate:** a build that read only URLs with a resource timing
  entry scored 0.0744 on arXiv, 0.0406 on MIT, 0.0354 on Ars Technica (first
  capture), 0.0304 on PMC and 0.04 to 0.05 on Yahoo Finance (all captures),
  where main scored at most 0.0001 on the first four.

## Fixture HTTP verification, 2026-11-19

Local capture eval fixture hardening (2026-11-19 20:44 UTC) requires the fixture
listener to survive an unparseable target. The URL constructor could throw out
of the request handler. Independent review confirmed that `URL.parse` returns
`null` for parse failures and that the handler sends 400 before the fixed route
lookup.

Node 24.13.1, base `180376dd`, fixture blob
`c5ea67195759d02d871f2bdd0be4b5c02318863b`. The first loopback bind was blocked
by the restricted environment. The approved retry used one HTTP connection. A
malformed host and an out-of-range port each returned an empty 400, followed by
200 for query-bearing HTML and the fixture font, respectively. All four PNG
routes returned 200, and a well-formed unknown path returned 404. Verification
exercised the fixture's HTTP handler directly.

## Page callback errors, 2026-11-10 (extension 0.71.4)

Headless Chrome 157, ratio 1, against an origin/main build with the same eval.

- **`see-throwing bg`:** on origin/main the capture fails with "Page runtime
  advancement failed: Fixture resize failed". Now it succeeds, the image matches
  the shown tab (strict 0.0000), the script-lazy image still loads, and the
  result carries `script_errors: 3`.
- **`see-throwing fg`:** unchanged on both builds. In a visible tab the browser
  delivers the callbacks and reports their exceptions itself, so the result has
  no `script_errors`.

## Hidden intersection delivery, 2026-11-10 (extension 0.71.3)

Headless Chrome 157, ratio 1, against an origin/main build with the same eval.

- **Fixture:** in `see bg`, `#scripted` differed from the shown tab in 18.7% of
  its pixels and is now drawn (under 2%), and `loadedAfter` shows it decoded
  while the tab is still hidden. In `find bg`, the far `#farscripted` went from
  18% to matching. `scroll bg` fails on origin/main (the far script-lazy image
  stays empty after four scrolls) and passes now. Natively lazy images
  (`#native`, `#farimg`) are unchanged. The foreground cases are unchanged.
- **Live sites,** hidden capture against the shown tab: The New Yorker 0.183 →
  0.049 (a slot the page sizes from an `IntersectionObserver` now lays out as
  live). Der Spiegel 0.064 → 0.103, all of it the "Background layout incomplete"
  strip: the page now runs further and registers a resize target the background
  resize path cannot measure (0.066 under the strip, before and after). Wired,
  TechCrunch, NBC News, dev.to, Asahi, Slack, Zoom, wikiHow, ESPN,
  Merriam-Webster, Le Figaro, Dribbble, Bandcamp and Apple's iPhone page are
  unchanged. None of about 70 sites surveyed from `evals/fidelity/sites.ts` had
  a first-screen image that loads only through an `IntersectionObserver` in a
  hidden tab; their lazy images are natively lazy or load without one.
- **Slow images:** on a still page whose only image is script-lazy, a hidden
  capture missed the image whenever its response took 400ms or more, because
  settling ended 250ms after the source changed. With the bounded wait it is
  drawn up to a 1.5s response (capture 0.9 to 2.0 s); at 3 s it is still an
  empty box and the capture takes 1.9 to 2.1 s.

## Results, 2026-11-09 (extension 0.71.1)

Headless Chrome 157, 1280×900 window, 24 live sites, both ratios.

- **Every path, both tab states, both ratios:** all 24 fixture runs did what
  they were asked (fields written, menu item clicked through a label, file
  attached, match found and scrolled into view), and every live site was
  captured in both tab states.
- **Background tabs:** the hidden image matched the shown tab exactly on 18 of
  24 sites. Of the rest, three carry Capture's "Background layout incomplete"
  strip over the top 28px (GitHub, FastAPI, Stripe Docs; the page under it
  matched), two show lazy images as empty boxes (Vox 2, CSS-Tricks 23), and one
  shows a chat widget's frame as unavailable (HubSpot). In the fixture, both
  lazy images are empty boxes in a hidden tab; canvases, WebGL and the web font
  are drawn. Median capture time was 2.2 s hidden and 2.5 to 2.7 s in the
  foreground.
- **Device pixel ratio 2:** paths behave the same and images keep CSS-pixel
  size. Leaving out two pages that animate (anthropic.com, berkeley.edu, which
  differ at both ratios), 15 of 22 sites differ only by resampling (`blurred` at
  most 0.5%). The text-heavy pages differ more: danluu.com 25%, Hacker News
  6.9%, arXiv 1.9%, PMC 1.2%, PostgreSQL 0.8%, against at most 1.2% for any of
  them at ratio 1. Text set with `line-height: normal` lays out with slightly
  shorter lines in the image than live: on danluu.com the image's text is about
  2px higher near the top of the viewport and 12px higher near the bottom, and
  Hacker News drifts the same way. Chrome draws the snapshot through a canvas,
  whose layout rounds font metrics at 1×; the live page rounds them at its
  device scale. Clicks hit the live layout, so near the bottom of such a page a
  click can land a line away from what the image shows.
- **Fixed in this run:** links styled only by the browser default lost their
  color and underline (danluu.com 0.48% → 0%), and a file input showed "No file
  chosen" after `upload_file`.
- **Not drawn:** the selection `find_text` leaves on its match.
