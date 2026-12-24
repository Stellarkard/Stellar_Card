// Breadcrumbs + Schema.org BreadcrumbList structured data for the
// platform administration section (/dashboard/platform/**).
//
// The trail is derived once from the pathname and the SAME array is
// handed to both the visible <Breadcrumbs> and the JSON-LD builder, so
// the markup and the structured data can never drift apart.
//
// It is mounted from app/dashboard/platform/layout.tsx, which scopes it
// to platform routes only — no other dashboard or marketing page is
// affected.

'use client';

import { usePathname } from 'next/navigation';
import { Breadcrumbs } from './Breadcrumbs';
import { buildBreadcrumbListJsonLd, buildBreadcrumbTrail } from './navigationConfig';

export function PlatformBreadcrumbs() {
  const pathname = usePathname() || '';
  const trail = buildBreadcrumbTrail(pathname);

  if (trail.length === 0) return null;

  const jsonLd = buildBreadcrumbListJsonLd(trail);

  return (
    <>
      <Breadcrumbs items={trail} />
      {jsonLd && (
        <script
          type="application/ld+json"
          data-testid="platform-breadcrumb-jsonld"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
      )}
    </>
  );
}
