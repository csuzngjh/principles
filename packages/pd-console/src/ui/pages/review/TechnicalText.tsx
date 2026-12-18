import { splitTechnicalSegments } from './review-narrative.js';

/**
 * Renders text verbatim, wrapping identifiers (UUIDs, paths, snake_case names)
 * in monospace `<code>`. Technical tokens only change how text looks; they
 * never remove it (D-01).
 */
export function TechnicalText({ text }: { text: string }) {
  return (
    <>
      {splitTechnicalSegments(text).map((segment, index) => (
        segment.tech
          ? <code key={index} className="font-mono text-[0.92em] [overflow-wrap:anywhere]">{segment.text}</code>
          : <span key={index}>{segment.text}</span>
      ))}
    </>
  );
}
