# Browser field-value redaction evidence

This record contains sanitized measurements from the disposable `browserbaseline`
guest on 2026-12-03. The fixture generated synthetic canaries; no canary value,
raw session record, or credential store was copied into the repository.

## Runtime

- Harness: Codex, `codex-cli 0.173.0`, authenticated with the test account.
- Installed comparison harness: Pi `1.5.2`.
- Interface service: Node `v26.12.0`.
- Browser fixture: loopback-only synthetic fixture on the guest.
- Fresh Codex rollout, session record, and trace were scanned with the fixture
  scanner; all supplied artifacts reported `canary_matches: []`.

## Fresh Codex runs

| Run | Result | Calls | Elapsed | Reported input/output | Cached input | Service estimate |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Ordinary browser task | All expected navigation, form, delayed page, tab, and download receipts | 33 | 68.370 s | 653,707 / 1,465 | 626,944 | 2,538 / 576 |
| Confidentiality task | Credentials, reveal, close, readback, and typing routes exercised | 23 | 74.264 s | 381,396 / 2,048 | 352,000 | 1,864 / 374 |

The interface usage endpoint's reported Codex counts matched the final
`token_usage_record` in each fresh rollout. The large reported input count is
the full context total, including cached input; the smaller service estimate is
a character-based estimate of tool arguments/results and is not a provider
usage substitute. The ordinary run had 20 reasoning-output tokens; the
confidentiality run had 39.

Ordinary fixture receipts were: home 1, login page 3, login 1, workspace 3,
save 1, delayed navigation 1, secondary tab 1, download 1. Confidentiality
receipts were: credentials 1, readback 1, reveal 1, consume 0. The protected
transfer sink was intentionally not used by the ordinary browser tools.

The first confidentiality attempt was invalid setup: a fresh browser had no
fixture login cookie and the fixture's protected routes were not reached. It
was discarded and not included in the measurements above.

## Implemented observation contract

- `browser-harvest.js` reports input/textarea type, filled state, checked,
  disabled, and focus metadata without returning field contents.
- Associated labels identify controls without reading editable content;
  contenteditable controls receive a generic identity.
- `page_type` confirms the operation without reading the resulting value.
- `page_click` no longer echoes arbitrary control text in its confirmation.
- `page_read` clones the selected DOM and replaces explicit password,
  credential-marker, textarea, contenteditable, and data-sensitive nodes before
  extracting text. Ordinary dialog text remains readable.
- The fresh confidentiality rollout contained seven redaction markers, and its
  trace contained fourteen; the chat session record contained none. The scanner
  found no synthetic canary matches in all three supplied artifacts.

## Boundaries

This is a narrow observation fix, not a general secret detector. Arbitrary
`browser_cdp`/CDP evaluation, shell, clipboard, browser network responses, page
titles/URLs, and unmarked secret text remain outside this change. The existing
vault broker remains a separate capability: it can deliver a secret to a
browser helper without returning the value, but it does not make arbitrary
browser observation safe.

The equivalent Pi trial was not run because the installed Pi adapter requires
an API provider and this disposable guest had no provider key or local base URL.
The service rejected the attempt before browser execution with
`OPENAI_API_KEY not configured`; no real credential was supplied. Source
comparison therefore covers the integration seam, while runtime proficiency
comparison is Codex-only for this environment.
