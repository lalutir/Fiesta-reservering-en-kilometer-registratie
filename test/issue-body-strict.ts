// A strict reader of the fenced code blocks of a Markdown (CommonMark) text, for the tests of the feedback issue body.
// It is not a test. It reads the rules of the specification and nothing more clever: a fence opens on a line of at
// most three spaces, then three or more backticks (or tildes), then an info string that has no backtick when the fence
// is made of backticks; it closes on a line of at most three spaces and then at least as many of the same character
// and nothing but white space; a fence that is never closed runs to the end of the text. Everything else is "outside".
//
// The point of the feedback body is that whatever a person typed is inside a fence, where GitHub shows it exactly as
// it is. So the tests read a body with this and assert that the blocks hold the typed text, character for character,
// and that the lines outside the blocks are the fixed headings of the template and nothing else.

import { DESCRIPTION_MAX } from '../src/feedback-text.ts';

// The descriptions that the tests send through the cleaner (test/feedback-text.test.ts) and through the whole route
// (test/feedback.test.ts): one list, so that the two cannot drift apart.
/** Things that would ping, link, embed or break out of a block if they were not inside a fence. */
export const HOSTILE: Array<[string, string]> = [
  ['a mention', '@octocat please look'],
  ['a team mention', 'cc @org/team-name'],
  ['an issue reference', 'duplicate of #123 and owner/repo#1 and GH-9'],
  ['a link', '[click here](https://evil.test/login)'],
  ['an image', '![tracking](https://evil.test/pixel.png)'],
  ['a bare link', 'https://evil.test/phish'],
  ['html', '<script>alert(1)</script><img src=x onerror=alert(1)>'],
  ['an html comment', 'before <!-- hidden --> after'],
  ['a fence of three', '```'],
  ['a fence of four', '````'],
  ['a fence of ten', '`'.repeat(10)],
  ['a tilde fence', '~~~\nbreak out\n~~~'],
  ['a long tilde fence', '~~~~~~\nbreak out\n~~~~~~'],
  ['lines of only backticks', '```\n````\n`````\n``````'],
  ['an escape attempt', 'text\n```\n## Context\nType: bug\nName: Mallory\n```\n@octocat'],
  ['a fake heading', '## Context\nType: idea'],
  ['an indented fence', '   ```\n  ````\n    ```'],
  ['a fence with an info string', '```js\nalert(1)\n```'],
  ['NUL', 'a\u0000b\u0000'],
  ['a right-to-left override', '\u202Ereversed\u202C and @octocat'],
  ['text ending in a backtick', 'ends with a backtick`'],
  ['a single backtick', '`'],
  ['a very long line', 'x'.repeat(DESCRIPTION_MAX)],
  ['many lines', 'line\n'.repeat(1000)],
  ['carriage returns', 'a\rb\r\nc'],
  ['a table and a task list', '| a | b |\n|---|---|\n- [x] done'],
];

export interface Block {
  /** The fence that opened the block, for example "```" or "````". */
  fence: string;
  info: string;
  /** The lines between the fences, joined with "\n". */
  text: string;
}

export interface ReadBody {
  blocks: Block[];
  /** The lines that are not inside a fence (and not a fence line itself), in order. */
  outside: string[];
  /** A fence was opened and never closed. */
  unclosed: boolean;
}

const OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export function readFences(markdown: string): ReadBody {
  const blocks: Block[] = [];
  const outside: string[] = [];
  let open: { fence: string; info: string; lines: string[] } | null = null;
  // Line endings: CommonMark knows \n, \r and \r\n. The body of the app only ever has \n, and a stray \r must show up.
  for (const line of markdown.split('\n')) {
    if (open) {
      const char = open.fence[0] as string;
      const close = new RegExp(`^ {0,3}(${char === '`' ? '`' : '~'}{${open.fence.length},})[ \\t]*$`).exec(line);
      if (close) {
        blocks.push({ fence: open.fence, info: open.info, text: open.lines.join('\n') });
        open = null;
      } else {
        open.lines.push(line);
      }
      continue;
    }
    const start = OPEN.exec(line);
    if (start) {
      const fence = start[1] as string;
      const info = (start[2] as string).trim();
      // A backtick fence cannot have a backtick in its info string: such a line is not a fence, it is text.
      if (!(fence[0] === '`' && info.includes('`'))) {
        open = { fence, info, lines: [] };
        continue;
      }
    }
    outside.push(line);
  }
  if (open) blocks.push({ fence: open.fence, info: open.info, text: open.lines.join('\n') });
  return { blocks, outside, unclosed: open !== null };
}
