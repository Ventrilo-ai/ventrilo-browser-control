// What a person sees right after connecting an AI app, in Monitor and on /setup.

/** Where to start a chat, for apps that run on the web. */
export const appStartUrls: Readonly<Partial<Record<string, string>>> = {
  Claude: 'https://claude.ai/new',
  ChatGPT: 'https://chatgpt.com/',
};

export const starterPrompts = [
  'Use Ventrilo to compare the 3 best-rated standing desks under $500 on Amazon and Wayfair, then pick one',
  'Use Ventrilo to find a hotel in Lisbon for 2 nights next weekend, under $150 a night, on Booking.com',
  'Use Ventrilo to open Hacker News and give me a one-line summary of today’s top 10 stories',
] as const;
