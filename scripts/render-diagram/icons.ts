/**
 * 100% offline inline SVG icon & visual motif registry for RKB diagrams.
 * Zero external URLs, zero CDN, clean vector paths stroked/filled in semantic accent color.
 */
import { escapeXml } from "./theme.ts";

type IconEntry = {
  box: number;
  body: string;
  motif?: boolean;
};

/**
 * Standard 24x24 icons (stroked cleanly with `stroke="{c}"` unless noted).
 */
const STANDARD_ICONS: Record<string, string> = {
  telegram:
    '<path d="M22 2 11 13" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M22 2 15 22l-4-9-9-4Z" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  bot: '<rect x="4" y="8" width="16" height="12" rx="3" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M12 4v4M9 13v2M15 13v2M2 14h2M20 14h2" stroke="{c}" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="3" r="1" fill="{c}"/>',
  brain:
    '<path d="M9.5 4A3.5 3.5 0 0 0 6 7.5c0 .3.04.6.1.9A3.5 3.5 0 0 0 4 11.5c0 1.2.6 2.2 1.5 2.9A3.5 3.5 0 0 0 9 19.5c.8 0 1.5-.3 2.1-.7.3-.2.9-.5.9-1.3V5.5C12 4.6 10.9 4 9.5 4Z" stroke="{c}" stroke-width="1.7" stroke-linejoin="round" fill="none"/><path d="M14.5 4A3.5 3.5 0 0 1 18 7.5c0 .3-.04.6-.1.9a3.5 3.5 0 0 1 2.1 3.1c0 1.2-.6 2.2-1.5 2.9a3.5 3.5 0 0 1-3.5 5.1c-.8 0-1.5-.3-2.1-.7-.3-.2-.9-.5-.9-1.3V5.5c0-.9 1.1-1.5 2.5-1.5Z" stroke="{c}" stroke-width="1.7" stroke-linejoin="round" fill="none"/><path d="M8.5 11.5h1.5M14 11.5h1.5M9.5 15h1M13.5 15h1" stroke="{c}" stroke-width="1.5" stroke-linecap="round"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2" stroke="{c}" stroke-width="1.8" fill="none"/><rect x="9.5" y="9.5" width="5" height="5" rx="0.8" stroke="{c}" stroke-width="1.5" fill="none"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" stroke="{c}" stroke-width="1.7" stroke-linecap="round"/>',
  server:
    '<rect x="3" y="3" width="18" height="7" rx="2" stroke="{c}" stroke-width="1.8" fill="none"/><rect x="3" y="14" width="18" height="7" rx="2" stroke="{c}" stroke-width="1.8" fill="none"/><circle cx="7" cy="6.5" r="1" fill="{c}"/><circle cx="7" cy="17.5" r="1" fill="{c}"/><path d="M11 6.5h6M11 17.5h6" stroke="{c}" stroke-width="1.6" stroke-linecap="round"/>',
  database:
    '<ellipse cx="12" cy="5.5" rx="8" ry="3" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M4 5.5v13c0 1.66 3.58 3 8 3s8-1.34 8-3v-13" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" stroke="{c}" stroke-width="1.8" fill="none"/>',
  redis:
    '<path d="M12 3 3 7.5l9 4.5 9-4.5Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="m3 12 9 4.5 9-4.5M3 16.5 12 21l9-4.5" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/><circle cx="12" cy="7.5" r="1.2" fill="{c}"/>',
  shield:
    '<path d="M12 2 4 5.5v6c0 5 3.4 9.5 8 10.5 4.6-1 8-5.5 8-10.5v-6Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="m9 12 2 2 4-4.5" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11" stroke="{c}" stroke-width="1.8" stroke-linecap="round" fill="none"/><circle cx="12" cy="16" r="1.3" fill="{c}"/>',
  key: '<circle cx="8" cy="12" r="4" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M12 12h9M18 12v3M21 12v2" stroke="{c}" stroke-width="1.8" stroke-linecap="round"/>',
  terminal:
    '<rect x="3" y="4" width="18" height="16" rx="2.5" stroke="{c}" stroke-width="1.8" fill="none"/><path d="m7 9 3.5 3L7 15M12.5 15h4.5" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  file: '<path d="M6 3h8l5 5v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="M14 3v5h5" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/>',
  "file-text":
    '<path d="M6 3h8l5 5v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="M14 3v5h5M8.5 12.5h7M8.5 16h7M8.5 9h2" stroke="{c}" stroke-width="1.6" stroke-linecap="round" fill="none"/>',
  "file-pdf":
    '<path d="M6 3h8l5 5v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="M14 3v5h5" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><text x="12" y="17.2" text-anchor="middle" font-family="ui-monospace, monospace" font-size="6.4" font-weight="700" fill="{c}">PDF</text>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2" stroke="{c}" stroke-width="1.8" fill="none"/><path d="m3 7 9 6 9-6" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  inbox:
    '<path d="M4 13V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7l-2 7H6Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="M4 13h4.5l1.5 2.5h4l1.5-2.5H20" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/>',
  layers:
    '<path d="M12 3 3 8l9 5 9-5Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="m3 12.5 9 5 9-5M3 16.5l9 5 9-5" stroke="{c}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  box: '<path d="M12 2.5 4 7v10l8 4.5 8-4.5V7Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="M4 7l8 4.5L20 7M12 11.5v10" stroke="{c}" stroke-width="1.7" stroke-linejoin="round" fill="none"/>',
  boxes:
    '<path d="M12 3 7 5.8v5.4L12 14l5-2.8V5.8Z" stroke="{c}" stroke-width="1.6" stroke-linejoin="round" fill="none"/><path d="M7 11.5 2.5 14v5l4.5 2.5 4.5-2.5v-5Z" stroke="{c}" stroke-width="1.6" stroke-linejoin="round" fill="none"/><path d="M17 11.5 12.5 14v5l4.5 2.5 4.5-2.5v-5Z" stroke="{c}" stroke-width="1.6" stroke-linejoin="round" fill="none"/>',
  network:
    '<rect x="9" y="3" width="6" height="5" rx="1" stroke="{c}" stroke-width="1.7" fill="none"/><rect x="3" y="16" width="6" height="5" rx="1" stroke="{c}" stroke-width="1.7" fill="none"/><rect x="15" y="16" width="6" height="5" rx="1" stroke="{c}" stroke-width="1.7" fill="none"/><path d="M12 8v4M6 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2" stroke="{c}" stroke-width="1.7" stroke-linecap="round" fill="none"/>',
  globe:
    '<circle cx="12" cy="12" r="9" stroke="{c}" stroke-width="1.8" fill="none"/><ellipse cx="12" cy="12" rx="4" ry="9" stroke="{c}" stroke-width="1.5" fill="none"/><path d="M3.5 9.5h17M3.5 14.5h17" stroke="{c}" stroke-width="1.5" stroke-linecap="round"/>',
  cloud:
    '<path d="M7 18h10.5a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.7 8.4 3.5 3.5 0 0 0 7 18Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/>',
  cloudflare:
    '<path d="M6.5 17.5h12a3.5 3.5 0 0 0 .5-7 5 5 0 0 0-9.6-1.2 3 3 0 0 0-2.9 3.7" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M5 17.5h13M13 13.5l5 0" stroke="{c}" stroke-width="1.6" stroke-linecap="round"/>',
  docker:
    '<path d="M3 13h14.5a4.5 4.5 0 0 0 3.5-2.2c-1-.7-2.2-.7-3-.2-.3-1.4-1.2-2.4-2.4-2.8-.6 1-.7 2.2-.3 3.2" stroke="{c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M3 13c0 4 3 6.5 8 6.5 4.8 0 8-2.5 9-6.5" stroke="{c}" stroke-width="1.6" stroke-linecap="round" fill="none"/><rect x="5" y="9.5" width="2.5" height="2.2" stroke="{c}" stroke-width="1.3" fill="none"/><rect x="8.2" y="9.5" width="2.5" height="2.2" stroke="{c}" stroke-width="1.3" fill="none"/><rect x="11.4" y="9.5" width="2.5" height="2.2" stroke="{c}" stroke-width="1.3" fill="none"/><rect x="8.2" y="6.6" width="2.5" height="2.2" stroke="{c}" stroke-width="1.3" fill="none"/>',
  n8n: '<circle cx="5.5" cy="12" r="2.2" stroke="{c}" stroke-width="1.7" fill="none"/><circle cx="12" cy="7.5" r="2.2" stroke="{c}" stroke-width="1.7" fill="none"/><circle cx="12" cy="16.5" r="2.2" stroke="{c}" stroke-width="1.7" fill="none"/><circle cx="18.5" cy="12" r="2.2" stroke="{c}" stroke-width="1.7" fill="none"/><path d="M7.5 10.8 10 8.8M7.5 13.2 10 15.2M14 8.8l2.5 2M14 15.2l2.5-2" stroke="{c}" stroke-width="1.6" stroke-linecap="round"/>',
  sheets:
    '<rect x="4" y="3" width="16" height="18" rx="2" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M4 9h16M4 14h16M10 9v12" stroke="{c}" stroke-width="1.5"/>',
  table:
    '<rect x="3" y="5" width="18" height="14" rx="2" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M3 10h18M3 14.5h18M9 10v9M15 10v9" stroke="{c}" stroke-width="1.5"/>',
  "git-branch":
    '<circle cx="6" cy="6" r="2.3" stroke="{c}" stroke-width="1.7" fill="none"/><circle cx="6" cy="18" r="2.3" stroke="{c}" stroke-width="1.7" fill="none"/><circle cx="18" cy="7" r="2.3" stroke="{c}" stroke-width="1.7" fill="none"/><path d="M6 8.3v7.4M18 9.3c0 3.7-2.5 5.2-6 5.2H6" stroke="{c}" stroke-width="1.7" stroke-linecap="round" fill="none"/>',
  "git-commit":
    '<circle cx="12" cy="12" r="3.5" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M3 12h5.5M15.5 12H21" stroke="{c}" stroke-width="1.8" stroke-linecap="round"/>',
  "git-pull-request":
    '<circle cx="6" cy="6" r="2.2" stroke="{c}" stroke-width="1.7" fill="none"/><circle cx="6" cy="18" r="2.2" stroke="{c}" stroke-width="1.7" fill="none"/><circle cx="18" cy="18" r="2.2" stroke="{c}" stroke-width="1.7" fill="none"/><path d="M6 8.2v7.6M13 6h3a2 2 0 0 1 2 2v7.8M15 4l-2 2 2 2" stroke="{c}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  check:
    '<path d="m5 12.5 4.5 4.5L19 7" stroke="{c}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  "check-circle":
    '<circle cx="12" cy="12" r="9" stroke="{c}" stroke-width="1.8" fill="none"/><path d="m8.2 12.3 2.6 2.6 5-5.2" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  alert:
    '<path d="M10.3 4.1 2.7 17.5A2 2 0 0 0 4.4 20.5h15.2a2 2 0 0 0 1.7-3L13.7 4.1a2 2 0 0 0-3.4 0Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="M12 9.5v4.5" stroke="{c}" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="17" r="1" fill="{c}"/>',
  "x-circle":
    '<circle cx="12" cy="12" r="9" stroke="{c}" stroke-width="1.8" fill="none"/><path d="m9 9 6 6M15 9l-6 6" stroke="{c}" stroke-width="1.8" stroke-linecap="round"/>',
  clock:
    '<circle cx="12" cy="12" r="9" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M12 7v5l3.5 2" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  timer:
    '<circle cx="12" cy="13.5" r="7.5" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M9.5 3h5M12 3v3M12 10v3.5l2.5 2" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  refresh:
    '<path d="M20 7v4h-4M4 17v-4h4" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M5.6 9A7.5 7.5 0 0 1 18 6.5L20 11M18.4 15A7.5 7.5 0 0 1 6 17.5L4 13" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  "arrow-right":
    '<path d="M5 12h14M13 6l6 6-6 6" stroke="{c}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  zap: '<path d="M13 2 4 14h7l-1 8 10-12h-7Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/>',
  wrench:
    '<path d="M14.7 6.3a4 4 0 0 0 5 5l-9.2 9.2a2.1 2.1 0 1 1-3-3l9.2-9.2a4 4 0 0 0-2-2Z" stroke="{c}" stroke-width="1.7" stroke-linejoin="round" fill="none"/>',
  settings:
    '<circle cx="12" cy="12" r="3.2" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M12 2.5v2.3M12 19.2v2.3M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.3M19.2 12h2.3M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6" stroke="{c}" stroke-width="1.8" stroke-linecap="round"/>',
  search:
    '<circle cx="11" cy="11" r="6.5" stroke="{c}" stroke-width="1.8" fill="none"/><path d="m16 16 4.5 4.5" stroke="{c}" stroke-width="1.9" stroke-linecap="round"/>',
  book: '<path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H19v18H7.5A2.5 2.5 0 0 0 5 22.5Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="M5 19.5V4.5M9 7h6M9 11h6" stroke="{c}" stroke-width="1.6" stroke-linecap="round"/>',
  sparkles:
    '<path d="M12 3l1.6 4.9L18.5 9.5l-4.9 1.6L12 16l-1.6-4.9L5.5 9.5l4.9-1.6Z" stroke="{c}" stroke-width="1.7" stroke-linejoin="round" fill="none"/><path d="M19 16v3.5M17.2 17.8h3.6M5 3.5v2.5M3.8 4.8h2.5" stroke="{c}" stroke-width="1.5" stroke-linecap="round"/>',
  user: '<circle cx="12" cy="8" r="4" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0" stroke="{c}" stroke-width="1.8" stroke-linecap="round" fill="none"/>',
  users:
    '<circle cx="9.5" cy="8.5" r="3.5" stroke="{c}" stroke-width="1.7" fill="none"/><path d="M3 19.5a6.5 6.5 0 0 1 13 0" stroke="{c}" stroke-width="1.7" stroke-linecap="round" fill="none"/><circle cx="16.5" cy="9.5" r="2.5" stroke="{c}" stroke-width="1.6" fill="none"/><path d="M17.5 14a5 5 0 0 1 3.5 4.8" stroke="{c}" stroke-width="1.6" stroke-linecap="round" fill="none"/>',
  store:
    '<path d="M4 9.5 5.5 4h13L20 9.5" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="M3.5 9.5a2.5 2.5 0 0 0 4.2 1.8 2.5 2.5 0 0 0 4.3 0 2.5 2.5 0 0 0 4.3 0 2.5 2.5 0 0 0 4.2-1.8" stroke="{c}" stroke-width="1.7" stroke-linecap="round" fill="none"/><path d="M5 12v8h14v-8M10 20v-4.5h4V20" stroke="{c}" stroke-width="1.7" stroke-linejoin="round" fill="none"/>',
  cart: '<circle cx="9" cy="20" r="1.5" stroke="{c}" stroke-width="1.7" fill="none"/><circle cx="18" cy="20" r="1.5" stroke="{c}" stroke-width="1.7" fill="none"/><path d="M3 4h2.5l2.2 10.5a1.5 1.5 0 0 0 1.5 1.2h8.5a1.5 1.5 0 0 0 1.4-1.1L21 7H6.2" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  "credit-card":
    '<rect x="3" y="5" width="18" height="14" rx="2.5" stroke="{c}" stroke-width="1.8" fill="none"/><path d="M3 10h18M7 15h4" stroke="{c}" stroke-width="1.8" stroke-linecap="round"/>',
  qr: '<rect x="3" y="3" width="7" height="7" rx="1" stroke="{c}" stroke-width="1.8" fill="none"/><rect x="14" y="3" width="7" height="7" rx="1" stroke="{c}" stroke-width="1.8" fill="none"/><rect x="3" y="14" width="7" height="7" rx="1" stroke="{c}" stroke-width="1.8" fill="none"/><rect x="5.5" y="5.5" width="2" height="2" fill="{c}"/><rect x="16.5" y="5.5" width="2" height="2" fill="{c}"/><rect x="5.5" y="16.5" width="2" height="2" fill="{c}"/><path d="M14 14h2.5v2.5M18.5 14H21v2.5M14 19h2.5M19 19h2v2" stroke="{c}" stroke-width="1.7" stroke-linecap="round" fill="none"/>',
  receipt:
    '<path d="M5 3v18l2.5-1.5L10 21l2-1.5L14 21l2.5-1.5L19 21V3l-2.5 1.5L14 3l-2 1.5L10 3 7.5 4.5Z" stroke="{c}" stroke-width="1.7" stroke-linejoin="round" fill="none"/><path d="M8.5 9h7M8.5 12.5h7M8.5 16h4" stroke="{c}" stroke-width="1.5" stroke-linecap="round"/>',
  package:
    '<path d="M12 2.5 4 7v10l8 4.5 8-4.5V7Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><path d="M4 7l8 4.5L20 7M12 11.5v10M8 4.8l8 4.5" stroke="{c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  truck:
    '<rect x="2" y="6" width="12" height="10" rx="1.5" stroke="{c}" stroke-width="1.7" fill="none"/><path d="M14 9h4.5l3 3.5V16H14Z" stroke="{c}" stroke-width="1.7" stroke-linejoin="round" fill="none"/><circle cx="7" cy="17.5" r="2" stroke="{c}" stroke-width="1.7" fill="#121212"/><circle cx="17.5" cy="17.5" r="2" stroke="{c}" stroke-width="1.7" fill="#121212"/>',
  plug: '<path d="M9 3v5M15 3v5M7 8h10v3.5a5 5 0 0 1-10 0ZM12 16.5V21" stroke="{c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  webhook:
    '<circle cx="12" cy="6" r="2.8" stroke="{c}" stroke-width="1.7" fill="none"/><circle cx="6.5" cy="17" r="2.8" stroke="{c}" stroke-width="1.7" fill="none"/><circle cx="17.5" cy="17" r="2.8" stroke="{c}" stroke-width="1.7" fill="none"/><path d="M10.5 8.5 7.8 14.3M13.5 8.5l2.7 5.8M9.3 17h5.4" stroke="{c}" stroke-width="1.7" stroke-linecap="round"/>',
  activity:
    '<path d="M3 12h4l2.5-7 5 14 2.5-7H21" stroke="{c}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  gauge:
    '<path d="M4.5 16.5a8.5 8.5 0 1 1 15 0" stroke="{c}" stroke-width="1.8" stroke-linecap="round" fill="none"/><path d="m12 13 4-4.5" stroke="{c}" stroke-width="1.9" stroke-linecap="round"/><circle cx="12" cy="13.5" r="1.6" fill="{c}"/>',
  eye: '<path d="M2.5 12s3.8-6.5 9.5-6.5S21.5 12 21.5 12s-3.8 6.5-9.5 6.5S2.5 12 2.5 12Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><circle cx="12" cy="12" r="2.7" stroke="{c}" stroke-width="1.8" fill="none"/>',
  filter:
    '<path d="M3 5h18l-7 8v6l-4-2v-4Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/>',
  play: '<path d="M7 5.5v13l11-6.5Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/>',
  workflow:
    '<rect x="3" y="4" width="6.5" height="5.5" rx="1.2" stroke="{c}" stroke-width="1.7" fill="none"/><rect x="14.5" y="4" width="6.5" height="5.5" rx="1.2" stroke="{c}" stroke-width="1.7" fill="none"/><rect x="14.5" y="14.5" width="6.5" height="5.5" rx="1.2" stroke="{c}" stroke-width="1.7" fill="none"/><path d="M9.5 6.8h5M11.5 6.8v10.5h3" stroke="{c}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  folder:
    '<path d="M3 6.5A2 2 0 0 1 5 4.5h4.2l2 2H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/>',
  rocket:
    '<path d="M12 3c3.5 1.8 5.5 5.4 5.5 10l-3.5 3.5H10L6.5 13C6.5 8.4 8.5 4.8 12 3Z" stroke="{c}" stroke-width="1.7" stroke-linejoin="round" fill="none"/><circle cx="12" cy="9.8" r="1.5" stroke="{c}" stroke-width="1.5" fill="none"/><path d="M6.5 13 4 16l3.5.5M17.5 13l2.5 3-3.5.5M10 19.5l2 2 2-2" stroke="{c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
};

/**
 * Richer multi-primitive SVG visual motifs (48x48 viewBox, scalable 32–96px).
 */
const MOTIFS: Record<string, string> = {
  "neural-net":
    '<path d="M10 12 24 8M10 12 24 24M10 24 24 8M10 24 24 24M10 24 24 40M10 36 24 24M10 36 24 40M24 8 38 16M24 24 38 16M24 24 38 32M24 40 38 32" stroke="{c}" stroke-opacity="0.45" stroke-width="1.6" stroke-linecap="round"/><circle cx="10" cy="12" r="3.5" stroke="{c}" stroke-width="1.8" fill="{c}" fill-opacity="0.18"/><circle cx="10" cy="24" r="3.5" stroke="{c}" stroke-width="1.8" fill="{c}" fill-opacity="0.18"/><circle cx="10" cy="36" r="3.5" stroke="{c}" stroke-width="1.8" fill="{c}" fill-opacity="0.18"/><circle cx="24" cy="8" r="3.5" stroke="{c}" stroke-width="1.8" fill="{c}" fill-opacity="0.22"/><circle cx="24" cy="24" r="4" stroke="{c}" stroke-width="2" fill="{c}" fill-opacity="0.28"/><circle cx="24" cy="40" r="3.5" stroke="{c}" stroke-width="1.8" fill="{c}" fill-opacity="0.22"/><circle cx="38" cy="16" r="4" stroke="{c}" stroke-width="1.9" fill="{c}" fill-opacity="0.25"/><circle cx="38" cy="32" r="4" stroke="{c}" stroke-width="1.9" fill="{c}" fill-opacity="0.25"/>',
  "agent-loop":
    '<circle cx="24" cy="24" r="16" stroke="{c}" stroke-opacity="0.3" stroke-width="2" stroke-dasharray="5 4" fill="none"/><path d="M24 8a16 16 0 0 1 14 8.2" stroke="{c}" stroke-width="2.2" stroke-linecap="round" fill="none"/><path d="m35 16.5 3.6.3-.9-3.5" stroke="{c}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M38 31.8A16 16 0 0 1 24 40" stroke="{c}" stroke-width="2.2" stroke-linecap="round" fill="none"/><path d="M10 31.8A16 16 0 0 1 10 16.2" stroke="{c}" stroke-width="2.2" stroke-linecap="round" fill="none"/><circle cx="24" cy="24" r="6.5" stroke="{c}" stroke-width="1.9" fill="{c}" fill-opacity="0.2"/><circle cx="24" cy="24" r="2.2" fill="{c}"/><circle cx="24" cy="8" r="2.6" fill="{c}"/><circle cx="38" cy="31.5" r="2.6" fill="{c}"/><circle cx="10" cy="31.5" r="2.6" fill="{c}"/>',
  "db-stack":
    '<ellipse cx="24" cy="11" rx="15" ry="5" stroke="{c}" stroke-width="2" fill="{c}" fill-opacity="0.2"/><path d="M9 11v9c0 2.8 6.7 5 15 5s15-2.2 15-5v-9" stroke="{c}" stroke-width="2" fill="{c}" fill-opacity="0.08"/><path d="M9 20v9c0 2.8 6.7 5 15 5s15-2.2 15-5v-9" stroke="{c}" stroke-width="2" fill="{c}" fill-opacity="0.12"/><path d="M9 29v9c0 2.8 6.7 5 15 5s15-2.2 15-5v-9" stroke="{c}" stroke-width="2" fill="{c}" fill-opacity="0.16"/><circle cx="15" cy="19.5" r="1.4" fill="{c}"/><circle cx="15" cy="28.5" r="1.4" fill="{c}"/><circle cx="15" cy="37.5" r="1.4" fill="{c}"/>',
  "qris-grid":
    '<rect x="5" y="5" width="38" height="38" rx="5" stroke="{c}" stroke-width="2" fill="{c}" fill-opacity="0.08"/><rect x="9" y="9" width="11" height="11" rx="1.5" stroke="{c}" stroke-width="2" fill="none"/><rect x="12.5" y="12.5" width="4" height="4" fill="{c}"/><rect x="28" y="9" width="11" height="11" rx="1.5" stroke="{c}" stroke-width="2" fill="none"/><rect x="31.5" y="12.5" width="4" height="4" fill="{c}"/><rect x="9" y="28" width="11" height="11" rx="1.5" stroke="{c}" stroke-width="2" fill="none"/><rect x="12.5" y="31.5" width="4" height="4" fill="{c}"/><rect x="28" y="28" width="3.5" height="3.5" fill="{c}"/><rect x="35" y="28" width="3.5" height="3.5" fill="{c}"/><rect x="31.5" y="31.5" width="3.5" height="3.5" fill="{c}"/><rect x="28" y="35.5" width="3.5" height="3.5" fill="{c}"/><rect x="35" y="35.5" width="3.5" height="3.5" fill="{c}"/>',
  "shield-core":
    '<path d="M24 5 9 11.5v11.8c0 9.6 6.4 17.5 15 19.7 8.6-2.2 15-10.1 15-19.7V11.5Z" stroke="{c}" stroke-width="2.1" stroke-linejoin="round" fill="{c}" fill-opacity="0.12"/><path d="M24 11 14 15.4v7.7c0 6.5 4.2 11.8 10 13.4 5.8-1.6 10-6.9 10-13.4v-7.7Z" stroke="{c}" stroke-opacity="0.55" stroke-width="1.5" stroke-linejoin="round" fill="none"/><path d="m18.5 23.5 4 4 7.5-8" stroke="{c}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  "terminal-card":
    '<rect x="4" y="8" width="40" height="32" rx="4" stroke="{c}" stroke-width="2" fill="{c}" fill-opacity="0.08"/><path d="M4 16h40" stroke="{c}" stroke-opacity="0.45" stroke-width="1.6"/><circle cx="10" cy="12" r="1.4" fill="{c}"/><circle cx="15" cy="12" r="1.4" fill="{c}" fill-opacity="0.55"/><circle cx="20" cy="12" r="1.4" fill="{c}" fill-opacity="0.3"/><path d="m11 23 5 4-5 4M20 31h14" stroke="{c}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  "pdf-doc":
    '<path d="M11 5h17l9 9v27a2 2 0 0 1-2 2H11a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" stroke="{c}" stroke-width="2" stroke-linejoin="round" fill="{c}" fill-opacity="0.1"/><path d="M28 5v9h9" stroke="{c}" stroke-width="2" stroke-linejoin="round" fill="{c}" fill-opacity="0.18"/><rect x="13" y="21" width="22" height="10" rx="2" stroke="{c}" stroke-width="1.6" fill="{c}" fill-opacity="0.18"/><text x="24" y="28.6" text-anchor="middle" font-family="ui-monospace, monospace" font-size="8.2" font-weight="700" fill="{c}">PDF</text><path d="M14 36h20M14 39.5h13" stroke="{c}" stroke-opacity="0.65" stroke-width="1.6" stroke-linecap="round"/>',
  "envelope-match":
    '<rect x="5" y="13" width="30" height="22" rx="3" stroke="{c}" stroke-width="2" fill="{c}" fill-opacity="0.1"/><path d="m5 16 15 10 15-10" stroke="{c}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/><circle cx="36" cy="31" r="8" stroke="{c}" stroke-width="2" fill="#121212"/><path d="m32.5 31 2.4 2.4 4.6-4.8" stroke="{c}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  "container-pod":
    '<path d="M24 5 8 14v20l16 9 16-9V14Z" stroke="{c}" stroke-width="2" stroke-linejoin="round" fill="{c}" fill-opacity="0.1"/><path d="M8 14l16 9 16-9M24 23v20" stroke="{c}" stroke-width="1.8" stroke-linejoin="round" fill="none"/><rect x="13" y="22" width="7" height="5" rx="0.8" stroke="{c}" stroke-width="1.4" fill="{c}" fill-opacity="0.22"/><rect x="28" y="22" width="7" height="5" rx="0.8" stroke="{c}" stroke-width="1.4" fill="{c}" fill-opacity="0.22"/>',
  "pipeline-wave":
    '<rect x="4" y="18" width="9" height="12" rx="2" stroke="{c}" stroke-width="1.9" fill="{c}" fill-opacity="0.16"/><rect x="19.5" y="18" width="9" height="12" rx="2" stroke="{c}" stroke-width="1.9" fill="{c}" fill-opacity="0.24"/><rect x="35" y="18" width="9" height="12" rx="2" stroke="{c}" stroke-width="1.9" fill="{c}" fill-opacity="0.16"/><path d="M13 24h6.5M28.5 24H35" stroke="{c}" stroke-width="2" stroke-linecap="round"/><path d="M8 12c6-4 10 4 16 0s10 4 16 0M8 36c6-4 10 4 16 0s10 4 16 0" stroke="{c}" stroke-opacity="0.4" stroke-width="1.5" stroke-linecap="round" fill="none"/>',
  "state-ring":
    '<circle cx="24" cy="24" r="15" stroke="{c}" stroke-opacity="0.35" stroke-width="2.2" fill="none"/><circle cx="24" cy="9" r="4" stroke="{c}" stroke-width="2" fill="#121212"/><circle cx="39" cy="24" r="4" stroke="{c}" stroke-width="2" fill="{c}" fill-opacity="0.25"/><circle cx="24" cy="39" r="4" stroke="{c}" stroke-width="2" fill="#121212"/><circle cx="9" cy="24" r="4" stroke="{c}" stroke-width="2" fill="{c}" fill-opacity="0.25"/><path d="m21.5 24 2 2 4-4.5" stroke="{c}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
};

const ICON_REGISTRY: Record<string, IconEntry> = {
  ...Object.fromEntries(Object.entries(STANDARD_ICONS).map(([k, body]) => [k, { box: 24, body }])),
  ...Object.fromEntries(
    Object.entries(MOTIFS).map(([k, body]) => [k, { box: 48, body, motif: true }]),
  ),
};

const PELE_ALIASES: Record<string, string> = {
  envelope: "mail",
  cog: "settings",
  warning: "alert",
  robot: "bot",
  qrcode: "qr",
  "diagram-project": "workflow",
  sheet: "sheets",
  db: "database",
  pdf: "file-pdf",
  "shield-halved": "shield",
  gear: "settings",
  bolt: "zap",
  "circle-check": "check-circle",
  "circle-xmark": "x-circle",
};

export const ICON_NAMES: readonly string[] = Object.freeze(Object.keys(ICON_REGISTRY));

export function hasIcon(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(ICON_REGISTRY, name);
}

export function renderIcon(name: string, x: number, y: number, size: number, color: string): string {
  const entry = ICON_REGISTRY[name];
  if (!entry) {
    throw new Error(`Unknown icon or motif: "${name}".`);
  }
  const safeColor = escapeXml(color);
  const scale = size / entry.box;
  const content = entry.body.replaceAll("{c}", safeColor);
  return `<g transform="translate(${x}, ${y}) scale(${scale.toFixed(4)})">${content}</g>`;
}

export function resolvePeleIcon(name: string): string | null {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/^fa-(?:solid|brands|regular):/, "")
    .replace(/^fa:/, "")
    .replace(/^fa-/, "");
  const canonical = hasIcon(cleaned) ? cleaned : PELE_ALIASES[cleaned];
  if (!canonical) return null;
  const entry = ICON_REGISTRY[canonical];
  if (!entry) return null;
  return entry.body.replaceAll("{c}", "currentColor");
}
