#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import {
  PAGE_KEYS,
  runStepsInputSchema,
  type RunStepsInput,
} from '../src/browser-bridge/index.ts';
import { runVerifyCwsCli } from '../scripts/verify-cws.ts';
import {
  formatNativeStatus,
  formatPageResult,
  runInit,
  sendNativeAction,
} from './actions.ts';
import { startLocalServer } from './local-server.ts';
import { runMcpStdio } from './mcp-stdio.ts';
import { startNativeHost } from './native-host.ts';
import { uninstallNativeHostManifests } from './native-messaging.ts';
import { runPair } from './pair.ts';
import {
  localCliEnableUrl,
  npxCommand,
  quoteShellPath,
  readPackageMeta,
  resolvePackageRoot,
} from './paths.ts';
import { runRemove } from './remove.ts';
import { formatSetupSummary, runSetup } from './setup.ts';

const batchExample = `run-steps <view> '[{"action":"write","label":"City","text":"Oslo"},{"action":"click","label":"Preview"}]'`;

function parseView(value: string | undefined): string {
  const view = z.uuid().safeParse(value);
  if (!view.success)
    throw new Error(
      'Expected a view ID. Run see <tab> with the numeric tab ID, then pass the view from the image result.',
    );
  return view.data;
}

function parseSteps(
  view: string,
  raw: string | undefined,
): RunStepsInput['steps'] {
  const usage = `Pass one JSON array of 1–8 steps, each with an "action" field. Example: ${batchExample}`;
  if (raw === undefined) throw new Error(usage);
  let steps: unknown;
  try {
    steps = JSON.parse(raw);
  } catch (cause) {
    throw new Error(usage, { cause });
  }
  const parsed = runStepsInputSchema.safeParse({ view, steps });
  if (!parsed.success) {
    // Only print fixed contract guidance, never user-provided field contents.
    const rule = parsed.error.issues.find(
      (issue) => issue.code === 'custom' && issue.path.length === 0,
    );
    throw new Error(
      rule?.message ??
        `${usage} Use label or x/y for click/write, text for write, and a supported key (${PAGE_KEYS.join(', ')}) for key.`,
    );
  }
  return parsed.data.steps;
}

function printHelp(command?: string): void {
  const header =
    'Ventrilo Browser Control CLI\nUsage: ventrilo-browser-control';
  if (command === 'init') {
    console.log(`${header} init [--no-open] [--home <dir>]
Install the Chrome Web Store extension and Enable Local CLI in one profile at ${localCliEnableUrl}.
Use --no-open to choose the profile yourself. Verify with tabs.`);
    return;
  }
  console.log(`${header} <command> [options]`);
  if (!command) {
    console.log(`
Choose one route:
  init    Direct CLI. Enable Local CLI in one Chrome profile, then check tabs.
  setup   Local MCP with Monitor and Replay. Follow the printed steps.`);
  }
  if (!command || isDirectCommand(command)) {
    console.log(`
Direct CLI:
  status                                  Check the Local CLI bridge
  tabs                                    List open Chrome tabs as JSON
  see <tab> [--mode image|text] [--out f] Read text or save a PNG and view ID (default)
  click <view> <x> <y> [--out f]          Click pictured coordinates in a view
  write <view> <x> <y> <text> [--out f]   Replace an editable field in a view
  scroll <view> <x> <y> <dir> [--out f]   Scroll up|down|left|right at coordinates
  open <url>                              Open a URL in a new background tab
  navigate <tab> <url>                    Navigate an existing tab to a URL
  close <tab...>                          Close one or more tab IDs
  press-key <view> <x> <y> <key>          Press Enter|Escape|Backspace|Delete|Arrow* at coordinates
  run-steps <view> <steps-json>           Run 1-8 known click/write/key/read_text steps
  Match a familiar tab first. For reading use see <tab> --mode text (field values omitted).
  For actions use see <tab>, inspect image_path and use the latest view ID.`);
    if (command === 'run-steps') {
      console.log(`  In run-steps, unique labels resolve in order on visible top-page controls.
  Batch writes need native fields. Stop before navigation or waiting for a new control.
    ventrilo-browser-control ${batchExample}
  For ambiguous or missing labels, use pictured x/y. Put coordinates before labels or read_text.
  A key follows a click or write, e.g. {"action":"key","key":"Enter"}. Stop at decisions.
  Check state and steps[].input even on exit 0. A read_text step sends no input.
  If stopped, inspect page.image_path. Verify sent or unknown input before continuing.
  A not_sent step did not send input.
  Resume only unfinished work with page.view.
  If the view is missing or stale, run see <tab> again. Verify the final result on the page.`);
    } else {
      console.log(
        '  See run-steps --help for examples and how to resume a partial batch.',
      );
    }
  }
  if (!command || (isLifecycleCommand(command) && command !== 'remove')) {
    console.log(`
Local MCP:
  setup [--open]       Prepare the unpacked extension and print client settings
  start [--pair]       Run the local server. Add --pair to pair Chrome.
  pair                 Pair Chrome on this computer with a running server
  mcp-stdio            Let an MCP client start or reuse the local server
  --extension-dir <dir>  Override the unpacked folder for setup, start or mcp-stdio
  --open                 Open the extension folder after setup
  --rotate-key           Replace the access key during setup
  --no-open              Choose the Chrome profile yourself for init, start --pair or pair`);
  }
  if (!command || command === 'remove') {
    console.log(`
  remove      Clear both local modes including keys, captures and host registration
  verify      Check the Web Store package against a build ZIP
  -v, --version          Show CLI version
  -h, --help             Show command help`);
  }
  console.log('  --home <dir>           Override ~/.ventrilo');
}

const DIRECT_COMMANDS = [
  'status',
  'tabs',
  'see',
  'click',
  'write',
  'scroll',
  'open',
  'navigate',
  'close',
  'press-key',
  'run-steps',
] as const;

type DirectCommand = (typeof DIRECT_COMMANDS)[number];

const LIFECYCLE_COMMANDS = [
  'init',
  'native-host',
  'setup',
  'start',
  'pair',
  'mcp-stdio',
  'remove',
] as const;

type LifecycleCommand = (typeof LIFECYCLE_COMMANDS)[number];

const DIRECT_COMMAND_SET: ReadonlySet<string> = new Set(DIRECT_COMMANDS);
const LIFECYCLE_COMMAND_SET: ReadonlySet<string> = new Set(LIFECYCLE_COMMANDS);

type CliCommand =
  | { readonly kind: 'direct'; readonly name: DirectCommand }
  | { readonly kind: 'lifecycle'; readonly name: LifecycleCommand };

function isDirectCommand(value: string): value is DirectCommand {
  return DIRECT_COMMAND_SET.has(value);
}

function isLifecycleCommand(value: string): value is LifecycleCommand {
  return LIFECYCLE_COMMAND_SET.has(value);
}

function resolveCommand(raw: string): CliCommand | null {
  if (isDirectCommand(raw)) return { kind: 'direct', name: raw };
  if (isLifecycleCommand(raw)) return { kind: 'lifecycle', name: raw };
  return null;
}

function parseIntArg(raw: string | undefined, label: string): number {
  const num = Number(raw);
  if (raw === undefined || !Number.isInteger(num) || num < 0) {
    throw new Error(`Invalid ${label}: expected a non-negative integer.`);
  }
  return num;
}

function parseNumberArg(raw: string | undefined, label: string): number {
  const num = Number(raw);
  if (raw === undefined || !Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid ${label}: expected a non-negative number.`);
  }
  return num;
}

async function runDirectAction(
  command: DirectCommand,
  positionals: readonly string[],
  options: {
    readonly homeDir?: string | undefined;
    readonly mode?: string | undefined;
    readonly out?: string | undefined;
  },
): Promise<void> {
  const target = { homeDir: options.homeDir };
  const formatOptions = { homeDir: options.homeDir };
  switch (command) {
    case 'status': {
      const result = await sendNativeAction({ type: 'status' }, target);
      console.log(JSON.stringify(formatNativeStatus(result), null, 2));
      return;
    }
    case 'tabs': {
      const result = await sendNativeAction({ type: 'tabs' }, target);
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case 'see': {
      const tab = parseIntArg(positionals[0], 'tab');
      const mode = options.mode ?? 'image';
      if (mode !== 'text' && mode !== 'image')
        throw new Error('Use see <tab> --mode text or --mode image.');
      const result = await sendNativeAction(
        { type: 'see_page', tab, mode },
        target,
      );
      const formatted =
        mode === 'image'
          ? await formatPageResult(result, options.out, formatOptions)
          : result;
      console.log(JSON.stringify(formatted, null, 2));
      return;
    }
    case 'click': {
      const view = parseView(positionals[0]);
      const x = parseNumberArg(positionals[1], 'x');
      const y = parseNumberArg(positionals[2], 'y');
      const result = await sendNativeAction(
        { type: 'click', view, x, y },
        target,
      );
      console.log(
        JSON.stringify(
          await formatPageResult(result, options.out, formatOptions),
          null,
          2,
        ),
      );
      return;
    }
    case 'write': {
      const view = parseView(positionals[0]);
      const x = parseNumberArg(positionals[1], 'x');
      const y = parseNumberArg(positionals[2], 'y');
      const text = positionals.slice(3).join(' ');
      if (text === '') throw new Error('Usage: write <view> <x> <y> <text>');
      const result = await sendNativeAction(
        { type: 'write', view, x, y, text },
        target,
      );
      console.log(
        JSON.stringify(
          await formatPageResult(result, options.out, formatOptions),
          null,
          2,
        ),
      );
      return;
    }
    case 'scroll': {
      const view = parseView(positionals[0]);
      const x = parseNumberArg(positionals[1], 'x');
      const y = parseNumberArg(positionals[2], 'y');
      const direction = z
        .enum(['up', 'down', 'left', 'right'])
        .parse(positionals[3]);
      const result = await sendNativeAction(
        { type: 'scroll', view, x, y, direction },
        target,
      );
      console.log(
        JSON.stringify(
          await formatPageResult(result, options.out, formatOptions),
          null,
          2,
        ),
      );
      return;
    }
    case 'open': {
      const url = z.url().parse(positionals[0]);
      const result = await sendNativeAction({ type: 'open_link', url }, target);
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case 'navigate': {
      const tab = parseIntArg(positionals[0], 'tab');
      const url = z.url().parse(positionals[1]);
      const result = await sendNativeAction(
        { type: 'navigate_tab', tab, url },
        target,
      );
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case 'close': {
      if (positionals.length === 0)
        throw new Error('Usage: close <tab> [tab...]');
      const tabs = positionals.map((raw) => parseIntArg(raw, 'tab'));
      const result = await sendNativeAction(
        { type: 'close_tabs', tabs },
        target,
      );
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case 'press-key': {
      const view = parseView(positionals[0]);
      const x = parseNumberArg(positionals[1], 'x');
      const y = parseNumberArg(positionals[2], 'y');
      const key = z.enum(PAGE_KEYS).safeParse(positionals[3]);
      if (!key.success)
        throw new Error(`Expected a supported key (${PAGE_KEYS.join(', ')}).`);
      const result = await sendNativeAction(
        { type: 'press_key', view, x, y, key: key.data },
        target,
      );
      console.log(
        JSON.stringify(
          await formatPageResult(result, options.out, formatOptions),
          null,
          2,
        ),
      );
      return;
    }
    case 'run-steps': {
      const view = parseView(positionals[0]);
      const steps = parseSteps(view, positionals[1]);
      const result = await sendNativeAction(
        { type: 'run_steps', view, steps },
        target,
      );
      console.log(
        JSON.stringify(
          await formatPageResult(result, options.out, formatOptions),
          null,
          2,
        ),
      );
      return;
    }
  }
}

async function pairChrome(
  homeDir: string | undefined,
  noOpen: boolean,
): Promise<void> {
  const result = await runPair({ homeDir, open: !noOpen });
  if (result.opened) {
    console.log('Pairing opened in your default browser.');
  } else {
    console.log(
      `Open this private link in Chrome within 60 seconds:\n${result.url}`,
    );
  }
}

async function run(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === undefined || command === '--help' || command === '-h') {
    printHelp();
    return;
  }
  if (command === '--version' || command === '-v') {
    const pkg = await readPackageMeta(resolvePackageRoot());
    console.log(`${pkg.name} ${pkg.version}`);
    return;
  }
  if (command === 'verify') {
    await runVerifyCwsCli(rest);
    return;
  }

  const resolved = resolveCommand(command);
  if (resolved === null) {
    throw new Error(`Unknown command: ${command}. Run with --help for usage.`);
  }

  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      pair: { type: 'boolean', default: false },
      home: { type: 'string' },
      'extension-dir': { type: 'string' },
      mode: { type: 'string' },
      out: { type: 'string' },
      open: { type: 'boolean', default: false },
      'no-open': { type: 'boolean', default: false },
      'rotate-key': { type: 'boolean', default: false },
      'skip-extension-check': { type: 'boolean', default: false },
    },
  });

  if (values.help) {
    printHelp(command);
    return;
  }
  if (values.pair && command !== 'start')
    throw new Error('Use --pair with start.');

  if (resolved.kind === 'direct') {
    await runDirectAction(resolved.name, positionals, {
      homeDir: values.home,
      mode: values.mode,
      out: values.out,
    });
    return;
  }

  switch (resolved.name) {
    case 'init': {
      const result = await runInit({
        cliEntrypoint: fileURLToPath(import.meta.url),
        homeDir: values.home,
        open: !values['no-open'],
      });
      const homeFlag =
        values.home === undefined
          ? ''
          : ` --home ${quoteShellPath(values.home)}`;
      console.log('Local CLI host installed.');
      if (homeFlag)
        console.log(`Append${homeFlag} to CLI commands copied from Chrome.`);
      if (
        process.platform === 'linux' &&
        !result.manifestPaths.some((path) => path.includes('/chromium/'))
      )
        console.log(
          'Using Chromium? Launch it once and rerun init to register the host.',
        );
      console.log(
        `${result.opened ? 'Opened in your default browser' : 'Open in Chrome'}: ${result.enableUrl}`,
      );
      console.log(
        'Install the Store extension if needed, then choose Enable Local CLI and allow access.',
      );
      console.log(
        `Check for a familiar tab with ${npxCommand} -y @ventrilo-ai/browser-control tabs${homeFlag}`,
      );
      return;
    }
    case 'native-host': {
      const host = await startNativeHost({ homeDir: values.home });
      const stop = (): void => {
        void host.close().finally(() => {
          process.exit(0);
        });
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      process.stdin.once('end', stop);
      await new Promise(() => undefined);
      return;
    }
    case 'setup': {
      const result = await runSetup({
        homeDir: values.home,
        extensionDir: values['extension-dir'],
        open: values.open,
        rotateKey: values['rotate-key'],
      });
      console.log(formatSetupSummary(result));
      return;
    }
    case 'start': {
      const server = await startLocalServer({
        homeDir: values.home,
        extensionDir: values['extension-dir'],
        skipExtensionCheck: values['skip-extension-check'],
      });
      const stop = (): void => {
        void server.stop().finally(() => {
          process.exit(0);
        });
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      console.log(
        `Ventrilo local server listening at ${server.url}. Keep this terminal open.`,
      );
      if (values.pair) {
        try {
          await pairChrome(values.home, values['no-open']);
        } catch (cause) {
          await server.stop();
          throw cause;
        }
        console.log(
          'Choose Connect this browser if prompted, then add Ventrilo to your MCP client. With stdio, close this terminal after quitting the app.',
        );
      }
      await new Promise(() => undefined);
      return;
    }
    case 'pair':
      await pairChrome(values.home, values['no-open']);
      return;
    case 'mcp-stdio': {
      await runMcpStdio({
        homeDir: values.home,
        extensionDir: values['extension-dir'],
        skipExtensionCheck: values['skip-extension-check'],
      });
      return;
    }
    case 'remove': {
      const manifests = await uninstallNativeHostManifests({
        homeDir: values.home,
      });
      const result = await runRemove({ homeDir: values.home });
      const dirStatus = result.removedParentDir
        ? `Removed ${result.removedDir}`
        : `Cleaned Ventrilo files in ${result.removedDir} (kept directory because non-Ventrilo files remain or directory was absent)`;
      const manifestStatus =
        manifests.removedManifestPaths.length > 0
          ? ` and ${String(manifests.removedManifestPaths.length)} matching Native Messaging manifest(s)`
          : '';
      console.log(`${dirStatus}${manifestStatus}.`);
      console.log(
        'Also remove the unpacked Ventrilo extension from chrome://extensions if installed.',
      );
      return;
    }
  }
}

try {
  await run();
} catch (cause: unknown) {
  console.error(cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
}
