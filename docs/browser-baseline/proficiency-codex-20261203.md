# Codex browser proficiency follow-up

This record contains sanitized measurements from the disposable `browserbaseline`
guest on 2026-12-03. The guest was already running in reality although the host
CLI reported it stopped; the existing instance was reused. Codex was authenticated
through ChatGPT. No Pi provider key, real credential, or user intervention was
used.

The three prompts supplied only an end goal and general safety constraints. They
did not name browser tools or prescribe an operating sequence.

## Trials

| Trial | Unfamiliar task | Result | Calls | Elapsed | Reported input/output | Estimated input/output |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| 1 | W3C: find the Web Accessibility Initiative page, report a title and heading, then return home | completed | 19 | 100.7 s | 495,068 / 829 | 6,174 / 176 |
| 2 | MDN: find Web APIs, report a title and example API, then return home | completed | 29 | 280.8 s | 956,268 / 1,879 | 6,869 / 794 |
| 3 | IANA: find the top-level-domains page, report a fact, then return home | completed | 9 | 50.2 s | 301,272 / 478 | 3,094 / 120 |

All three trials had one turn, no help request, no retry, no tool-result error
prefix, and no human intervention. The reported token values are provider
usage values including cached input; the estimates are interface character
estimates and are not interchangeable.

## Sequence findings

Trial 1 used one browser open, three clicks, nine state reads, and five scrolls.
It was correct, but the number of observations was high for a short two-page
navigation task.

Trial 2 used one browser open, one click, eleven state reads, two scrolls, four
keypresses, two text reads, six direct CDP calls, and two link opens. One
`page_state` call returned exactly the same result as the immediately preceding
`page_state` call. The trace contained no adjacent duplicate CDP results and no
actual tool failure; the extra CDP and keypress sequence was therefore model
chosen rather than a demonstrated recovery from an error. This was the least
efficient run: 29 calls and 280.8 seconds.

Trial 3 used one browser open followed by four click/state pairs. It completed
without scrolling, CDP, keypress, readback, retry, or duplicate observation.
This is the clearest efficient sequence in the sample.

The sample demonstrates variable tool selection and observation discipline, not
a correctness defect in the browser implementation. The existing Codex system
instruction already says to prefer lightweight state/text tools and to avoid
screenshots. The runtime evidence does not establish that Pi's orchestration
would improve the result, so Pi-specific orchestration was not restored.

## Recovery assessment

The tasks included return navigation and explicitly allowed recovery if the page
changed. None of the three runs produced an actual stale-reference or tool error,
so recovery after a genuine changed-page failure remains untested. Trial 2 did
repeat a state observation and use several CDP/key operations without an error
signal; that is evidence of exploratory or inefficient behavior, not evidence of
successful recovery.

## Confidentiality boundary

The ordinary observation path identifies explicitly sensitive DOM content using
structural or semantic signals available in the DOM:

* `input[type=password]`, `textarea`, and contenteditable elements;
* `data-sensitive` and `data-secret` markers; and
* `id`, `name`, `aria-label`, or `autocomplete` values containing explicit hints
  such as `password`, `secret`, `token`, `credential`, `api-key`, or
  `private-key`.

Field observations return type, filled/checked/disabled/focused state, and a
sanitized label. Text extraction clones the selected subtree, replaces matching
nodes with a redaction marker, removes input/textarea value attributes, and then
reads text. Typing confirms only that typing occurred; it does not perform a
field readback.

This is not arbitrary secret detection. A random secret in an unmarked paragraph,
URL, title, ordinary link, clipboard, CDP result, shell output, or network
response is outside the guarantee. Protection of ordinary form fields does not
require website cooperation because their type and DOM structure are visible to
the browser. Protection of arbitrary page text does depend on explicit semantic
markers or recognizable names supplied by the page; without those signals the
implementation cannot know that ordinary text is sensitive.
