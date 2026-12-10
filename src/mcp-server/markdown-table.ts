/**
 * @fileoverview The one escape rule for text placed in a GFM table cell the
 * server renders into `content[]`.
 * @module mcp-server/markdown-table
 */

/** `text` with each line break — `\r\n`, `\r`, or `\n` — turned into one space. */
function lineBreaksAsSpaces(text: string): string {
  return text.replace(/\r\n|\r|\n/g, ' ');
}

/**
 * One GFM table cell holding text the tool did not author, or `—` when the
 * upstream left it null. A `|` would end the cell and a backtick can open a code
 * span across the rest of the row, so both are backslash-escaped, after the
 * backslash itself so an escape in the text cannot swallow the one added here.
 * A line break would end the row, so it becomes a space.
 */
export function tableCell(text: string | null): string {
  if (text == null) return '—';
  return lineBreaksAsSpaces(text.replace(/[\\|`]/g, '\\$&'));
}

/** Whether a label needs a literal representation to survive Markdown parsing. */
export function requiresLiteralLabel(text: string | null): boolean {
  return (
    text !== null &&
    (text.trim() !== text ||
      /[\r\n\t*_[\]<>`~\\]|&(?:#[0-9]+|#x[\da-f]+|[a-z][a-z\d]*);/i.test(text))
  );
}
