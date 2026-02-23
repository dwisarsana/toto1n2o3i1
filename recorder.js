/**
 * GhostOperator — recorder.js (Content Script)
 * ==============================================
 * Injected into the active tab when recording is active.
 *
 * Responsibilities:
 *  1. Capture click, change, and input events
 *  2. Generate a robust, unique CSS selector for each target element
 *  3. Debounce input events to avoid per-keystroke recording
 *  4. Handle Shadow DOM elements
 *  5. Skip dynamic/auto-generated IDs
 *
 * QA Fixes Applied:
 *  - [2.1] Widened DYNAMIC_ID_REGEX to catch more framework patterns
 *  - [2.2] Records frameUrl/isIframe for iFrame context
 *  - [3.4] recentClicks WeakMap deduplicates click+change on radios/checkboxes
 */

(() => {
    'use strict';

    // Guard against double-injection
    if (window.__ghostOperatorRecorderInjected) return;
    window.__ghostOperatorRecorderInjected = true;

    // ─── Configuration ──────────────────────────────────────────────────────
    const DEBOUNCE_MS = 400;

    // Widened regex to catch more dynamic ID patterns (Bug 2.1):
    // Salesforce (j_id), Ext JS (ext-gen), YUI (yui_), GWT (gwt-uid),
    // and numeric-heavy IDs without separators
    const DYNAMIC_ID_REGEX = /[-_]\d{3,}|\d{4,}|^ext-gen|^ember\d|^react-|^vue-|^ng-|^\d+$|^j_id|:j_id|^yui_|^gwt-uid/;

    // ─── Debounce Map (per element) ─────────────────────────────────────────
    const debounceTimers = new WeakMap();

    // ─── Recent Clicks Map (Bug 3.4 — dedup click+change) ──────────────────
    const recentClicks = new WeakMap();

    // ─── Inspector State (Phase 5) ──────────────────────────────────────────
    let isInspectorEnabled = false;
    let inspectorOverlay = null;
    let lastHoveredEl = null;

    // ─── Smart Selector Generator ───────────────────────────────────────────

    /**
     * Generates the most unique selector for an element.
     * Priority: ID > name > data-attributes > unique class combo > nth-child path
     */
    function getUniqueSelector(el) {
        if (!el || el === document.body || el === document.documentElement) {
            return 'body';
        }

        // 1. ID (skip dynamic/generated ones)
        if (el.id && !DYNAMIC_ID_REGEX.test(el.id)) {
            return `#${CSS.escape(el.id)}`;
        }

        // 2. Name attribute (for form elements)
        if (el.name && el.tagName) {
            const tag = el.tagName.toLowerCase();
            const nameSelector = `${tag}[name="${CSS.escape(el.name)}"]`;
            if (document.querySelectorAll(nameSelector).length === 1) {
                return nameSelector;
            }
        }

        // 3. Data attributes (data-testid, data-id, data-cy, data-qa, etc.)
        const dataAttrs = ['data-testid', 'data-id', 'data-cy', 'data-qa', 'data-name', 'data-action'];
        for (const attr of dataAttrs) {
            const val = el.getAttribute(attr);
            if (val) {
                const sel = `[${attr}="${CSS.escape(val)}"]`;
                if (document.querySelectorAll(sel).length === 1) {
                    return sel;
                }
            }
        }

        // 4. Unique class combination
        if (el.classList && el.classList.length > 0) {
            const tag = el.tagName.toLowerCase();
            // Try each class individually first
            for (const cls of el.classList) {
                if (DYNAMIC_ID_REGEX.test(cls)) continue;
                const sel = `${tag}.${CSS.escape(cls)}`;
                if (document.querySelectorAll(sel).length === 1) {
                    return sel;
                }
            }
            // Try all classes combined
            const allClasses = Array.from(el.classList)
                .filter(c => !DYNAMIC_ID_REGEX.test(c))
                .map(c => `.${CSS.escape(c)}`)
                .join('');
            if (allClasses) {
                const sel = `${tag}${allClasses}`;
                if (document.querySelectorAll(sel).length === 1) {
                    return sel;
                }
            }
        }

        // 5. Fallback: build an nth-child path
        return getNthChildPath(el);
    }

    /**
     * Build an nth-child CSS path (XPath-like positional selector).
     */
    function getNthChildPath(el) {
        const path = [];
        let current = el;

        while (current && current !== document.body && current !== document.documentElement) {
            const tag = current.tagName.toLowerCase();
            const parent = current.parentElement;

            if (!parent) {
                path.unshift(tag);
                break;
            }

            const siblings = Array.from(parent.children).filter(
                (c) => c.tagName === current.tagName
            );

            if (siblings.length === 1) {
                path.unshift(tag);
            } else {
                const index = siblings.indexOf(current) + 1;
                path.unshift(`${tag}:nth-of-type(${index})`);
            }

            current = parent;
        }

        return path.join(' > ');
    }

    // ─── Shadow DOM Selector ────────────────────────────────────────────────

    /**
     * If the element lives inside a Shadow DOM, build a selector chain
     * that can be used by the executor to pierce through shadow roots.
     * Returns { shadow: true, chain: [...] } or null.
     */
    function getShadowSelector(el) {
        const chain = [];
        let current = el;
        let inShadow = false;

        while (current) {
            const root = current.getRootNode();

            if (root instanceof ShadowRoot) {
                inShadow = true;
                const host = root.host;
                chain.unshift({
                    hostSelector: getUniqueSelector(host),
                    innerSelector: getUniqueSelector(current),
                });
                current = host;
            } else {
                // We've reached the document root
                if (inShadow) {
                    chain.unshift({
                        hostSelector: null, // top-level document
                        innerSelector: getUniqueSelector(current),
                    });
                }
                break;
            }
        }

        return inShadow ? { shadow: true, chain } : null;
    }

    // ─── Build Action Object (Bug 2.2 — iFrame context) ────────────────────

    function buildAction(eventType, el, value = null) {
        const shadowInfo = getShadowSelector(el);
        const isInIframe = window.self !== window.top;

        const action = {
            type: eventType,
            selector: getUniqueSelector(el),
            tag: el.tagName ? el.tagName.toLowerCase() : '',
            url: window.location.href,
            timestamp: Date.now(),
            frameUrl: isInIframe ? window.location.href : null,
            isIframe: isInIframe,
        };

        if (value !== null) {
            action.value = value;
        }

        // For radio/checkbox, capture the checked state
        if (el.type === 'radio' || el.type === 'checkbox') {
            action.checked = el.checked;
            action.inputType = el.type;
        }

        // For select elements, capture selectedIndex
        if (el.tagName && el.tagName.toLowerCase() === 'select') {
            action.selectedIndex = el.selectedIndex;
        }

        // If inside Shadow DOM, include the shadow chain
        if (shadowInfo) {
            action.shadow = shadowInfo;
        }

        // Include text content for identification (truncated)
        const text = (el.textContent || '').trim().substring(0, 50);
        if (text && eventType === 'click') {
            action.text = text;
        }

        return action;
    }

    // ─── Event Handlers ─────────────────────────────────────────────────────

    function handleClick(e) {
        if (isInspectorEnabled) {
            handleInspectorClick(e);
            return;
        }
        const el = e.target;
        // Ignore clicks on extension UI or browser chrome
        if (!el || !el.tagName) return;

        // Bug 3.4: Mark radio/checkbox clicks to deduplicate with change events
        if (el.type === 'radio' || el.type === 'checkbox') {
            recentClicks.set(el, Date.now());
        }

        const action = buildAction('click', el);
        sendAction(action);
    }

    function handleChange(e) {
        if (isInspectorEnabled) return;
        const el = e.target;
        if (!el || !el.tagName) return;

        // Bug 3.4: Skip change events that were caused by a click we already recorded
        const lastClick = recentClicks.get(el);
        if (lastClick && Date.now() - lastClick < 100) {
            recentClicks.delete(el);
            return;
        }

        let value = el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value;
        if (el.isContentEditable) {
            value = el.innerText || el.innerHTML || '';
        }
        const action = buildAction('change', el, value);
        sendAction(action);
    }

    function handleInput(e) {
        if (isInspectorEnabled) return;
        const el = e.target;
        if (!el || !el.tagName) return;

        // Debounce: collapse multiple keystrokes into one recorded action
        const existing = debounceTimers.get(el);
        if (existing) clearTimeout(existing);

        debounceTimers.set(el, setTimeout(() => {
            debounceTimers.delete(el);
            let value = el.value;
            if (el.isContentEditable) {
                value = el.innerText || el.innerHTML || '';
            }
            const action = buildAction('input', el, value);
            sendAction(action);
        }, DEBOUNCE_MS));
    }

    function handleKeyDown(e) {
        const el = e.target;
        if (!el || !el.tagName) return;

        // Capture Enter keypresses (but not if holding it down)
        if (e.key === 'Enter' && !e.repeat) {
            // Provide a small debounce so we don't interfere with the input event right before it
            setTimeout(() => {
                const action = buildAction('keypress', el, 'Enter');
                // Give it a special tag or text to clarify in the UI
                action.tag = el.tagName.toLowerCase();
                action.text = 'Hit Enter';
                sendAction(action);
            }, 50);
        }
    }

    // ─── Send Action to Background ─────────────────────────────────────────

    function sendAction(action) {
        try {
            chrome.runtime.sendMessage({ type: 'RECORD_ACTION', action });
        } catch (err) {
            // Extension context invalidated (e.g., extension reloaded)
            cleanup();
        }
    }

    // ─── Attach Listeners ───────────────────────────────────────────────────

    document.addEventListener('click', handleClick, true);    // capture phase
    document.addEventListener('change', handleChange, true);
    document.addEventListener('input', handleInput, true);
    document.addEventListener('keydown', handleKeyDown, true);

    // ─── Cleanup on disconnect ──────────────────────────────────────────────

    function cleanup() {
        document.removeEventListener('click', handleClick, true);
        document.removeEventListener('change', handleChange, true);
        document.removeEventListener('input', handleInput, true);
        document.removeEventListener('keydown', handleKeyDown, true);
        window.__ghostOperatorRecorderInjected = false;
    }

    // ─── Inspector Logic (Phase 5) ─────────────────────────────────────────

    function createInspectorOverlay() {
        if (inspectorOverlay) return;
        inspectorOverlay = document.createElement('div');
        inspectorOverlay.id = 'ghost-operator-inspector-overlay';
        Object.assign(inspectorOverlay.style, {
            position: 'absolute',
            pointerEvents: 'none',
            zIndex: '2147483647',
            background: 'rgba(79, 140, 255, 0.3)',
            border: '1px solid #4f8cff',
            boxShadow: '0 0 8px rgba(79, 140, 255, 0.4)',
            transition: 'all 0.1s ease',
            display: 'none'
        });
        document.body.appendChild(inspectorOverlay);
    }

    function handleInspectorMouseMove(e) {
        if (!isInspectorEnabled) return;
        const el = e.target;
        if (el === inspectorOverlay || el === document.body || el === document.documentElement) return;

        lastHoveredEl = el;
        const rect = el.getBoundingClientRect();

        createInspectorOverlay();
        inspectorOverlay.style.display = 'block';
        inspectorOverlay.style.width = `${rect.width}px`;
        inspectorOverlay.style.height = `${rect.height}px`;
        inspectorOverlay.style.top = `${rect.top + window.scrollY}px`;
        inspectorOverlay.style.left = `${rect.left + window.scrollX}px`;
    }

    function handleInspectorClick(e) {
        e.preventDefault();
        e.stopPropagation();

        if (lastHoveredEl) {
            const selector = getUniqueSelector(lastHoveredEl);
            chrome.runtime.sendMessage({ type: 'SELECTOR_PICKED', selector });
            disableInspector();
        }
    }

    function enableInspector() {
        isInspectorEnabled = true;
        createInspectorOverlay();
        document.addEventListener('mousemove', handleInspectorMouseMove, true);
        document.body.style.cursor = 'crosshair';
    }

    function disableInspector() {
        isInspectorEnabled = false;
        if (inspectorOverlay) {
            inspectorOverlay.style.display = 'none';
        }
        document.removeEventListener('mousemove', handleInspectorMouseMove, true);
        document.body.style.cursor = 'default';
    }

    // Listen for messages
    chrome.runtime.onMessage.addListener((msg) => {
        if (msg.type === 'STOP_RECORDING_SIGNAL') {
            cleanup();
        }
        if (msg.type === 'ENABLE_INSPECTOR') {
            enableInspector();
        }
        if (msg.type === 'DISABLE_INSPECTOR') {
            disableInspector();
        }
    });

    console.log('[GhostOperator] Recorder injected on:', window.location.href);
})();
