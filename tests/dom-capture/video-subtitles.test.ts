import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  classifySubtitleResource,
  dedupeSortedCues,
  inferTrackMetaFromUrl,
  isHlsMasterPlaylist,
  parseHlsMasterSubtitleTracks,
  parseHlsMediaPlaylist,
  parseSubtitlePayload,
  parseThumbnailCue,
  parseTtml,
  parseVttOrSrt,
  parseVttTimestampMap,
  resolvePlaylistUrl,
  selectHlsSubtitleSegments,
} from '../../extension/dom-capture/video-subtitles.ts';
import {
  discoverExternalSubtitleTracks,
  loadExternalSubtitleTrack,
  matchExternalToNativeTrack,
  type FetchSubtitleText,
} from '../../extension/dom-capture/video.ts';

void it('classifies subtitle and HLS resources by MIME or extension and ignores non-subtitle assets', () => {
  assert.equal(classifySubtitleResource('https://cdn.example/caps.vtt'), 'vtt');
  assert.equal(
    classifySubtitleResource(
      'https://cdn.example/sub?id=1',
      'text/vtt; charset=utf-8',
    ),
    'vtt',
  );
  assert.equal(
    classifySubtitleResource('https://cdn.example/movie.srt'),
    'srt',
  );
  assert.equal(
    classifySubtitleResource('https://cdn.example/captions.ttml'),
    'ttml',
  );
  assert.equal(
    classifySubtitleResource('https://cdn.example/cap', 'application/ttml+xml'),
    'ttml',
  );
  assert.equal(
    classifySubtitleResource('https://stream.example/master.m3u8'),
    'hls',
  );
  assert.equal(
    classifySubtitleResource(
      'https://stream.example/playlist',
      'application/vnd.apple.mpegurl',
    ),
    'hls',
  );
  // Reject JS/CSS/HTML/video/audio/image even if pathname looks suspicious
  assert.equal(
    classifySubtitleResource(
      'https://site.example/vtt_text_parser.js',
      'text/javascript',
    ),
    null,
  );
  assert.equal(
    classifySubtitleResource('https://site.example/fake.vtt', 'text/html'),
    null,
  );
  assert.equal(
    classifySubtitleResource('https://site.example/chunk.ts', 'video/mp2t'),
    null,
  );
  assert.equal(classifySubtitleResource('javascript:alert(1)'), null);
  assert.equal(classifySubtitleResource('data:text/vtt,WEBVTT'), null);
});

void it('resolves playlist child URLs and blocks HTTPS to HTTP downgrade', () => {
  assert.equal(
    resolvePlaylistUrl(
      'sub/en.m3u8#frag',
      'https://cdn.example/video/master.m3u8',
    ),
    'https://cdn.example/video/sub/en.m3u8',
  );
  assert.equal(
    resolvePlaylistUrl(
      'http://insecure.example/en.vtt',
      'https://cdn.example/master.m3u8',
    ),
    null,
  );
  assert.equal(
    resolvePlaylistUrl(
      'http://local.test/en.vtt',
      'http://local.test/master.m3u8',
    ),
    'http://local.test/en.vtt',
  );
  assert.equal(
    resolvePlaylistUrl('file:///etc/passwd', 'https://cdn.example/master.m3u8'),
    null,
  );
});

void it('parses WebVTT and SRT cues while skipping NOTE/STYLE/REGION blocks and decoding entities', () => {
  const vtt = `\uFEFFWEBVTT - Demo

NOTE
This comment should be skipped

STYLE
::cue { color: yellow; }

1
00:00:01.000 --> 00:00:03.500 align:start position:10%
Hello &amp; <i>welcome</i>
to the show!

00:05.250 --> 00:08.000
Second cue &#39;quoted&#39;
`;
  const vttCues = parseVttOrSrt(vtt, 'vtt');
  assert.deepEqual(vttCues, [
    { start: 1, end: 3.5, text: 'Hello & <i>welcome</i>\nto the show!' },
    { start: 5.25, end: 8, text: "Second cue 'quoted'" },
  ]);

  // Non-WEBVTT text is rejected in 'vtt' mode
  assert.deepEqual(
    parseVttOrSrt('00:00:01,000 --> 00:00:02,000\nHi', 'vtt'),
    [],
  );

  // SRT accepts comma milliseconds without WEBVTT header
  const srt = `1\r\n00:00:01,250 --> 00:00:04,500\r\nLine one\r\nLine two\r\n\r\n2\r\n00:01:00,000 --> 00:01:02,000\r\nDone\r\n`;
  assert.deepEqual(parseVttOrSrt(srt, 'srt'), [
    { start: 1.25, end: 4.5, text: 'Line one\nLine two' },
    { start: 60, end: 62, text: 'Done' },
  ]);
});

void it('parses W3C TTML and XML timed-text formats', () => {
  const ttml = `<?xml version="1.0" encoding="UTF-8"?>
<tt:tt xmlns:tt="http://www.w3.org/ns/ttml" ttp:tickRate="1000">
  <tt:body><tt:div>
    <tt:p begin="00:00:02.000" end="00:00:05.500">First<br/>line &amp; more</tt:p>
    <tt:p begin="10s" dur="2500ms"><span>Offset cue</span></tt:p>
    <tt:p begin="15000t" end="18000t">Tick cue</tt:p>
  </tt:div></tt:body>
</tt:tt>`;
  assert.deepEqual(parseTtml(ttml), [
    { start: 2, end: 5.5, text: 'First line & more' },
    { start: 10, end: 12.5, text: 'Offset cue' },
    { start: 15, end: 18, text: 'Tick cue' },
  ]);

  const timedText = `<timedtext><body><p t="1200" d="3400"><s>Hello </s><s>world</s></p></body></timedtext>`;
  assert.deepEqual(parseTtml(timedText), [
    { start: 1.2, end: 4.6, text: 'Hello world' },
  ]);

  // Unrelated HTML/XML rejected
  assert.deepEqual(
    parseTtml('<html><body><p begin="1s">Nope</p></body></html>'),
    [],
  );
});

void it('parses HLS master subtitle tracks and media playlists with encryption and binary guards', () => {
  const master = `#EXTM3U
#EXT-X-VERSION:5
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English, CC",LANGUAGE="en",DEFAULT=YES,FORCED=NO,URI="subs/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Español",LANGUAGE="es",DEFAULT=NO,FORCED=NO,URI="subs/es.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2000000
video.m3u8
`;
  assert.equal(isHlsMasterPlaylist(master), true);
  assert.deepEqual(
    parseHlsMasterSubtitleTracks(
      master,
      'https://stream.example/v/master.m3u8',
    ),
    [
      {
        url: 'https://stream.example/v/subs/en.m3u8',
        label: 'English, CC',
        language: 'en',
        isDefault: true,
        isForced: false,
      },
      {
        url: 'https://stream.example/v/subs/es.m3u8',
        label: 'Español',
        language: 'es',
        isDefault: false,
        isForced: false,
      },
    ],
  );

  const subMedia = `#EXTM3U
#EXT-X-TARGETDURATION:30
#EXTINF:30,
0.vtt
#EXTINF:30,
1.vtt
#EXTINF:15.5,
2.vtt
#EXT-X-ENDLIST`;
  const parsed = parseHlsMediaPlaylist(
    subMedia,
    'https://stream.example/v/subs/en.m3u8',
  );
  assert.equal(parsed.encrypted, false);
  assert.deepEqual(parsed.segments, [
    { url: 'https://stream.example/v/subs/0.vtt', start: 0, end: 30 },
    { url: 'https://stream.example/v/subs/1.vtt', start: 30, end: 60 },
    { url: 'https://stream.example/v/subs/2.vtt', start: 60, end: 75.5 },
  ]);

  // Encrypted playlist flagged explicitly
  const encrypted = `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:10,\n0.vtt`;
  assert.deepEqual(
    parseHlsMediaPlaylist(encrypted, 'https://stream.example/subs/en.m3u8'),
    { segments: [], encrypted: true },
  );

  // Video/audio binary playlists rejected
  const videoPlaylist = `#EXTM3U\n#EXTINF:6,\nseg0.ts\n#EXTINF:6,\nseg1.ts`;
  assert.deepEqual(
    parseHlsMediaPlaylist(videoPlaylist, 'https://stream.example/video.m3u8'),
    { segments: [], encrypted: false },
  );
});

void it('windows HLS segments by start/end, caps segment count, and deduplicates boundary cues', () => {
  const segments = Array.from({ length: 40 }, (_, i) => ({
    url: `https://stream.example/${String(i)}.vtt`,
    start: i * 30,
    end: (i + 1) * 30,
  }));
  const full = selectHlsSubtitleSegments(segments, undefined, undefined, 24);
  assert.equal(full.selected.length, 24);
  assert.equal(full.truncated, true);

  const windowed = selectHlsSubtitleSegments(segments, 605, 655, 24);
  assert.equal(windowed.truncated, false);
  assert.deepEqual(
    windowed.selected.map((s) => s.start),
    [600, 630],
  );

  // Deduplicates boundary-straddling cue repeated in adjacent segments
  const deduped = dedupeSortedCues([
    { start: 29, end: 32, text: '[Music]' },
    { start: 10, end: 15, text: 'Opening' },
    { start: 29, end: 32, text: '[Music]' },
    { start: 32, end: 35, text: 'Next' },
  ]);
  assert.deepEqual(deduped, [
    { start: 10, end: 15, text: 'Opening' },
    { start: 29, end: 32, text: '[Music]' },
    { start: 32, end: 35, text: 'Next' },
  ]);
});

void it('discovers HLS tracks, ignores numbered HLS vtt chunks, filters thumbnail VTTs, and stops early on cue budget', async () => {
  const files: Record<string, { text: string; contentType: string }> = {
    'https://stream.example/master.m3u8': {
      contentType: 'application/vnd.apple.mpegurl',
      text: `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="sub-en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1000000
video.m3u8`,
    },
    'https://stream.example/sub-en.m3u8': {
      contentType: 'application/vnd.apple.mpegurl',
      text: `#EXTM3U
#EXTINF:30,
0.vtt
#EXTINF:30,
1.vtt
#EXTINF:30,
2.vtt
#EXTINF:30,
3.vtt`,
    },
    'https://stream.example/0.vtt': {
      contentType: 'text/vtt',
      text: 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nCue one\n\n00:00:29.000 --> 00:00:31.000\nOverlap\n',
    },
    'https://stream.example/1.vtt': {
      contentType: 'text/vtt',
      text: 'WEBVTT\n\n00:00:29.000 --> 00:00:31.000\nOverlap\n\n00:00:35.000 --> 00:00:40.000\nCue three\n',
    },
    'https://stream.example/2.vtt': {
      contentType: 'text/vtt',
      text: 'WEBVTT\n\n00:01:05.000 --> 00:01:10.000\nCue four\n',
    },
    'https://stream.example/3.vtt': {
      contentType: 'text/vtt',
      text: 'WEBVTT\n\n00:01:35.000 --> 00:01:40.000\nCue five\n',
    },
    'https://cdn.example/storyboard.vtt': {
      contentType: 'text/vtt',
      text: 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nsprite.jpg#xywh=0,0,160,90\n\n00:00:05.000 --> 00:00:10.000\nsprite.jpg#xywh=160,0,160,90\n',
    },
  };
  const fetched: string[] = [];
  const fetchText: FetchSubtitleText = (url) => {
    fetched.push(url);
    const hit = files[url];
    if (hit === undefined)
      return Promise.resolve({ ok: false, status: 'error' });
    return Promise.resolve({
      ok: true,
      text: hit.text,
      contentType: hit.contentType,
    });
  };

  const tracks = await discoverExternalSubtitleTracks({
    resources: [
      {
        url: 'https://stream.example/master.m3u8',
        contentType: 'application/vnd.apple.mpegurl',
      },
      // Numbered chunk should be suppressed when HLS master track exists
      { url: 'https://stream.example/0.vtt', contentType: 'text/vtt' },
      // Storyboard fetched via fetch() stays a candidate until thumbnail check
      { url: 'https://cdn.example/storyboard.vtt', contentType: 'text/vtt' },
    ],
    excludeUrls: new Set(),
    fetchText,
    untilMs: Date.now() + 5_000,
  });

  assert.equal(tracks.length, 2);
  const hlsTrack = tracks[0];
  const thumbTrack = tracks[1];
  assert.ok(hlsTrack !== undefined && thumbTrack !== undefined);
  assert.equal(hlsTrack.format, 'hls-media');
  assert.equal(hlsTrack.label, 'English');
  assert.equal(thumbTrack.url, 'https://cdn.example/storyboard.vtt');

  // Matching an empty JS-added native track hydrates index 1 cleanly
  const matched = matchExternalToNativeTrack(
    hlsTrack,
    [
      {
        index: 0,
        kind: 'metadata',
        label: 'thumbnails',
        language: '',
        hasTrackElement: false,
        cueCount: 50,
      },
      {
        index: 1,
        kind: 'subtitles',
        label: 'English',
        language: 'en',
        hasTrackElement: false,
        cueCount: null,
      },
    ],
    new Set(),
    tracks.length,
  );
  assert.equal(matched, 1);

  // Loading with maxCues: 2 stops after the first batch (3 segments) and skips 3.vtt
  fetched.length = 0;
  const loaded = await loadExternalSubtitleTrack({
    track: hlsTrack,
    fetchText,
    start: undefined,
    end: undefined,
    maxCues: 2,
    maxChars: 10_000,
    untilMs: Date.now() + 5_000,
  });
  assert.equal(loaded.status, 'loaded');
  assert.equal(loaded.truncated, true);
  assert.equal(loaded.thumbnailOnly, false);
  assert.equal(fetched.includes('https://stream.example/3.vtt'), false);
  assert.deepEqual(
    loaded.cues.map((c) => c.text),
    ['Cue one', 'Overlap', 'Cue three', 'Cue four'],
  );

  // Storyboard VTT is detected as thumbnailOnly
  const thumbCheck = await loadExternalSubtitleTrack({
    track: thumbTrack,
    fetchText,
    start: undefined,
    end: undefined,
    maxCues: 50,
    maxChars: 10_000,
    untilMs: Date.now() + 5_000,
  });
  assert.equal(thumbCheck.thumbnailOnly, true);
  assert.deepEqual(thumbCheck.cues, []);
});

void it('infers language and label from direct subtitle filenames and parses via content sniffing', () => {
  assert.deepEqual(
    inferTrackMetaFromUrl('https://cdn.example/tracks/captions.en-US.vtt'),
    { label: 'captions.en-US.vtt', language: 'en-US' },
  );
  assert.deepEqual(inferTrackMetaFromUrl('https://cdn.example/subs?lang=fr'), {
    label: 'subs',
    language: 'fr',
  });
  assert.equal(
    parseSubtitlePayload('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi', null)
      .length,
    1,
  );
});

function loadHlsTrack(options: {
  readonly url: string;
  readonly label: string;
  readonly cachedSegments?: readonly {
    readonly url: string;
    readonly start: number;
    readonly end: number;
  }[];
  readonly fetchText: FetchSubtitleText;
  readonly start?: number;
  readonly end?: number;
}) {
  return loadExternalSubtitleTrack({
    track: {
      url: options.url,
      format: 'hls-media',
      label: options.label,
      language: '',
      isDefault: false,
      isForced: false,
      ...(options.cachedSegments === undefined
        ? {}
        : { cachedSegments: options.cachedSegments }),
    },
    fetchText: options.fetchText,
    start: options.start,
    end: options.end,
    maxCues: 50,
    maxChars: 10_000,
    untilMs: Date.now() + 5_000,
  });
}

void it('handles WebVTT X-TIMESTAMP-MAP relative alignment without shifting standalone or constant-PTS streams', async () => {
  // Standalone WebVTT with X-TIMESTAMP-MAP=MPEGTS:900000 keeps playback-aligned local timestamps
  const standalone =
    'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n00:00:01.000 --> 00:00:03.000\nFirst cue\n';
  assert.equal(parseVttTimestampMap(standalone), 10);
  assert.deepEqual(parseVttOrSrt(standalone, 'vtt'), [
    { start: 1, end: 3, text: 'First cue' },
  ]);

  // HLS playlist with constant global PTS_0 (Apple bipbop style) keeps cues aligned at 0..20s
  const constantPts = await loadHlsTrack({
    url: 'https://secure.example/constant.m3u8',
    label: 'Constant',
    cachedSegments: [
      { url: 'https://secure.example/c0.vtt', start: 0, end: 10 },
      { url: 'https://secure.example/c1.vtt', start: 10, end: 20 },
    ],
    fetchText: (url) =>
      Promise.resolve({
        ok: true,
        text: url.endsWith('c0.vtt')
          ? 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n00:00:01.000 --> 00:00:02.000\nSeg0\n'
          : 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n00:00:11.000 --> 00:00:12.000\nSeg1\n',
        contentType: 'text/vtt',
        finalUrl: url,
      }),
  });
  assert.deepEqual(constantPts.cues, [
    { start: 1, end: 2, text: 'Seg0' },
    { start: 11, end: 12, text: 'Seg1' },
  ]);

  // HLS playlist with advancing per-segment MPEGTS shifts subsequent segments relative to seg 0
  const advancingPts = await loadHlsTrack({
    url: 'https://secure.example/advancing.m3u8',
    label: 'Advancing',
    cachedSegments: [
      { url: 'https://secure.example/a0.vtt', start: 0, end: 10 },
      { url: 'https://secure.example/a1.vtt', start: 10, end: 20 },
    ],
    fetchText: (url) =>
      Promise.resolve({
        ok: true,
        text: url.endsWith('a0.vtt')
          ? 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n00:00:01.000 --> 00:00:02.000\nSeg0\n'
          : 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:1800000\n\n00:00:01.000 --> 00:00:02.000\nSeg1\n',
        contentType: 'text/vtt',
        finalUrl: url,
      }),
  });
  assert.deepEqual(advancingPts.cues, [
    { start: 1, end: 2, text: 'Seg0' },
    { start: 11, end: 12, text: 'Seg1' },
  ]);
});

void it('parses TTML frameRate, frameRateMultiplier, tickRate fallback, and container begin + dur without begin', () => {
  const ttml = parseTtml(`<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:frameRate="25">
  <body begin="25t">
    <div begin="2s">
      <p begin="25f" end="50f">Frame timed</p>
      <p dur="2s">Duration only</p>
    </div>
    <p begin="1s" end="2s">Body timed</p>
  </body>
</tt>`);
  assert.deepEqual(ttml, [
    { start: 4, end: 5, text: 'Frame timed' },
    { start: 3, end: 5, text: 'Duration only' },
    { start: 2, end: 3, text: 'Body timed' },
  ]);

  const ntsc = parseTtml(`<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:frameRate="30" ttp:frameRateMultiplier="1000 1001">
  <body>
    <p begin="30f" end="60f">NTSC drop</p>
  </body>
</tt>`);
  assert.equal(ntsc.length, 1);
  assert.ok(Math.abs((ntsc[0]?.start ?? 0) - 1.001) < 1e-6);
  assert.ok(Math.abs((ntsc[0]?.end ?? 0) - 2.002) < 1e-6);
});

void it('propagates HLS skipped segments and partial failures to truncated: true and rejects thumbnail HTTP downgrade', async () => {
  // Skipped http:// segment in HTTPS HLS playlist advances clock and sets truncated: true end-to-end
  const skippedEndToEnd = await loadHlsTrack({
    url: 'https://secure.example/sub.m3u8',
    label: 'Gapped',
    start: 10,
    end: 20,
    fetchText: (url) => {
      if (url === 'https://secure.example/sub.m3u8') {
        return Promise.resolve({
          ok: true,
          text: '#EXTM3U\n#EXTINF:10,\nhttp://insecure.example/0.vtt\n#EXTINF:10,\n1.vtt\n',
          contentType: 'application/vnd.apple.mpegurl',
          finalUrl: url,
        });
      }
      if (url === 'https://secure.example/1.vtt') {
        return Promise.resolve({
          ok: true,
          text: 'WEBVTT\n\n00:00:11.000 --> 00:00:13.000\nSecond segment\n',
          contentType: 'text/vtt',
          finalUrl: url,
        });
      }
      return Promise.resolve({ ok: false, status: 'error' });
    },
  });
  assert.equal(skippedEndToEnd.status, 'loaded');
  assert.equal(skippedEndToEnd.truncated, true);
  assert.deepEqual(skippedEndToEnd.cues, [
    { start: 11, end: 13, text: 'Second segment' },
  ]);

  // HLS rejected segment advances timeline clock and sets hasSkippedSegments
  const gapped = parseHlsMediaPlaylist(
    '#EXTM3U\n#EXTINF:10,\nhttp://insecure.example/0.vtt\n#EXTINF:10,\n1.vtt\n',
    'https://secure.example/sub.m3u8',
  );
  assert.equal(gapped.hasSkippedSegments, true);
  assert.deepEqual(gapped.segments, [
    { url: 'https://secure.example/1.vtt', start: 10, end: 20 },
  ]);

  // Partial HLS segment failure marks truncated: true while preserving succeeded cues
  const partial = await loadHlsTrack({
    url: 'https://secure.example/sub.m3u8',
    label: 'Test',
    cachedSegments: [
      { url: 'https://secure.example/0.vtt', start: 0, end: 10 },
      { url: 'https://secure.example/1.vtt', start: 10, end: 20 },
    ],
    fetchText: (url) =>
      url.endsWith('0.vtt')
        ? Promise.resolve({
            ok: true,
            text: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nFirst\n',
            contentType: 'text/vtt',
            finalUrl: url,
          })
        : Promise.resolve({ ok: false, status: 'error' }),
  });
  assert.equal(partial.status, 'loaded');
  assert.equal(partial.truncated, true);
  assert.deepEqual(partial.cues, [{ start: 1, end: 2, text: 'First' }]);

  // parseThumbnailCue rejects HTTPS -> HTTP downgrade and fails closed on non-http base URLs
  for (const base of [
    'https://secure.example/thumbs.vtt',
    'about:srcdoc',
    'blob:https://secure.example/1',
    '',
  ]) {
    assert.equal(
      parseThumbnailCue(
        {
          start: 0,
          end: 5,
          text: 'http://cdn.example/sprite.jpg#xywh=0,0,160,90',
        },
        base,
      ),
      null,
      `expected http cue rejected for base=${base}`,
    );
  }
  // HTTPS cues remain allowed even from about:srcdoc, and HTTP cues remain allowed from HTTP bases
  assert.equal(
    parseThumbnailCue(
      {
        start: 0,
        end: 5,
        text: 'https://cdn.example/sprite.jpg#xywh=0,0,160,90',
      },
      'about:srcdoc',
    )?.imageUrl,
    'https://cdn.example/sprite.jpg',
  );
  assert.equal(
    parseThumbnailCue(
      {
        start: 0,
        end: 5,
        text: 'http://local.test/sprite.jpg#xywh=0,0,160,90',
      },
      'http://local.test/thumbs.vtt',
    )?.imageUrl,
    'http://local.test/sprite.jpg',
  );
  assert.equal(
    resolvePlaylistUrl('http://insecure.example/en.vtt', 'about:srcdoc'),
    null,
  );
  assert.equal(
    resolvePlaylistUrl('https://cdn.example/en.vtt', 'about:srcdoc'),
    'https://cdn.example/en.vtt',
  );
});

void it('parses TTML CDATA, comments, self-closing tags, <text> cues, and stays linear on adversarial inputs', () => {
  const richTtml = `<?xml version="1.0" encoding="UTF-8"?>
<tt:tt xmlns:tt="http://www.w3.org/ns/ttml">
  <tt:body begin="10s">
    <tt:div begin="5s"/>
    <!-- <tt:p begin="1s" end="2s">Commented out</tt:p> -->
    <tt:div begin="2s">
      <tt:p begin="1s" end="3s" tts:fontFamily="a>b">Hello <![CDATA[<world> & friends]]><tt:br/>line 2</tt:p>
      <tt:p begin="4s" end="5s"/>
      <tt:p>Untimed paragraph ignored</tt:p>
      <tt:p begin="6s" end="7s">Unclosed cue
      <tt:p>Untimed resets unclosed same tag</tt:p>
      <tt:p begin="8s" end="9s">Recovered <text>nested</text> cue</tt:p>
    </tt:div>
    <text start="1.5" dur="2.5">Transcript &amp; note</text>
  </tt:body>
</tt:tt>`;
  assert.deepEqual(parseTtml(richTtml), [
    { start: 13, end: 15, text: 'Hello <world> & friends line 2' },
    { start: 20, end: 21, text: 'Recovered nested cue' },
    { start: 11.5, end: 14, text: 'Transcript & note' },
  ]);

  // Adversarial O(N^2) triggers for legacy regex parsers complete linearly.
  const started = performance.now();
  assert.deepEqual(
    parseTtml(
      `<tt><body>${'<p begin="1s" end="2s">x'.repeat(25_000)}</body></tt>`,
    ),
    [],
  );
  assert.deepEqual(
    parseTtml(
      `<tt><body><p begin="1s" end="2s">${'<![CDATA['.repeat(25_000)}</p></body></tt>`,
    ),
    [],
  );
  assert.deepEqual(
    parseTtml(
      `<tt><body><p ${'a'.repeat(100_000)} begin="1s" end="2s">ok</p></body></tt>`,
    ),
    [{ start: 1, end: 2, text: 'ok' }],
  );
  assert.deepEqual(
    parseTtml(`<tt><body>${'<!--'.repeat(25_000)}</body></tt>`),
    [],
  );
  assert.ok(
    performance.now() - started < 1_000,
    'expected linear-time TTML parsing on adversarial inputs',
  );
});
