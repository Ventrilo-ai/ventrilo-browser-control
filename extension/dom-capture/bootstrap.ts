import { runPageScheduler } from './scheduler.ts';
import { contentRuntimeNamespace, schedulerBuild } from './build.ts';
import { installPageLoads } from './page-loads.ts';

// Before any page script, so the page-world listeners hold native methods.
installPageLoads(contentRuntimeNamespace);

void runPageScheduler(
  { type: 'install' },
  schedulerBuild,
  contentRuntimeNamespace,
)
  .then((result: unknown) => {
    if (
      typeof result !== 'object' ||
      result === null ||
      !('ok' in result) ||
      result.ok !== true
    )
      console.error('Ventrilo page runtime installation failed.', result);
  })
  .catch((cause: unknown) => {
    console.error(
      new Error('Ventrilo page runtime installation failed.', { cause }),
    );
  });
