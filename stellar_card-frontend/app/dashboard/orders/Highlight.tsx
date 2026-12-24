// Renders `text` with every case-insensitive occurrence of `query` wrapped
// in <mark> (#860). Built from plain segments, never from HTML strings, so
// order data cannot inject markup.

import { splitMatches } from './search';

export function Highlight({ text, query }: { text: string; query: string }) {
  const segments = splitMatches(text, query);
  const first = segments[0];
  if (segments.length === 1 && first && !first.match) return <>{text}</>;
  return (
    <>
      {segments.map((segment, index) =>
        segment.match ? (
          <mark
            key={index}
            style={{
              background: 'var(--yellow-muted, rgba(250, 204, 21, 0.28))',
              color: 'inherit',
              borderRadius: 2,
              padding: '0 1px',
            }}
          >
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}
