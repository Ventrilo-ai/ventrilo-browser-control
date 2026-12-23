// Plain words for observed browser and file operations.
const activities: Readonly<Record<string, string>> = {
  connect: 'Getting set up',
  browsers: 'Getting set up',
  tabs: 'Checking open tabs',
  see_page: 'Looking at the page',
  find_text: 'Searching the page',
  click: 'Clicking',
  click_points: 'Clicking',
  click_sequence: 'Clicking through steps',
  drag: 'Dragging',
  scroll: 'Scrolling',
  seek_video: 'Scrubbing a video',
  inspect_video: 'Inspecting a video',
  sample_video: 'Sampling video frames',
  write: 'Typing',
  write_fields: 'Filling in a form',
  press_key: 'Pressing a key',
  run_steps: 'Working through steps',
  upload_file: 'Attaching a file to the page',
  receive_file: 'Checking file transfer from ChatGPT',
  receive_file_bytes: 'Checking local file transfer',
  open_link: 'Opening a page',
  navigate_tab: 'Navigating the tab',
  reload_tab: 'Reloading the page',
  close_tabs: 'Closing tabs',
  request_help: 'Asking you for help',
  wait_for_help: 'Waiting for you',
  cancel_help: 'Withdrew a help request',
};

/** Plain words for a browser operation or reported tool name. */
export function describeActivity(operation: string): string {
  const known =
    activities[
      operation
        .trim()
        .toLowerCase()
        .replaceAll(/[\s-]+/gu, '_')
    ];
  if (known !== undefined) return known;
  const words = operation.trim().replaceAll('_', ' ');
  return words === ''
    ? 'Working'
    : words.charAt(0).toUpperCase() + words.slice(1);
}
