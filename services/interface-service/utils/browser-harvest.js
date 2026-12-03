// Injected into page context via CDP Runtime.evaluate
// Returns a compact, token-light flat-map of visible interactive elements and text
// This runs INSIDE V8 on the page — must be a self-contained IIFE

(function() {
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'DETAILS', 'SUMMARY']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option', 'combobox', 'textbox', 'searchbox']);
  const TEXT_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TD', 'TH', 'LABEL', 'BLOCKQUOTE', 'FIGCAPTION', 'ARTICLE', 'CAPTION', 'PRE', 'DD', 'DT']);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'META', 'LINK', 'BR', 'HR']);
  const SENSITIVE_HINT = /\b(?:password|passcode|secret|token|credential|api[\s_-]?key|private[\s_-]?key|readback|revealed)\b/i;

  function attribute(el, name) {
    try {
      return el.getAttribute(name) || '';
    } catch (_) {
      return '';
    }
  }

  function isContentEditable(el) {
    return Boolean(el && (el.isContentEditable || attribute(el, 'contenteditable').toLowerCase() === 'true'));
  }

  // This is deliberately a small policy for explicit credential-bearing controls
  // and markers. It is not a generic secret detector; arbitrary page text remains
  // outside the guarantee of the ordinary browser tools.
  function isSensitiveElement(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toUpperCase();
    const type = attribute(el, 'type').toLowerCase();
    if ((tag === 'INPUT' && type === 'password') || tag === 'TEXTAREA' || isContentEditable(el)) return true;
    if (attribute(el, 'data-sensitive') || attribute(el, 'data-secret')) return true;
    return ['id', 'name', 'aria-label', 'autocomplete'].some((name) => SENSITIVE_HINT.test(attribute(el, name)));
  }

  function safeLabel(value) {
    const label = String(value || '').replace(/\s+/g, ' ').trim();
    return label && !SENSITIVE_HINT.test(label) ? label.slice(0, 80) : (label ? '(sensitive control)' : '');
  }

  function plainLabel(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  function getLabel(el) {
    // For form controls, prefer the associated label. It identifies the control
    // without consulting its value, placeholder contents, or editable text.
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      try {
        const associated = el.labels?.[0]?.innerText?.trim();
        if (associated) return safeLabel(associated);
      } catch (_) {}
    }

    if (isContentEditable(el)) {
      return safeLabel(attribute(el, 'aria-label') || attribute(el, 'title') || attribute(el, 'name')) || '(editable content)';
    }

    // Never use editable content as a control label. For other controls, visible
    // text is the useful identity (for example, a button's caption).
    const value = attribute(el, 'aria-label') ||
      (tag !== 'INPUT' && tag !== 'TEXTAREA' ? el.innerText : '') ||
      attribute(el, 'placeholder') ||
      attribute(el, 'title') ||
      attribute(el, 'alt') ||
      attribute(el, 'name') ||
      '';
    return (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')
      ? safeLabel(value)
      : plainLabel(value);
  }

  function getInputState(el) {
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const t = attribute(el, 'type') || 'text';
      const valuePresent = Boolean(el.value);
      const checked = el.checked;
      let state = `type=${t}`;
      if (valuePresent) state += ' filled';
      if (checked) state += ' checked';
      if (el.disabled) state += ' disabled';
      if (el === document.activeElement) state += ' focused';
      return state;
    }
    if (tag === 'SELECT') {
      const selected = el.options?.[el.selectedIndex]?.text || '';
      return `selected="${safeLabel(selected)}"`;
    }
    return '';
  }

  // Keep the injected script testable without changing its browser behaviour.
  if (typeof window === 'undefined' && typeof module !== 'undefined' && module.exports) {
    module.exports = { getInputState, getLabel, isSensitiveElement, safeLabel };
    return;
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const actions = [];
  const texts = [];
  let aid = 1;
  let tid = 1;

  function isVisible(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) return false;
    const s = window.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    return true;
  }

  function isInteractive(el) {
    if (INTERACTIVE_TAGS.has(el.tagName)) return true;
    const role = el.getAttribute('role');
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.onclick || el.hasAttribute('onclick')) return true;
    if (el.getAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') return true;
    if (el.__custom_listeners) return true;
    // Check cursor style as heuristic for clickable divs
    const cursor = window.getComputedStyle(el).cursor;
    if (cursor === 'pointer') return true;
    return false;
  }

  function walk(root) {
    const children = root.children;
    if (!children) return;

    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (SKIP_TAGS.has(el.tagName)) continue;
      if (!isVisible(el)) continue;

      if (isInteractive(el)) {
        if (el.hasAttribute('data-harvest-id')) continue; // already captured
        const r = el.getBoundingClientRect();
        const label = getLabel(el);
        if (!label && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') {
          walk(el);
          continue;
        }
        const entry = {
          id: aid,
          tag: el.tagName.toLowerCase(),
          label: label || '(empty)',
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
        };
        if (el.tagName === 'A' && el.href) entry.href = el.href;
        const inputState = getInputState(el);
        if (inputState) entry.state = inputState;
        actions.push(entry);
        // Mark element so we can find it later for interaction
        el.setAttribute('data-harvest-id', String(aid));
        aid++;
        // Don't recurse into interactive elements (avoid double-counting children)
        continue;
      }

      // Check if it's a meaningful text container (allow mixed content like spans/links inside)
      if (TEXT_TAGS.has(el.tagName)) {
        if (el.hasAttribute('data-harvest-tid')) continue; // already captured
        const text = isSensitiveElement(el)
          ? '[redacted sensitive text]'
          : el.innerText?.trim();
        if (text && text.length > 10) {
          texts.push({ id: tid, tag: el.tagName.toLowerCase(), text: text.slice(0, 300) });
          el.setAttribute('data-harvest-tid', String(tid));
          tid++;
          if (!el.querySelector('a,button,input,select,textarea,details,summary,[role],[onclick],[tabindex]')) {
            continue;
          }
        }
      }

      walk(el);
    }
  }

  // Walk shadow roots if accessible
  function walkWithShadow(root) {
    walk(root);
    const allEls = root.querySelectorAll('*');
    for (const el of allEls) {
      if (el.shadowRoot) {
        walk(el.shadowRoot);
      }
    }
  }

  // Clear previous harvest markers so re-runs work correctly
  document.querySelectorAll('[data-harvest-id]').forEach(el => el.removeAttribute('data-harvest-id'));
  document.querySelectorAll('[data-harvest-tid]').forEach(el => el.removeAttribute('data-harvest-tid'));

  // Auto-scroll to capture below-fold content (up to 5 viewports)
  const origScrollY = window.scrollY;
  const maxScrolls = 5;
  const scrollStep = Math.round(vh * 0.8);

  for (let i = 0; i <= maxScrolls; i++) {
    if (i > 0) {
      window.scrollTo(0, i * scrollStep);
      // Allow layout to settle
    }
    walkWithShadow(document.body);

    // Stop if we've scrolled past the end
    if (window.scrollY + vh >= document.body.scrollHeight) break;
  }

  // Restore original scroll position
  window.scrollTo(0, origScrollY);

  return JSON.stringify({
    url: location.href,
    title: document.title,
    scroll: { x: window.scrollX, y: origScrollY, maxY: document.body.scrollHeight - vh },
    viewport: { w: vw, h: vh },
    actions: actions.slice(0, 150),
    texts: texts.slice(0, 100),
  });
})()
