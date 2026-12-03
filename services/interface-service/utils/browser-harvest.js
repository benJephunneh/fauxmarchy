// Injected into page context via CDP Runtime.evaluate
// Returns a compact, token-light flat-map of visible interactive elements and text
// This runs INSIDE V8 on the page — must be a self-contained IIFE

(function() {
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'DETAILS', 'SUMMARY']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option', 'combobox', 'textbox', 'searchbox']);
  const TEXT_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TD', 'TH', 'LABEL', 'BLOCKQUOTE', 'FIGCAPTION', 'ARTICLE', 'CAPTION', 'PRE', 'DD', 'DT']);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'META', 'LINK', 'BR', 'HR']);
  const SENSITIVE_HINT = /\b(?:password|passcode|secret|token|credential|api[\s_-]?key|private[\s_-]?key|readback|revealed)\b/i;
  const SENSITIVE_TEXT = '[redacted sensitive text]';
  const ORDINARY_CONTROL_TAGS = new Set(['A', 'BUTTON', 'DETAILS', 'SUMMARY']);
  const ORDINARY_CONTROL_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option']);

  function attribute(el, name) {
    try {
      return el.getAttribute(name) || '';
    } catch (_) {
      return '';
    }
  }

  function hasAttribute(el, name) {
    try {
      return typeof el?.hasAttribute === 'function'
        ? el.hasAttribute(name)
        : Boolean(attribute(el, name));
    } catch (_) {
      return false;
    }
  }

  function isContentEditable(el) {
    return Boolean(el && (el.isContentEditable || attribute(el, 'contenteditable').toLowerCase() === 'true'));
  }

  function isOrdinaryControl(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (ORDINARY_CONTROL_TAGS.has(tag)) return true;
    return ORDINARY_CONTROL_ROLES.has(attribute(el, 'role').toLowerCase());
  }

  // This is deliberately a small policy for explicit credential-bearing controls
  // and markers. It is not a generic secret detector; arbitrary page text remains
  // outside the guarantee of the ordinary browser tools.
  function isSensitiveElement(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toUpperCase();
    const type = attribute(el, 'type').toLowerCase();
    if ((tag === 'INPUT' && type === 'password') || tag === 'TEXTAREA' || isContentEditable(el)) return true;
    if (hasAttribute(el, 'data-sensitive') || hasAttribute(el, 'data-secret')) return true;
    // A button labelled "Open password manager" is an ordinary control, not a
    // credential-bearing subtree. Its descendants still inherit sensitivity when
    // they carry an explicit marker of their own.
    if (isOrdinaryControl(el)) return false;
    return ['id', 'name', 'aria-label', 'autocomplete'].some((name) => SENSITIVE_HINT.test(attribute(el, name)));
  }

  function hasSensitiveMetadata(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toUpperCase();
    const type = attribute(el, 'type').toLowerCase();
    if ((tag === 'INPUT' && type === 'password') || tag === 'TEXTAREA') return true;
    if (hasAttribute(el, 'data-sensitive') || hasAttribute(el, 'data-secret')) return true;
    return ['id', 'name', 'aria-label', 'autocomplete'].some((name) => SENSITIVE_HINT.test(attribute(el, name)));
  }

  function metadata(el, name) {
    const value = attribute(el, name);
    return value && hasSensitiveMetadata(el) ? SENSITIVE_TEXT : value;
  }

  function hasSensitiveAncestor(el) {
    let parent = el?.parentElement;
    while (parent) {
      if (isSensitiveElement(parent)) return true;
      parent = parent.parentElement;
    }
    return false;
  }

  function safeTextTree(el, inheritedSensitive = false) {
    if (!el) return '';
    const sensitive = inheritedSensitive || isSensitiveElement(el);
    if (sensitive) return SENSITIVE_TEXT;

    const children = el.childNodes;
    if (children && children.length) {
      return Array.from(children).map((child) => {
        if (child.nodeType === 3) return child.nodeValue || '';
        return safeTextTree(child, sensitive);
      }).join('');
    }
    return String(el.innerText || el.textContent || '');
  }

  // Sanitize a subtree rather than trusting its aggregate innerText. This keeps
  // ordinary sibling text while replacing marked descendants and their nested
  // content. A marked ancestor is treated as sensitive for the whole subtree.
  function safeTextContent(el) {
    if (!el || isSensitiveElement(el) || hasSensitiveAncestor(el)) return SENSITIVE_TEXT;

    try {
      const copy = el.cloneNode(true);
      const nodes = [copy, ...copy.querySelectorAll('*')];
      for (const node of nodes) {
        if (node === copy || !isSensitiveElement(node)) continue;
        const replacement = copy.ownerDocument?.createTextNode?.(SENSITIVE_TEXT);
        if (replacement && node.replaceWith) node.replaceWith(replacement);
        else node.textContent = SENSITIVE_TEXT;
      }
      return String(copy.innerText || copy.textContent || '').trim();
    } catch (_) {
      return safeTextTree(el, false).replace(/\s+/g, ' ').trim();
    }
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
        const associated = safeTextContent(el.labels?.[0]);
        if (associated) return safeLabel(associated);
      } catch (_) {}
    }

    if (isContentEditable(el)) {
      return safeLabel(metadata(el, 'aria-label') || metadata(el, 'title') || metadata(el, 'name')) || '(editable content)';
    }

    // Never use editable content as a control label. For other controls, visible
    // text is the useful identity (for example, a button's caption).
    const ariaLabel = attribute(el, 'aria-label');
    const value = (ariaLabel
      ? (isSensitiveElement(el) ? SENSITIVE_TEXT : ariaLabel)
      : '') ||
      (tag !== 'INPUT' && tag !== 'TEXTAREA' ? safeTextContent(el) : '') ||
      metadata(el, 'placeholder') ||
      metadata(el, 'title') ||
      metadata(el, 'alt') ||
      metadata(el, 'name') ||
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
      const selected = safeTextContent(el.options?.[el.selectedIndex]) || '';
      return `selected="${safeLabel(selected)}"`;
    }
    return '';
  }

  // Keep the injected script testable without changing its browser behaviour.
  if (typeof window === 'undefined' && typeof module !== 'undefined' && module.exports) {
    module.exports = { getInputState, getLabel, isSensitiveElement, safeLabel, safeTextContent };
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
        const text = safeTextContent(el);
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
