const zones = {
  composition:
    '^src/(?:(?:development/)?main\\.ts|cloudflare\\.d\\.ts|cloudflare-workers\\.d\\.ts|monitor-assets\\.d\\.ts)$',
  analytics: '^src/analytics/',
  feedback: '^src/feedback/',
  signIn: '^src/sign-in/',
  bridge: '^src/browser-bridge/',
  monitor: '^src/monitor/',
  extension: '^extension/(?!dom-capture/|offscreen/|agents/|files/)',
  localFiles: '^extension/files/',
  agentUi: '^extension/agents/',
  capture: '^extension/dom-capture/',
  offscreen: '^extension/offscreen/',
  mcp: '^src/mcp/',
  files: '^src/files/',
  storedFiles: '^src/stored-files/',
  evals: '^evals/',
  cli: '^cli/',
  tests: '^tests/',
  tooling: '^(?:scripts/|eslint\\.config\\.mjs$|\\.dependency-cruiser\\.mjs$)',
};

const ownedPaths = Object.values(zones);

/** @satisfies {import('dependency-cruiser').IConfiguration} */
export default {
  forbidden: [
    {
      name: 'monitor-views-consume-surface-contract',
      severity: 'error',
      from: {
        path: '^extension/agents/.*\\.tsx$',
        pathNot: '^extension/agents/page\\.tsx$',
      },
      to: { path: '^extension/agents/(?:app|host)\\.ts$' },
    },
    {
      name: 'monitor-host-sdk-stays-in-adapter',
      severity: 'error',
      from: {
        path: '^extension/agents/',
        pathNot: '^extension/agents/app\\.ts$',
      },
      to: { path: '(?:^|/)node_modules/@modelcontextprotocol/ext-apps/' },
    },
    {
      name: 'stored-file-contracts-are-pure',
      severity: 'error',
      from: {
        path: '^src/stored-files/contracts\\.ts$',
      },
      to: {
        path: '^(?:src|scripts|extension|evals|tests)/',
      },
    },
    {
      name: 'no-cycles',
      severity: 'error',
      from: {},
      to: {
        circular: true,
      },
    },
    {
      name: 'no-unresolved-imports',
      severity: 'error',
      from: {},
      to: {
        couldNotResolve: true,
      },
    },
    {
      name: 'no-unregistered-importers',
      severity: 'error',
      from: {
        path: '^(?:src|scripts|cli|extension|evals|tests)/',
        pathNot: ownedPaths,
      },
      to: {},
    },
    {
      name: 'no-unregistered-dependencies',
      severity: 'error',
      from: {},
      to: {
        path: '^(?:src|scripts|cli|extension|evals|tests)/',
        pathNot: ownedPaths,
      },
    },
    {
      name: 'no-unregistered-isolated-modules',
      severity: 'error',
      from: {
        path: '^(?:src|scripts|cli|extension|evals|tests)/',
        pathNot: ownedPaths,
        orphan: true,
      },
      to: {},
    },
    {
      name: 'no-undeclared-packages',
      severity: 'error',
      from: {},
      to: {
        dependencyTypes: ['npm-no-pkg', 'npm-unknown'],
      },
    },
  ],
  allowedSeverity: 'error',
  allowed: [
    {
      from: { path: '^src/development/main\\.ts$' },
      to: { path: '^src/main\\.ts$' },
    },
    {
      from: { path: zones.analytics },
      to: { path: '(?:^|/)node_modules/zod/' },
    },
    {
      from: { path: zones.feedback },
      to: {
        path: '(?:^|/)node_modules/(?:zod/|@cloudflare/workers-types/index\\.ts$)|^cloudflare:workers$|^src/feedback/',
      },
    },
    {
      from: { path: zones.mcp },
      to: { path: '^src/feedback/index\\.ts$' },
    },
    {
      from: { path: zones.composition },
      to: { path: '^src/feedback/inbox\\.ts$' },
    },
    {
      from: {
        path: '^src/(?:main|monitor/(?:app|contracts)|browser-bridge/(?:usage|server|monitor)|mcp/(?:usage|index)|sign-in/index)\\.ts$|^tests/',
      },
      to: { path: '^src/analytics/index\\.ts$' },
    },
    {
      from: { path: zones.composition },
      to: { path: '^cloudflare:workers$' },
    },
    {
      from: {
        path: '^src/browser-bridge/file-relay\\.ts$',
      },
      to: { path: '^src/stored-files/contracts\\.ts$' },
    },
    {
      from: { path: '^src/stored-files/storage\\.ts$' },
      to: { path: '^src/stored-files/contracts\\.ts$' },
    },
    {
      from: {
        path: zones.mcp,
      },
      to: {
        path: '^src/stored-files/contracts\\.ts$',
      },
    },
    {
      from: {
        path: '^src/stored-files/index\\.ts$',
      },
      to: {
        path: '^src/stored-files/(?:contracts|storage)\\.ts$',
      },
    },
    {
      from: {
        path: zones.storedFiles,
      },
      to: {
        path: '(?:^|/)node_modules/zod/',
      },
    },
    {
      from: {
        path: zones.composition,
      },
      to: {
        path: '^src/stored-files/index\\.ts$',
      },
    },
    {
      from: {
        path: '^src/browser-bridge/server\\.ts$',
      },
      to: {
        path: '^src/stored-files/index\\.ts$',
      },
    },
    {
      from: {
        path: '^src/browser-bridge/contracts\\.ts$',
      },
      to: {
        path: '^src/stored-files/contracts\\.ts$',
      },
    },
    {
      from: {
        path: '^src/main\\.ts$',
      },
      to: {
        path: '^dist/monitor/(?:index\\.html|app\\.html|page\\.(?:js|css))\\.txt$',
      },
    },
    {
      from: { path: '^src/main\\.ts$' },
      to: { path: '^plugins/ventrilo/assets/icon\\.svg$' },
    },
    {
      from: { path: '^src/sign-in/index\\.ts$' },
      to: { path: '^dist/setup/browser\\.js\\.txt$' },
    },
    {
      from: { path: '^src/main\\.ts$' },
      to: { path: '^dist/setup/(?:browser-uninstall|local-cli)\\.js\\.txt$' },
    },
    {
      from: {
        path: '^extension/agents/(?:client\\.ts|(?:monitor|page|page-exclusion-settings)\\.tsx)$',
      },
      to: { path: '^src/sign-in/browser-identity\\.ts$' },
    },
    {
      from: {
        path: '^src/sign-in/(?:browser-identity|browser-page|connected-apps|index|pages)\\.ts$',
      },
      to: { path: '^src/monitor/index\\.ts$' },
    },
    {
      from: {
        path: zones.agentUi,
      },
      to: {
        path: zones.agentUi,
      },
    },
    {
      from: {
        path: zones.agentUi,
      },
      to: {
        path: '(?:^|/)node_modules/(?:react/|react-dom/|@modelcontextprotocol/ext-apps/)',
      },
    },
    {
      from: {
        path: zones.agentUi,
      },
      to: {
        path: '(?:^|/)node_modules/zod/',
      },
    },
    {
      from: {
        path: zones.agentUi,
      },
      to: {
        path: '^extension/(?:agent-activity|agent-pointer)\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/service-worker\\.ts$',
      },
      to: {
        path: '^extension/(?:agent-activity|agent-tab-groups|server-origin|file-retention|consent-record|account-data|browser-recovery|browser-installation|local-cli-control|socket-messages|tab-listing|tab-residency|toolbar-status)\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/(?:browser-installation|local-cli-control|local-cli)\\.ts$',
      },
      to: { path: '^src/sign-in/local-cli-contracts\\.ts$' },
    },
    {
      from: { path: '^extension/local-cli\\.ts$' },
      to: {
        path: '^(?:src/sign-in/local-cli-ui|extension/local-cli-control)\\.ts$',
      },
    },
    {
      from: { path: '^extension/local-cli-control\\.ts$' },
      to: {
        path: '^extension/(?:browser-installation|native-bridge|page-privacy)\\.ts$',
      },
    },
    {
      from: { path: '^extension/page-privacy\\.ts$' },
      to: { path: '^src/monitor/index\\.ts$' },
    },
    {
      from: {
        path: '^extension/(?:file-retention|browser-installation|consent|socket-messages)\\.ts$',
      },
      to: {
        path: '^src/monitor/index\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/(?:service-worker|dom-capture/(?:index|navigation|background-media|live-overlay)|tab-links)\\.ts$',
      },
      to: {
        path: '^extension/page-privacy\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/live-overlay(?:-page)?\\.ts$',
      },
      to: {
        path: '^extension/agent-pointer\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/consent\\.ts$',
      },
      to: {
        path: '^extension/(?:consent-record|server-origin)\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/(?:consent-record|account-data|browser-recovery|browser-installation|local-cli-control|page-privacy)\\.ts$',
      },
      to: {
        path: '(?:^|/)node_modules/zod/',
      },
    },
    {
      from: {
        path: '^extension/(?:agent-tab-groups|tab-residency)\\.ts$',
      },
      to: {
        path: '^src/monitor/index\\.ts$|(?:^|/)node_modules/zod/',
      },
    },
    {
      from: {
        path: zones.monitor,
      },
      to: {
        path: zones.monitor,
      },
    },
    {
      from: {
        path: zones.monitor,
      },
      to: {
        path: '(?:^|/)node_modules/(?:zod/|@cloudflare/workers-types/index\\.ts$)',
      },
    },
    {
      from: {
        path: zones.bridge,
      },
      to: {
        path: '^src/monitor/index\\.ts$',
      },
    },
    {
      from: {
        path: '^src/browser-bridge/(?:server|monitor)\\.ts$',
      },
      to: {
        path: '^src/monitor/store\\.ts$',
      },
    },
    {
      from: {
        path: zones.mcp,
      },
      to: {
        path: '^src/monitor/index\\.ts$',
      },
    },
    {
      from: {
        path: zones.agentUi,
      },
      to: {
        path: '^src/monitor/index\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/service-worker\\.ts$',
      },
      to: {
        path: '^src/monitor/index\\.ts$',
      },
    },
    {
      from: {
        path: zones.composition,
      },
      to: {
        path: '^src/(?:sign-in/index|mcp/index|monitor/index|browser-bridge/(?:index|server))\\.ts$',
      },
    },
    {
      from: {
        path: zones.composition,
      },
      to: {
        path: '(?:^|/)node_modules/@cloudflare/workers-types/index\\.ts$',
      },
    },
    {
      from: {
        path: zones.signIn,
      },
      to: {
        path: zones.signIn,
      },
    },
    {
      // The build packages ui/tokens.css and ui/local-cli.css as Worker text assets.
      from: { path: '^src/sign-in/pages\\.ts$' },
      to: { path: '^dist/setup/(?:tokens|local-cli)\\.css\\.txt$' },
    },
    {
      from: {
        path: '^src/sign-in/access-key\\.ts$',
      },
      to: {
        path: '^(?:node:)?crypto$',
        dependencyTypes: ['core'],
      },
    },
    {
      from: {
        path: '^src/browser-bridge/(?:server|routing-token)\\.ts$',
      },
      to: {
        path: '^src/sign-in/access-key\\.ts$',
      },
    },
    {
      from: {
        path: zones.signIn,
      },
      to: {
        path: '(?:^|/)node_modules/(?:zod|jose|@cloudflare/workers-oauth-provider)/',
      },
    },
    {
      from: {
        path: zones.mcp,
      },
      to: {
        path: zones.mcp,
      },
    },
    {
      from: {
        path: zones.mcp,
      },
      to: {
        path: '^src/files/index\\.ts$',
      },
    },
    {
      from: {
        path: '^src/browser-bridge/(?:contracts|file-uploads)\\.ts$',
      },
      to: {
        path: '^src/files/index\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/(?:index|messages)\\.ts$',
      },
      to: {
        path: '^src/files/index\\.ts$',
      },
    },
    {
      from: {
        path: zones.files,
      },
      to: {
        path: '(?:^|/)node_modules/zod/',
      },
    },
    {
      from: {
        path: zones.mcp,
      },
      to: {
        path: '^src/browser-bridge/index\\.ts$',
      },
    },
    {
      from: {
        path: zones.mcp,
      },
      to: {
        path: '(?:^|/)node_modules/(?:zod/|@modelcontextprotocol/server/|@modelcontextprotocol/ext-apps/|agents/dist/mcp/server/)',
      },
    },
    {
      from: {
        path: zones.bridge,
      },
      to: {
        path: zones.bridge,
      },
    },
    {
      from: {
        path: zones.bridge,
      },
      to: {
        path: '(?:^|/)node_modules/(?:zod/|@cloudflare/workers-types/index\\.ts$)',
      },
    },
    {
      from: {
        path: '^extension/(?:service-worker|account-data|socket-messages|native-bridge|tab-links|tab-listing|dom-capture/(?:index|navigation|text|messages|page|video))\\.ts$',
      },
      to: {
        path: '^src/browser-bridge/index\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/native-bridge\\.ts$',
      },
      to: {
        path: '(?:^|/)node_modules/zod/',
      },
    },
    {
      from: {
        path: '^extension/service-worker\\.ts$',
      },
      to: {
        path: '^extension/(?:dom-capture/index|tab-links|monitor-captures|files/index|native-bridge)\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/service-worker\\.ts$',
      },
      to: {
        path: '^extension/content-lifecycle\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/content-lifecycle\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/index\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/index\\.ts$',
      },
      to: {
        path: '^extension/tab-links\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/(?:index|page|page-entry|video|offscreen|renderer|raster|resources|scheduler|popup|upload|snapshot|live-overlay|live-overlay-page|url-exclusions)\\.ts$|^extension/dom-capture/snapshot/',
      },
      to: {
        path: '^extension/dom-capture/messages\\.ts$',
      },
    },
    {
      from: { path: '^extension/dom-capture/pdf\\.ts$' },
      to: {
        path: '^extension/dom-capture/(?:messages|element-members)\\.ts$|(?:^|/)node_modules/pdfjs-dist/build/pdf(?:\\.worker)?\\.mjs$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/page-entry\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/(?:build|fields|page|page-id|page-loads|text|video)\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/page\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/video\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/index\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/(?:page|scheduler|popup|popup-limits|upload|tab-lock|monitor-queue|build|lifecycle|resources|navigation|background-media|live-overlay)\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/live-overlay(?:-page)?\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/build\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/bootstrap\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/(?:scheduler|build|page-loads)\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/(?:load-recorder|snapshot|video)\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/document-loads\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/(?:document-loads|video)\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/video-subtitles\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/(?:index|page|text|snapshot/serialize)\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/fields\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/(?:fields|live-overlay-page|page|raster|snapshot|text|video)\\.ts$|^extension/dom-capture/snapshot/',
      },
      to: {
        path: '^extension/dom-capture/element-members\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/(?:snapshot|video)\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/url-exclusions\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/renderer\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/raster\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/(?:resources|video)\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/snapshot/resource-rules\\.ts$',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/snapshot(?:\\.ts$|/)',
      },
      to: {
        path: '^extension/dom-capture/(?:snapshot/|(?:build|page-loads)\\.ts$)',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/messages\\.ts$',
      },
      to: {
        path: '(?:^|/)node_modules/zod/',
      },
    },
    {
      from: {
        path: '^extension/dom-capture/index\\.ts$',
      },
      to: {
        path: '^extension/offscreen/index\\.ts$',
      },
    },
    {
      from: {
        path: zones.cli,
      },
      to: {
        path: zones.cli,
      },
    },
    {
      from: {
        path: zones.cli,
      },
      to: {
        path: '^src/sign-in/access-key\\.ts$|^scripts/verify-cws\\.ts$',
      },
    },
    {
      from: { path: '^cli/index\\.ts$' },
      to: { path: '^src/browser-bridge/index\\.ts$' },
    },
    {
      from: {
        path: zones.cli,
      },
      to: {
        dependencyTypes: ['core', 'npm', 'npm-dev', 'npm-optional'],
      },
    },
    {
      from: {
        path: zones.tooling,
      },
      to: {
        path: zones.tooling,
      },
    },
    {
      from: {
        path: '^scripts/self-host\\.ts$',
      },
      to: {
        path: '^src/sign-in/access-key\\.ts$',
      },
    },
    {
      from: {
        path: zones.evals,
      },
      to: {
        path: zones.evals,
      },
    },
    {
      from: { path: '^tests/onboarding/worker\\.ts$' },
      to: { path: '^wrangler(?:\\.self-host)?\\.json$' },
    },
    {
      from: {
        path: zones.tests,
      },
      to: {
        path: '^(?:src|cli|extension|evals|tests|scripts)/',
      },
    },
    {
      from: {
        path: zones.tests,
      },
      to: {
        dependencyTypes: ['core', 'npm', 'npm-dev', 'npm-optional'],
      },
    },
    {
      from: {
        path: '^evals/(?:fidelity|capture-paths)/worker/service-worker\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/index\\.ts$',
      },
    },
    {
      from: {
        path: '^evals/capture-paths/worker/service-worker\\.ts$',
      },
      to: {
        path: '^extension/page-privacy\\.ts$',
      },
    },
    {
      from: {
        path: '^evals/fidelity/worker/hit\\.ts$',
      },
      to: {
        path: '^extension/dom-capture/(?:raster|messages)\\.ts$',
      },
    },
    {
      from: {
        path: zones.evals,
      },
      to: {
        dependencyTypes: ['core', 'npm', 'npm-dev', 'npm-optional'],
      },
    },
    {
      from: {
        path: zones.tooling,
      },
      to: {
        dependencyTypes: ['core', 'npm', 'npm-dev', 'npm-optional'],
      },
    },
    {
      from: {
        path: zones.localFiles,
      },
      to: {
        path: zones.localFiles,
      },
    },
    {
      from: {
        path: zones.localFiles,
      },
      to: {
        path: '^src/stored-files/contracts\\.ts$',
      },
    },
    {
      from: {
        path: zones.localFiles,
      },
      to: {
        path: '(?:^|/)node_modules/zod/',
      },
    },
    {
      from: {
        path: zones.monitor,
      },
      to: {
        path: '^src/stored-files/contracts\\.ts$',
      },
    },
    {
      from: {
        path: zones.composition,
      },
      to: {
        path: '(?:^|/)node_modules/zod/',
      },
    },
  ],
  options: {
    // Provided by the Workers runtime, alongside Node's ordinary built-ins.
    builtInModules: { add: ['cloudflare:workers'] },
    doNotFollow: {
      path: 'node_modules|^dist/(?:monitor|setup)/',
    },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'node', 'default'],
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: 'tsconfig.json',
    },
  },
};
