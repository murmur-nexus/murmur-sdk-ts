// Fence literals copied from crates/capsule-runtime/src/fence.rs in the
// `murmur` repo (card 8b3e94d1) — do not change independently of that source.
const OPEN_PREFIX = "<untrusted-content source=";
const CLOSE_TAG = "</untrusted-content>";

/**
 * Strips the `<untrusted-content source=...>\n...\n</untrusted-content>` fence
 * the capsule runtime wraps around untrusted content, returning the content
 * unwrapped. Text that isn't fenced is returned unchanged.
 */
export function stripUntrustedFence(text: string): string {
  if (!text.startsWith(OPEN_PREFIX)) return text;

  const openerEnd = text.indexOf(">\n", OPEN_PREFIX.length);
  if (openerEnd === -1) return text;

  const contentStart = openerEnd + 2;

  if (text.endsWith(CLOSE_TAG)) {
    const closeStart = text.length - CLOSE_TAG.length;
    const newlineIndex = closeStart - 1;
    if (newlineIndex >= contentStart && text[newlineIndex] === "\n") {
      return text.slice(contentStart, newlineIndex);
    }
  }

  return text.slice(contentStart);
}
