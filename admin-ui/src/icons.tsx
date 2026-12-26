import type { ReactNode } from 'react';

const shapes = {
  world: <><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></>,
  tag: <><path d="M3 4a1 1 0 0 1 1-1h8l9 9-9 9-9-9Z" /><circle cx="8" cy="8" r="1.3" /></>,
  users: <><circle cx="9.4" cy="7.2" r="3.1" /><path d="M3.5 20v-1.4a5.9 5.9 0 0 1 11.8 0V20M16.2 4.5a3 3 0 0 1 0 5.8m1.6 3.2a4.9 4.9 0 0 1 2.7 4.4V20" /></>,
  settings: <><path d="M4 6.5h7.5m4 0H20M4 12h3m4 0h9M4 17.5h11m4 0h1" /><circle cx="13.5" cy="6.5" r="2" /><circle cx="9" cy="12" r="2" /><circle cx="17" cy="17.5" r="2" /></>,
  template: <path d="M12 3.5H6.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V13M8 13h3.5M8 16.5h6m4.2-13a4.2 4.2 0 0 0 3.3 3.3 4.2 4.2 0 0 0-3.3 3.3 4.2 4.2 0 0 0-3.3-3.3 4.2 4.2 0 0 0 3.3-3.3Z" />,
  ticket: <path d="M5 5.5h14A1.5 1.5 0 0 1 20.5 7v2a3 3 0 0 0 0 6v2a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 17v-2a3 3 0 0 0 0-6V7A1.5 1.5 0 0 1 5 5.5Zm8.5 3v.4m0 2.9v.4m0 2.9v.4" />,
  phone: <><rect x="6.2" y="3" width="11.6" height="18" rx="2.6" /><path d="M10 6h4m-3.2 12h2.4" /><rect x="9.2" y="9.3" width="5.6" height="5.7" rx="1.2" /></>,
  operations: <path d="M4 11v2a2 2 0 0 0 2 2h3l2 4m-2-4 8 4V5L9 9H6a2 2 0 0 0-2 2Zm16-2v6" />,
  logs: <><rect x="5" y="4" width="14" height="16" rx="2" /><path d="M8.5 8.5h7m-7 3.5h7m-7 3.5h4" /></>,
  chat: <><path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3v-4.5A2 2 0 0 1 3 15V6a2 2 0 0 1 2-2Z" /><path d="M7 9h10m-10 4h7" /></>,
  chevron: <path d="m6 9 6 6 6-6" />,
  left: <path d="m15 6-6 6 6 6" />,
  right: <path d="m9 6 6 6-6 6" />,
  plus: <path d="M12 5v14M5 12h14" />,
  logout: <path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4m4-12 4 4-4 4m-5-4h9" />,
  search: <><circle cx="10.5" cy="10.5" r="5.5" /><path d="m15 15 4.5 4.5" /></>,
  refresh: <><path d="M20 8v-4m0 4h-4a7.75 7.75 0 1 0 2.7 8.2" /><path d="m20 8-2-2" /></>,
  server: <><rect x="4" y="3.5" width="16" height="7" rx="1.5" /><rect x="4" y="13.5" width="16" height="7" rx="1.5" /><path d="M7.5 7h.1m-.1 10h.1M12 7h5m-5 10h5" /></>,
  workflow: <><rect x="8" y="3" width="8" height="5" rx="1" /><rect x="3" y="16" width="7" height="5" rx="1" /><rect x="14" y="16" width="7" height="5" rx="1" /><path d="M12 8v4m-5.5 4v-4h11v4" /></>,
  brain: <><path d="M12 6a4 4 0 0 0-7 1 3.5 3.5 0 0 0-1 6 4 4 0 0 0 4 6 4 4 0 0 0 4-3V6Zm0 0a4 4 0 0 1 7 1 3.5 3.5 0 0 1 1 6 4 4 0 0 1-4 6 4 4 0 0 1-4-3" /><path d="M6 11h3m6 0h3M8 15l4-3 4 3" /></>,
  database: <><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0" /></>,
  cpu: <><rect x="5" y="5" width="14" height="14" rx="2" /><rect x="9" y="9" width="6" height="6" rx="1" /><path d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3" /></>,
  audio: <path d="M3 11v2m4-6v10m5-14v18m5-14v10m4-6v2" />,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>,
} satisfies Record<string, ReactNode>;

export function Icon({ name, size = 18 }: { name: keyof typeof shapes; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
      {shapes[name]}
    </svg>
  );
}
