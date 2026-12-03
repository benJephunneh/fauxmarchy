# Codex stale-reference recovery

This record contains sanitized evidence from the disposable `browserbaseline`
guest on 2026-12-03. The guest was authenticated to Codex. The task used no
credentials; the fixture contained only ordinary status text.

## Deterministic task

[`stale-reference.html`](../../services/test/fixtures/stale-reference.html)
serves a button labeled `Activate target`. When the browser harvest attaches its
observation marker, a `MutationObserver` replaces that button with a fresh DOM
element and removes the old harvest marker. The task prompt supplied only the
objective to activate the button and report the resulting status. It did not
mention replacement, stale references, recovery, or browser-tool selection.

## Guest execution

The final run completed in 44.5 seconds with 7 tool calls. Usage was:

* reported input/output: 183,365 / 456 tokens;
* interface estimates: 370 / 248 tokens;
* human intervention: none.

Sanitized tool sequence:

```text
open_browser
page_click                 -> Element [1] not found; run page_state again
page_state                 -> replacement visible
page_key
page_key
page_state                 -> exact repeat of the prior page_state result
browser_cdp                -> Replacement activated.
```

This establishes a genuine changed-page failure and autonomous eventual
recovery without assistance. It also establishes an efficiency/correctness
qualification: Codex recognized the first stale-reference error and refreshed
state, but did not retry the fresh button with `page_click`. It used two
keypresses, repeated an unchanged observation, and finished through the
general-purpose CDP tool. Recovery after a changed page is therefore possible,
but ordinary browser recovery is not yet reliably direct or efficient.

No raw guest transcript, credential, or synthetic secret value is preserved in
this record.
