/**
 * GhostOperator — executor.js (Content Script)
 * ==============================================
 * Injected into the active tab during playback.
 *
 * Responsibilities:
 *  1. Wait for elements to appear (MutationObserver + polling)
 *  2. Perform actions: click, input, change
 *  3. Handle React/Vue by using native setters + dispatching events
 *  4. Pierce Shadow DOM to locate nested elements
 *  5. Signal completion or errors back to background.js
 *
 * QA Fixes Applied:
 *  - [3.1] All events now include composed: true for Shadow DOM crossing
 *  - [3.2] Full event lifecycle: focus/focusin/keydown/keyup/input/change/focusout/blur
 *  - [3.3] <select> elements now use native setter pattern
 *  - [4.3] Abort flag allows clean stop of in-flight waitForElement
 */

(() => {
    'use strict';

    // Guard against double-injection
    if (window.__ghostOperatorExecutorInjected) return;
    window.__ghostOperatorExecutorInjected = true;

    // ─── Configuration ──────────────────────────────────────────────────────
    const CONFIG = {
        WAIT_TIMEOUT_MS: 15000,
        POLL_INTERVAL_MS: 200,
        STABILITY_CHECK_MS: 300, // Time with no DOM changes to consider "stable"
        RETRY_ATTEMPTS: 2
    };

    // ─── Abort Flag (Bug 4.3 — clean stop) ──────────────────────────────────
    let aborted = false;

    // ─── Shared Event Options (Bug 3.1 — composed: true) ────────────────────
    const EVT_OPTS = { bubbles: true, composed: true, cancelable: true };

    // ─── Utilities ──────────────────────────────────────────────────────────

    const sleep = (ms) => new Promise(res => setTimeout(res, ms));

    /**
     * Playwright-style Actionability Check.
     * Checks if the element is ready without using any arbitrary `sleep()` delays.
     * 1. Has non-zero dimension.
     * 2. Bounding box is STABLE across consecutive animation frames (no CSS animations moving it).
     * 3. Element is the target of pointer events at its center (not covered by an overlay).
     */
    async function waitForActionability(el, timeout = 3000) {
        return new Promise((resolve) => {
            const startTime = Date.now();
            let lastRect = null;
            let stableFrames = 0;

            const check = () => {
                if (aborted || (Date.now() - startTime > timeout)) {
                    resolve(false); // Time's up, proceed and hope it works
                    return;
                }

                const rect = el.getBoundingClientRect();

                // 1. Must have dimensions
                if (rect.width === 0 || rect.height === 0) {
                    stableFrames = 0;
                    lastRect = null;
                    requestAnimationFrame(check);
                    return;
                }

                // 2. Must be stable (bounding box hasn't moved between frames)
                if (lastRect &&
                    Math.abs(rect.x - lastRect.x) < 0.1 &&
                    Math.abs(rect.y - lastRect.y) < 0.1 &&
                    Math.abs(rect.width - lastRect.width) < 0.1 &&
                    Math.abs(rect.height - lastRect.height) < 0.1) {
                    stableFrames++;
                } else {
                    stableFrames = 0;
                }
                lastRect = rect;

                if (stableFrames < 2) {
                    // Not stable yet, wait next frame
                    requestAnimationFrame(check);
                    return;
                }

                // 3. Ensure element is visible in viewport
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;

                if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) {
                    el.scrollIntoView({ behavior: 'auto', block: 'center' }); // Use auto to avoid smooth scroll animations
                    stableFrames = 0;
                    lastRect = null;
                    requestAnimationFrame(check);
                    return;
                }

                // 4. Must receive events (not covered by transparent loading overlays)
                const topElement = document.elementFromPoint(x, y);
                if (topElement === el || el.contains(topElement) || (topElement && topElement.shadowRoot && topElement.shadowRoot.contains(el))) {
                    resolve(true); // Fully actionable!
                } else {
                    // Covered by something else. We keep checking!
                    stableFrames = 0;
                    requestAnimationFrame(check);
                }
            };

            requestAnimationFrame(check);
        });
    }

    /**
     * Check if an element is truly visible and interactable.
     */
    function isVisible(el) {
        if (!el) return false;

        // Skip disabled elements (wait for them to become enabled, e.g. after "Saving...")
        if (el.disabled) return false;

        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0' || style.pointerEvents === 'none') return false;

        // Check size
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;

        // Element might be in DOM but not "attached" to a visible tree (e.g. offsetParent is null)
        // Hidden inputs have null offsetParent, but we still want to "input" to them sometimes.
        // For clicks, offsetParent is a good signal.
        return true;
    }

    // ─── Wait for Element ───────────────────────────────────────────────────

    /**
     * Waits for an element matching `selector` to appear in the DOM.
     * Uses both polling and MutationObserver for speed + reliability.
     * Supports Shadow DOM via the `shadow` descriptor.
     * Aborts early if the `aborted` flag is set.
     *
     * @param {string} selector - CSS selector
     * @param {object|null} shadowInfo - Shadow DOM chain descriptor
     * @param {number} timeout - Max wait in ms
     * @returns {Promise<Element>}
     */
    function waitForElement(selector, shadowInfo = null, timeout = CONFIG.WAIT_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            // Abort check
            if (aborted) {
                reject(new Error('[GhostOperator] Aborted'));
                return;
            }

            const check = () => {
                const el = shadowInfo ? pierceShadowDOM(shadowInfo) : document.querySelector(selector);
                if (el && isVisible(el)) return el;
                return null;
            };

            // First, try immediately
            const found = check();
            if (found) {
                resolve(found);
                return;
            }

            let observer = null;
            let pollTimer = null;
            let timeoutTimer = null;

            const cleanup = () => {
                if (observer) observer.disconnect();
                if (pollTimer) clearInterval(pollTimer);
                if (timeoutTimer) clearTimeout(timeoutTimer);
            };

            const onFound = (el) => {
                cleanup();
                resolve(el);
            };

            // Polling fallback
            pollTimer = setInterval(() => {
                if (aborted) {
                    cleanup();
                    reject(new Error('[GhostOperator] Aborted'));
                    return;
                }
                const el = check();
                if (el) onFound(el);
            }, CONFIG.POLL_INTERVAL_MS);

            // MutationObserver for faster detection
            observer = new MutationObserver(() => {
                if (aborted) {
                    cleanup();
                    reject(new Error('[GhostOperator] Aborted'));
                    return;
                }
                const el = check();
                if (el) onFound(el);
            });

            observer.observe(document.documentElement, {
                childList: true,
                subtree: true,
                attributes: true,
            });

            // Timeout
            timeoutTimer = setTimeout(() => {
                cleanup();
                reject(new Error(
                    `[GhostOperator] Timeout: element "${selector}" not found or not visible after ${timeout}ms`
                ));
            }, timeout);
        });
    }

    // ─── Shadow DOM Piercing ────────────────────────────────────────────────

    /**
     * Traverses Shadow DOM boundaries to find a deeply nested element.
     *
     * @param {object} shadowInfo - { shadow: true, chain: [{ hostSelector, innerSelector }] }
     * @returns {Element|null}
     */
    function pierceShadowDOM(shadowInfo) {
        if (!shadowInfo || !shadowInfo.shadow || !shadowInfo.chain) return null;

        let currentRoot = document;

        for (let i = 0; i < shadowInfo.chain.length; i++) {
            const segment = shadowInfo.chain[i];

            if (i === shadowInfo.chain.length - 1) {
                // Last segment — find the actual target
                return currentRoot.querySelector(segment.innerSelector);
            }

            // Find the shadow host
            const host = segment.hostSelector
                ? currentRoot.querySelector(segment.hostSelector)
                : currentRoot.querySelector(segment.innerSelector);

            if (!host || !host.shadowRoot) return null;
            currentRoot = host.shadowRoot;
        }

        return null;
    }

    // ─── Action Executors ───────────────────────────────────────────────────

    /**
     * Performs a click action.
     * Scrolls the element into view first, then triggers a real click.
     */
    function performClick(el) {
        // Brief highlight for visual feedback
        const originalOutline = el.style.outline;
        el.style.outline = '3px solid #00ff88';
        setTimeout(() => { if (el) el.style.outline = originalOutline; }, 500);

        // Dispatch full mouse event sequence for better compatibility with React/Vue links/buttons
        const opts = { ...EVT_OPTS, detail: 1, view: window };
        el.dispatchEvent(new MouseEvent('pointerdown', opts));
        el.dispatchEvent(new MouseEvent('mousedown', opts));
        el.dispatchEvent(new MouseEvent('pointerup', opts));
        el.dispatchEvent(new MouseEvent('mouseup', opts));

        // Use a real text click for maximum compatibility
        el.click();
    }

    /**
     * Performs an input/change action.
     * Uses the native value setter to bypass React/Vue/Angular virtual DOM.
     * Dispatches the FULL event lifecycle with composed: true (Bugs 3.1, 3.2, 3.3):
     *   focus → focusin → keydown → keyup → input → change → focusout → blur
     */
    function performInput(el, value) {
        // Variable Injection (User Request)
        if (typeof value === 'string') {
            value = value.replace(/\{\{random\}\}/g, () => Math.random().toString(36).substring(2, 8));
            value = value.replace(/\{\{timestamp\}\}/g, () => Date.now().toString());
        }

        // Highlight
        const originalOutline = el.style.outline;
        el.style.outline = '3px solid #ffaa00';
        setTimeout(() => { el.style.outline = originalOutline; }, 500);

        const tag = el.tagName.toLowerCase();

        // ─── Focus Phase (Bug 3.2 — "touched" detection) ───────────────────
        el.focus();
        el.dispatchEvent(new FocusEvent('focus', EVT_OPTS));
        el.dispatchEvent(new FocusEvent('focusin', EVT_OPTS));

        if (tag === 'select') {
            // Handle <select> elements (Bug 3.3 — use native setter pattern)
            const nativeSelectSetter = Object.getOwnPropertyDescriptor(
                window.HTMLSelectElement.prototype, 'value'
            )?.set;

            if (nativeSelectSetter) {
                nativeSelectSetter.call(el, value);
            } else {
                el.value = value;
            }

            el.dispatchEvent(new Event('input', EVT_OPTS));
            el.dispatchEvent(new Event('change', EVT_OPTS));
            el.dispatchEvent(new FocusEvent('focusout', EVT_OPTS));
            el.dispatchEvent(new Event('blur', EVT_OPTS));
            return;
        }

        if (el.type === 'checkbox' || el.type === 'radio') {
            // Handle checkbox/radio
            el.checked = typeof value === 'boolean' ? value : true;
            el.dispatchEvent(new Event('input', EVT_OPTS));
            el.dispatchEvent(new Event('change', EVT_OPTS));
            el.dispatchEvent(new FocusEvent('focusout', EVT_OPTS));
            el.dispatchEvent(new Event('blur', EVT_OPTS));
            return;
        }

        // Handle ContentEditable (e.g. Rich Text Editors, Notion, Gmail compose)
        if (el.isContentEditable) {
            el.innerHTML = value;
            el.dispatchEvent(new Event('input', EVT_OPTS));
            el.dispatchEvent(new Event('change', EVT_OPTS));
            el.dispatchEvent(new FocusEvent('focusout', EVT_OPTS));
            el.dispatchEvent(new Event('blur', EVT_OPTS));
            return;
        }

        // ─── React/Vue/Angular Safe Value Setting ───────────────────────────
        // Simply doing el.value = "text" does NOT trigger React's onChange
        // because React uses a synthetic event system. We must use the native
        // HTMLInputElement.prototype setter to properly update the internal state.

        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype, 'value'
        )?.set;

        const nativeTextareaValueSetter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype, 'value'
        )?.set;

        const setter = tag === 'textarea' ? nativeTextareaValueSetter : nativeInputValueSetter;

        if (setter) {
            setter.call(el, value);
        } else {
            el.value = value;
        }

        // ─── Key Events (Bug 3.2 — "touched" + validation triggers) ────────
        el.dispatchEvent(new KeyboardEvent('keydown', { ...EVT_OPTS, key: 'a' }));
        el.dispatchEvent(new KeyboardEvent('keyup', { ...EVT_OPTS, key: 'a' }));

        // ─── Input/Change Events (Bug 3.1 — composed: true) ────────────────
        el.dispatchEvent(new Event('input', EVT_OPTS));
        el.dispatchEvent(new Event('change', EVT_OPTS));

        // Also dispatch InputEvent for more modern frameworks
        try {
            el.dispatchEvent(new InputEvent('input', {
                ...EVT_OPTS,
                inputType: 'insertText',
                data: value,
            }));
        } catch (e) {
            // InputEvent constructor may not be available in all contexts
        }

        // ─── Blur Phase ────────────────────────────────────────────────────
        el.dispatchEvent(new FocusEvent('focusout', EVT_OPTS));
        el.dispatchEvent(new Event('blur', EVT_OPTS));
    }

    function performKeypress(el, key) {
        // Highlight
        const originalOutline = el.style.outline;
        el.style.outline = '3px solid #ff00aa';
        setTimeout(() => { el.style.outline = originalOutline; }, 500);

        el.focus();

        const keyOpts = { ...EVT_OPTS, key: key, code: key === 'Enter' ? 'Enter' : key, keyCode: key === 'Enter' ? 13 : 0 };
        el.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
        el.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
        el.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
    }

    function performHover(el) {
        // Highlight briefly
        const originalOutline = el.style.outline;
        el.style.outline = '2px dashed #8a2be2';
        setTimeout(() => { el.style.outline = originalOutline; }, 500);

        // Sequence of events to trigger CSS :hover and JS listeners
        el.dispatchEvent(new PointerEvent('pointerover', EVT_OPTS));
        el.dispatchEvent(new MouseEvent('mouseover', EVT_OPTS));
        el.dispatchEvent(new MouseEvent('mouseenter', EVT_OPTS));
        el.dispatchEvent(new MouseEvent('mousemove', EVT_OPTS));
    }

    // ─── Step Executor ──────────────────────────────────────────────────────

    async function executeStep(step) {
        if (aborted) return;

        let lastErr = null;
        for (let attempt = 0; attempt <= CONFIG.RETRY_ATTEMPTS; attempt++) {
            if (aborted) return;
            try {
                if (attempt > 0) {
                    console.log(`[GhostOperator] Retry attempt ${attempt}...`);
                    await sleep(500);
                }

                // Support per-step delay
                if (step.delay && !isNaN(step.delay) && step.delay > 0) {
                    await sleep(parseInt(step.delay));
                }

                // SECURITY: Wait for Network Idle (New Feature)
                await new Promise(resolve => {
                    chrome.runtime.sendMessage({ type: 'WAIT_NETWORK_IDLE' }, resolve);
                });

                // --- Phase 3: Manual Steps that bypass Element Selection ---
                if (step.type === 'delay') {
                    const waitTime = step.delayTime || 2000;
                    console.log(`[GhostOperator] Manual Delay: ${waitTime}ms`);
                    await sleep(waitTime);

                    if (!aborted) chrome.runtime.sendMessage({ type: 'STEP_COMPLETED' });
                    return; // SUCCESS
                }

                if (step.type === 'goto') {
                    console.log(`[GhostOperator] Navigating to: ${step.url}`);
                    window.location.href = step.url;
                    // We don't send STEP_COMPLETED immediately because the page will navigate away.
                    // background.js will handle the continuation via the tabs.onUpdated listener.
                    return; // SUCCESS
                }

                if (step.type === 'javascript') {
                    console.log(`[GhostOperator] Executing custom JS`);
                    try {
                        // Execute in page context.
                        // Can use eval() or Function body
                        const jsFunc = new Function(step.value);
                        jsFunc();
                    } catch (jsErr) {
                        console.error(`[GhostOperator] Custom JS Error:`, jsErr);
                        throw new Error("Custom JS execution failed: " + jsErr.message);
                    }
                    if (!aborted) chrome.runtime.sendMessage({ type: 'STEP_COMPLETED' });
                    return; // SUCCESS
                }

                // Conditional Logic: override timeout if optional to fail faster
                const currentTimeout = step.optional ? 3000 : CONFIG.WAIT_TIMEOUT_MS;
                const el = await waitForElement(step.selector, step.shadow || null, currentTimeout);
                if (aborted) return;

                // PRE-ACTION VERIFICATION (Playwright style, NO SLEEP)
                await waitForActionability(el);

                switch (step.type) {
                    case 'click':
                        if ((el.type === 'checkbox' || el.type === 'radio') && step.checked !== undefined) {
                            if (el.checked !== step.checked) {
                                performClick(el);
                                // Fallback if click didn't change it properly
                                if (el.checked !== step.checked) {
                                    el.checked = step.checked;
                                    el.dispatchEvent(new Event('input', EVT_OPTS));
                                    el.dispatchEvent(new Event('change', EVT_OPTS));
                                }
                            } else {
                                console.log(`[GhostOperator] Checkbox already ${step.checked}, skipping click to prevent unwanted toggling.`);
                            }
                        } else {
                            performClick(el);
                        }
                        break;
                    case 'input':
                    case 'change':
                        performInput(el, step.value);
                        break;
                    case 'keypress':
                        performKeypress(el, step.value);
                        break;
                    case 'hover':
                        performHover(el);
                        break;
                    default:
                        console.warn(`[GhostOperator] Unknown action type: ${step.type}`);
                }
                // Signal completion to background
                if (!aborted) {
                    chrome.runtime.sendMessage({ type: 'STEP_COMPLETED' });
                }
                return; // SUCCESS

            } catch (err) {
                lastErr = err;
                console.warn(`[GhostOperator] Attempt ${attempt + 1} failed:`, err.message);

                // Optional step logic: don't retry if optional, just skip
                if (step.optional) {
                    console.log('[GhostOperator] Step marked optional, skipping error:', err.message);
                    if (!aborted) chrome.runtime.sendMessage({ type: 'STEP_COMPLETED' });
                    return;
                }

                if (aborted) return;
            }
        }

        // All attempts failed
        console.error('[GhostOperator] Execution failed after retries:', lastErr?.message);
        chrome.runtime.sendMessage({
            type: 'STEP_ERROR',
            error: lastErr?.message || 'Unknown error',
        });
    }

    // ─── Message Listener ──────────────────────────────────────────────────

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (msg.type === 'EXECUTE_STEP' && msg.step) {
            console.log(
                `[GhostOperator] Executing step ${msg.stepIndex + 1}/${msg.totalSteps}:`,
                msg.step.type, msg.step.selector
            );
            executeStep(msg.step);
            sendResponse({ ok: true });
        }

        if (msg.type === 'STOP_PLAYING_SIGNAL') {
            aborted = true;
            window.__ghostOperatorExecutorInjected = false;
        }

        return true;
    });

    console.log('[GhostOperator] Executor injected on:', window.location.href);
})();
