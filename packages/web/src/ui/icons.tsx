import type { SVGProps } from 'react';

type P = SVGProps<SVGSVGElement>;
const base = { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true } as const;
const stroke = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

/** Function flow: a call leading to two more. */
export const FlowIcon = (p: P) => (
  <svg {...base} {...p}>
    <rect x="1.5" y="6" width="4" height="4" rx="1" {...stroke} />
    <rect x="10.5" y="2" width="4" height="4" rx="1" {...stroke} />
    <rect x="10.5" y="10" width="4" height="4" rx="1" {...stroke} />
    <path d="M5.5 8h2.25M7.75 4v8M7.75 4h2.75M7.75 12h2.75" {...stroke} />
  </svg>
);

export const ChevronIcon = (p: P) => (
  <svg {...base} {...p}>
    <path d="M6 4l4 4-4 4" {...stroke} />
  </svg>
);
export const FolderIcon = (p: P) => (
  <svg {...base} {...p}>
    <path
      d="M1.75 4.25c0-.7.55-1.25 1.25-1.25h3l1.5 1.5h5.5c.7 0 1.25.55 1.25 1.25v6.5c0 .7-.55 1.25-1.25 1.25H3c-.7 0-1.25-.55-1.25-1.25z"
      {...stroke}
    />
  </svg>
);
export const FileIcon = (p: P) => (
  <svg {...base} {...p}>
    <path
      d="M4 1.75h5l3.25 3.25v8.75c0 .3-.25.5-.5.5H4c-.3 0-.5-.2-.5-.5V2.25c0-.3.2-.5.5-.5z M9 1.75V5h3.25"
      {...stroke}
    />
  </svg>
);
export const LinkBadge = (p: P) => (
  <svg width={10} height={10} viewBox="0 0 16 16" aria-hidden {...p}>
    <path
      d="M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 013.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 014.5 9l1-1"
      {...stroke}
      strokeWidth={2}
    />
  </svg>
);
export const NewFileIcon = (p: P) => (
  <svg {...base} {...p}>
    <path
      d="M8.5 1.75H4c-.3 0-.5.2-.5.5v11.5c0 .3.2.5.5.5h7.75c.25 0 .5-.2.5-.5V6.5 M10 2.5v4 M8 4.5h4"
      {...stroke}
    />
  </svg>
);
export const NewFolderIcon = (p: P) => (
  <svg {...base} {...p}>
    <path
      d="M14.25 8v3.75c0 .7-.55 1.25-1.25 1.25H3c-.7 0-1.25-.55-1.25-1.25v-7.5C1.75 3.55 2.3 3 3 3h3l1.5 1.5H9 M12 2v4 M10 4h4"
      {...stroke}
    />
  </svg>
);
export const RefreshIcon = (p: P) => (
  <svg {...base} {...p}>
    <path d="M13 8a5 5 0 11-1.5-3.55 M13 2.5v2.5h-2.5" {...stroke} />
  </svg>
);
export const CollapseIcon = (p: P) => (
  <svg {...base} {...p}>
    <path d="M4 6.5l4-3 4 3 M4 12.5l4-3 4 3" {...stroke} />
  </svg>
);
export const UploadIcon = (p: P) => (
  <svg {...base} {...p}>
    <path
      d="M8 10.5V2.5 M4.75 5.75L8 2.5l3.25 3.25 M2.5 10.5v2c0 .55.45 1 1 1h9c.55 0 1-.45 1-1v-2"
      {...stroke}
    />
  </svg>
);
export const SearchIcon = (p: P) => (
  <svg {...base} {...p}>
    <path d="M7 12A5 5 0 107 2a5 5 0 000 10z M10.6 10.6L14 14" {...stroke} />
  </svg>
);
export const PlayIcon = (p: P) => (
  <svg {...base} {...p}>
    <path d="M5 3.5v9l7-4.5z" {...stroke} />
  </svg>
);
export const GearIcon = (p: P) => (
  <svg {...base} {...p}>
    <path
      d="M8 10a2 2 0 100-4 2 2 0 000 4z M13 8a5 5 0 00-.1-1l1.4-1.1-1.3-2.2-1.7.6a5 5 0 00-1.7-1L9.3 1.5H6.7l-.3 1.8a5 5 0 00-1.7 1l-1.7-.6L1.7 5.9 3.1 7a5 5 0 000 2l-1.4 1.1L3 12.3l1.7-.6a5 5 0 001.7 1l.3 1.8h2.6l.3-1.8a5 5 0 001.7-1l1.7.6 1.3-2.2L12.9 9c.07-.33.1-.66.1-1z"
      {...stroke}
      strokeWidth={1.2}
    />
  </svg>
);
export const CloseIcon = (p: P) => (
  <svg {...base} width={14} height={14} {...p}>
    <path d="M4 4l8 8M12 4l-8 8" {...stroke} />
  </svg>
);
