// Platform section shell. Mounts the breadcrumb trail + Schema.org
// BreadcrumbList structured data above every /dashboard/platform route,
// including the section index — one shared insertion point instead of
// copy-pasting into each page.
//
// Scoped to this segment by Next's layout nesting: nothing outside
// app/dashboard/platform/** renders these breadcrumbs, so dashboard and
// marketing routes are untouched.

import type { ReactNode } from 'react';
import { PlatformBreadcrumbs } from '@/app/components/PlatformBreadcrumbs';

export default function PlatformLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <div
        className="platform-breadcrumb-bar"
        style={{ padding: '1.25rem 1.75rem 0', maxWidth: 1400 }}
      >
        <PlatformBreadcrumbs />
      </div>
      {children}
      <style>{`
        /* Mirror .dashboard-page-container's mobile gutter so the
           breadcrumb stays aligned with page content below 640px. */
        @media (max-width: 640px) {
          .platform-breadcrumb-bar { padding: 1rem 0.85rem 0 !important; }
        }
      `}</style>
    </>
  );
}
