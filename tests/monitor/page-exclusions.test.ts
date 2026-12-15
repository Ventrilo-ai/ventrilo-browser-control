import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  emptyPageExclusions,
  matchesPageExclusions,
  pageExclusionSettingsSchema,
  pageExclusionsSchema,
  pruneInvalidPageExclusions,
  storedPageExclusionPolicySchema,
  storedPageExclusionsSchema,
  unwrapExclusionUrl,
} from '../../src/monitor/index.ts';

void it('matches either DNS root-dot spelling for a domain and its subdomains', () => {
  for (const domain of ['Private.Example', 'Private.Example.']) {
    const rules = pageExclusionsSchema.parse({ domains: [domain], pages: [] });
    assert.deepEqual(rules.domains, ['private.example']);
    for (const host of [
      'private.example',
      'private.example.',
      'sub.private.example',
      'sub.private.example.',
    ])
      assert.equal(
        matchesPageExclusions(new URL(`https://${host}/path`), rules),
        true,
      );
    for (const host of ['notprivate.example', 'private.example.other'])
      assert.equal(
        matchesPageExclusions(new URL(`https://${host}/path`), rules),
        false,
      );
  }
});

void it('matches domain rules against the origin of a blob document', () => {
  const rules = pageExclusionsSchema.parse({
    domains: ['private.example.'],
    pages: [],
  });
  assert.equal(
    matchesPageExclusions(
      new URL('blob:https://sub.private.example./local-document'),
      rules,
    ),
    true,
  );
  assert.equal(
    matchesPageExclusions(
      new URL('blob:https://ordinary.example/local-document'),
      rules,
    ),
    false,
  );
  assert.equal(
    matchesPageExclusions(new URL('blob:null/local-document'), rules),
    false,
  );
});

void it('only excludes the configured origin and path for a specific page', () => {
  const rules = pageExclusionsSchema.parse({
    domains: [],
    pages: ['https://example.test/hidden'],
  });
  for (const url of [
    'https://example.test/hidden?q=123#top',
    'https://example.test./hidden',
    'https://example.test.:443/hidden?q=1',
    'https://example.test/hidden/',
    'https://example.test//hidden///',
    'https://example.test/%68idden',
    'https://example.test/%68%69dden/',
    'http://example.test/hidden',
    'http://example.test:80/hidden/',
  ])
    assert.equal(matchesPageExclusions(new URL(url), rules), true, url);
  for (const url of [
    'https://example.test/visible',
    'https://example.test/hidden/sub',
    'https://example.test/hidden%2Fsub',
    'https://other.example.test/hidden',
    'https://example.test:8443/hidden',
    'https://example.test.:8443/hidden',
    'http://example.test:8080/hidden',
  ])
    assert.equal(matchesPageExclusions(new URL(url), rules), false, url);

  // Trailing DNS root dot on exact-page rules canonicalizes while preserving explicit ports.
  const portRules = pageExclusionsSchema.parse({
    domains: [],
    pages: [
      'https://example.test./hidden/',
      'https://example.test.:8443//hidden///',
    ],
  });
  assert.deepEqual(portRules.pages, [
    'https://example.test/hidden',
    'https://example.test:8443/hidden',
  ]);
  assert.equal(
    matchesPageExclusions(
      new URL('https://example.test:8443/hidden'),
      portRules,
    ),
    true,
  );
  assert.equal(
    matchesPageExclusions(
      new URL('https://example.test.:8443/hidden/'),
      portRules,
    ),
    true,
  );
  assert.equal(
    matchesPageExclusions(
      new URL('http://example.test:8443/hidden'),
      portRules,
    ),
    false,
  );
  assert.equal(
    matchesPageExclusions(
      new URL('https://example.test:9443/hidden'),
      portRules,
    ),
    false,
  );

  assert.equal(
    pageExclusionsSchema.safeParse({
      domains: ['example.test/path'],
      pages: [],
    }).success,
    false,
  );
  assert.equal(
    pageExclusionsSchema.safeParse({
      domains: [],
      pages: ['https://example.test/hidden?q=123'],
    }).success,
    false,
  );
});

void it('rejects leading, bare, and consecutive dots while supporting IDNA punycode, IPv6, and IPv4-mapped IPv6', () => {
  for (const invalid of [
    '.example.com',
    'example..com',
    'example.com..',
    '.',
    '..',
    '。example.com',
    'example。。com',
    'example.com:8080',
    '[::1]:8080',
    '[::1',
    '::1]',
    'user@example.com',
    'ex%61mple.com',
  ])
    assert.equal(
      pageExclusionsSchema.safeParse({ domains: [invalid], pages: [] }).success,
      false,
      invalid,
    );

  // IDNA Unicode domains canonicalize to punycode and match Unicode/ASCII URLs.
  const idnRules = pageExclusionsSchema.parse({
    domains: ['München.de.', 'münchen.de'],
    pages: ['https://münchen.de/geheim/'],
  });
  assert.deepEqual(idnRules.domains, ['xn--mnchen-3ya.de']);
  assert.deepEqual(idnRules.pages, ['https://xn--mnchen-3ya.de/geheim']);
  assert.equal(
    matchesPageExclusions(new URL('https://münchen.de/page'), idnRules),
    true,
  );
  assert.equal(
    matchesPageExclusions(
      new URL('https://sub.xn--mnchen-3ya.de/page'),
      idnRules,
    ),
    true,
  );

  // IPv6 and IPv4-mapped IPv6 normalize consistently across domain and exact-page rules.
  const ipRules = pageExclusionsSchema.parse({
    domains: ['[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '127.0.0.1'],
    pages: [
      'https://[0:0:0:0:0:0:0:1]/admin/',
      'https://[::ffff:127.0.0.1]/vault',
    ],
  });
  assert.deepEqual(ipRules.domains, ['[::1]', '127.0.0.1']);
  assert.deepEqual(ipRules.pages, [
    'https://[::1]/admin',
    'https://127.0.0.1/vault',
  ]);
  for (const url of [
    'https://[::1]/anything',
    'https://[0:0:0:0:0:0:0:1]/anything',
    'https://127.0.0.1/anything',
    'https://[::ffff:127.0.0.1]/anything',
    'https://[::ffff:7f00:1]/anything',
  ])
    assert.equal(matchesPageExclusions(new URL(url), ipRules), true, url);

  const exactIpRules = pageExclusionsSchema.parse({
    domains: [],
    pages: ['https://127.0.0.1/vault'],
  });
  assert.equal(
    matchesPageExclusions(
      new URL('https://[::ffff:127.0.0.1]/vault/'),
      exactIpRules,
    ),
    true,
  );
  assert.equal(
    matchesPageExclusions(
      new URL('http://[::ffff:7f00:1]//%76ault'),
      exactIpRules,
    ),
    true,
  );
  assert.equal(
    matchesPageExclusions(new URL('https://127.0.0.1/public'), exactIpRules),
    false,
  );

  // Reserved %2F stays distinct from '/' while unreserved ASCII escapes decode and hex case normalizes.
  const encodedRules = pageExclusionsSchema.parse({
    domains: [],
    pages: ['https://example.test/a%2fb/%7euser'],
  });
  assert.deepEqual(encodedRules.pages, ['https://example.test/a%2Fb/~user']);
  assert.equal(
    matchesPageExclusions(
      new URL('https://example.test/a%2Fb/~user/'),
      encodedRules,
    ),
    true,
  );
  assert.equal(
    matchesPageExclusions(
      new URL('https://example.test/a/b/~user'),
      encodedRules,
    ),
    false,
  );

  // Tolerant stored/wire schemas read legacy dot-malformed entries and unknown
  // future fields without throwing, while strict write schemas reject them and
  // pruneInvalidPageExclusions cleans them out cleanly.
  const legacyRaw = {
    domains: [
      '.dead-legacy.example',
      '.',
      '..',
      'a..b.example',
      'good.example',
    ],
    pages: [
      'https://.dead-legacy.example/a',
      'https://a..b.example/x',
      'https://example.test/account/',
    ],
    futureExtensionField: true,
  };
  assert.equal(pageExclusionsSchema.safeParse(legacyRaw).success, false);
  const parsedStored = storedPageExclusionsSchema.parse(legacyRaw);
  assert.deepEqual(parsedStored, {
    domains: [
      '.dead-legacy.example',
      '.',
      '..',
      'a..b.example',
      'good.example',
    ],
    pages: [
      'https://.dead-legacy.example/a',
      'https://a..b.example/x',
      'https://example.test/account',
    ],
  });
  const storedPolicy = storedPageExclusionPolicySchema.parse({
    revision: 3,
    exclusions: legacyRaw,
    futurePolicyMeta: 'ok',
  });
  assert.equal(storedPolicy.revision, 3);
  assert.deepEqual(storedPolicy.exclusions, parsedStored);
  const settings = pageExclusionSettingsSchema.parse({
    policy: { revision: 3, exclusions: legacyRaw, futurePolicyMeta: 'ok' },
    generation: '00000000-0000-4000-8000-000000000001',
    futureSettingsMeta: 1,
  });
  assert.deepEqual(settings.policy.exclusions, parsedStored);
  assert.deepEqual(pruneInvalidPageExclusions(parsedStored), {
    domains: ['good.example'],
    pages: ['https://example.test/account'],
  });

  // Legacy malformed rules remain inert when matching live URLs while valid
  // rules in the same list continue matching normally.
  assert.equal(
    matchesPageExclusions(
      new URL('https://example.test/account'),
      parsedStored,
    ),
    true,
  );
  assert.equal(
    matchesPageExclusions(
      new URL('https://dead-legacy.example/'),
      parsedStored,
    ),
    false,
  );
  assert.equal(
    matchesPageExclusions(
      new URL('https://.dead-legacy.example/a'),
      parsedStored,
    ),
    false,
  );
});

void it('unwraps view-source and filesystem wrappers up to four layers and fails closed past the cap', () => {
  const rules = pageExclusionsSchema.parse({
    domains: ['private.example'],
    pages: ['https://example.test:8443/hidden'],
  });
  const domainOnlyRules = pageExclusionsSchema.parse({
    domains: ['private.example'],
    pages: [],
  });
  const pageOnlyRules = pageExclusionsSchema.parse({
    domains: [],
    pages: ['https://example.test:8443/hidden'],
  });
  for (const url of [
    'view-source:https://private.example/secret?x=1#frag',
    'view-source:https://sub.private.example./secret',
    'view-source:blob:https://private.example./local-doc',
    'filesystem:https://private.example/temporary/notes.txt',
    'view-source:https://example.test.:8443/hidden?q=1',
    'filesystem:https://example.test.:8443/hidden',
    'view-source:view-source:view-source:view-source:https://private.example/four',
    'view-source:filesystem:view-source:filesystem:https://private.example/mixed',
  ])
    assert.equal(matchesPageExclusions(new URL(url), rules), true, url);

  const fourLayers = unwrapExclusionUrl(
    new URL(
      'view-source:view-source:view-source:view-source:https://private.example/four',
    ),
  );
  assert.equal(fourLayers.kind, 'resolved');
  assert.equal(fourLayers.url.href, 'https://private.example/four');

  // Exceeding the 4-layer unwrap cap reports depth-exceeded and fails closed when any rule exists.
  const fiveLayersPrivate = new URL(
    'view-source:view-source:view-source:view-source:view-source:https://private.example/five',
  );
  const fiveLayersOrdinary = new URL(
    'view-source:view-source:view-source:view-source:view-source:https://ordinary.example/five',
  );
  assert.deepEqual(unwrapExclusionUrl(fiveLayersPrivate), {
    kind: 'depth-exceeded',
  });
  assert.equal(matchesPageExclusions(fiveLayersPrivate, rules), true);
  assert.equal(matchesPageExclusions(fiveLayersOrdinary, rules), true);
  assert.equal(
    matchesPageExclusions(fiveLayersOrdinary, domainOnlyRules),
    true,
  );
  assert.equal(matchesPageExclusions(fiveLayersOrdinary, pageOnlyRules), true);
  assert.equal(
    matchesPageExclusions(fiveLayersPrivate, emptyPageExclusions),
    false,
  );

  assert.equal(
    matchesPageExclusions(
      new URL('view-source:https://ordinary.example/public'),
      rules,
    ),
    false,
  );
  assert.deepEqual(unwrapExclusionUrl(new URL('view-source:not-a-url')), {
    kind: 'malformed',
  });
  assert.equal(
    matchesPageExclusions(new URL('view-source:not-a-url'), rules),
    false,
  );
});
