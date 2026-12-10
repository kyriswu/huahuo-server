import type { ReactNode } from 'react';

const shapes = {
  users: <><circle cx="9" cy="8" r="3" /><path d="M3.5 20v-2a5.5 5.5 0 0 1 11 0v2M16 5.5a3 3 0 0 1 0 5.8M20.5 20v-2a5.5 5.5 0 0 0-3-4.9" /></>,
  settings: <><path d="M4 6h5m4 0h7M4 12h10m4 0h2M4 18h3m4 0h9" /><circle cx="11" cy="6" r="2" /><circle cx="16" cy="12" r="2" /><circle cx="9" cy="18" r="2" /></>,
  template: <><rect x="5" y="3.5" width="14" height="17" rx="2" /><path d="M9 8h6m-6 4h6m-6 4h3" /></>,
  ticket: <path d="M3 6h18v4a2 2 0 0 0 0 4v4H3v-4a2 2 0 0 0 0-4V6Zm11 3v1m0 4v1" />,
  image: <><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="8" cy="10" r="1.5" /><path d="m5 17 4-4 3 3 4-6 5 6" /></>,
  phone: <><rect x="6" y="2.5" width="12" height="19" rx="2.5" /><path d="M10 18.5h4" /></>,
  sidebar: <><rect x="3" y="4.5" width="18" height="15" rx="2" /><path d="M9 4.5v15m7-11-3 3.5 3 3.5" /></>,
  logout: <path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4m4-12 4 4-4 4m-5-4h9" />,
  search: <><circle cx="10.5" cy="10.5" r="5.5" /><path d="m15 15 4.5 4.5" /></>,
  refresh: <><path d="M20 8v-4m0 4h-4a7.75 7.75 0 1 0 2.7 8.2" /><path d="m20 8-2-2" /></>,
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
