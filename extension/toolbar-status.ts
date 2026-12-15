export type ToolbarIcons = Readonly<
  Record<'connected' | 'disconnected', Record<number, string>>
>;

/** Chrome decodes icon files asynchronously, so writes must finish in order. */
export function createToolbarStatus(
  action: Pick<typeof chrome.action, 'setIcon' | 'setTitle'>,
  icons: ToolbarIcons,
): (connected: boolean, title: string) => Promise<void> {
  let pending = Promise.resolve();
  let revision = 0;
  return (connected, title) => {
    const requested = ++revision;
    const update = pending.then(async () => {
      if (requested !== revision) return;
      const results = await Promise.allSettled([
        action.setIcon({
          path: icons[connected ? 'connected' : 'disconnected'],
        }),
        action.setTitle({ title }),
      ]);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure !== undefined)
        throw new Error('A toolbar action update failed.', {
          cause: failure.reason,
        });
    });
    pending = update.catch(() => undefined);
    return update;
  };
}
