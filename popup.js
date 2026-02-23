/**
 * GhostOperator — popup.js
 * =========================
 * Controls the popup UI, communicates with background.js,
 * and handles JSON import/export.
 *
 * QA Fixes Applied:
 *  - [5.1] Hardened import validation: type whitelist, empty selector check
 *  - [5.2] URL field validation on import
 *  - [5.3] Import size limit (500 steps max)
 *  - [5.4] XSS fix: escape step.tag in renderSteps
 */

document.addEventListener('DOMContentLoaded', () => {
    'use strict';

    // ─── DOM References ───────────────────────────────────────────────────
    const btnRecord = document.getElementById('btnRecord');
    const btnPlay = document.getElementById('btnPlay');
    const btnClear = document.getElementById('btnClear');
    const btnExport = document.getElementById('btnExport');
    const btnImport = document.getElementById('btnImport');
    const fileInput = document.getElementById('fileInput');
    const btnCloseSidebar = document.getElementById('btnCloseSidebar');
    const statusBadge = document.getElementById('statusBadge');
    const stepCounter = document.getElementById('stepCounter');
    const stepsContainer = document.getElementById('stepsContainer');
    const stepsList = document.getElementById('stepsList');
    const emptyState = document.getElementById('emptyState');

    // Add Step Modal DOM
    const btnAddStep = document.getElementById('btnAddStep');
    const addStepModal = document.getElementById('addStepModal');
    const btnCloseModal = document.getElementById('btnCloseModal');
    const btnCancelModal = document.getElementById('btnCancelModal');
    const btnSaveStep = document.getElementById('btnSaveStep');
    const stepType = document.getElementById('stepType');
    const groupSelector = document.getElementById('groupSelector');
    const groupValue = document.getElementById('groupValue');
    const groupUrl = document.getElementById('groupUrl');
    const groupDelay = document.getElementById('groupDelay');
    const groupJs = document.getElementById('groupJs');
    const stepHint = document.getElementById('stepHint');
    const btnInspect = document.getElementById('btnInspect');
    const stepSelectorInput = document.getElementById('stepSelector');

    // ─── Validation Constants (Bugs 5.1, 5.3) ──────────────────────────────
    const VALID_TYPES = ['click', 'input', 'change', 'keypress', 'goto', 'delay', 'hover', 'javascript'];
    const MAX_IMPORT_STEPS = 500;

    // ─── State ────────────────────────────────────────────────────────────
    let currentState = {
        isRecording: false,
        isPlaying: false,
        taskQueue: [],
        currentStep: 0,
    };
    let dragStartIndex = null;
    let editStepIndex = null;
    let isInspecting = false;

    // ─── Initialize ───────────────────────────────────────────────────────
    chrome.runtime.sendMessage({ type: 'GET_STATE' }, (response) => {
        if (response) {
            currentState = response;
            render();
        }
    });

    // ─── Listen for State Updates from Background ─────────────────────────
    chrome.runtime.onMessage.addListener((msg) => {
        if (msg.type === 'STATE_UPDATE' && msg.state) {
            currentState = msg.state;
            render();
        }
    });

    // ─── Render UI ────────────────────────────────────────────────────────
    function render() {
        const { isRecording, isPlaying, taskQueue, currentStep } = currentState;

        // Status badge
        statusBadge.className = 'status-badge';
        const statusText = statusBadge.querySelector('.status-text');
        if (isRecording) {
            statusBadge.classList.add('recording');
            statusText.textContent = 'Recording';
        } else if (isPlaying) {
            statusBadge.classList.add('playing');
            statusText.textContent = `Playing ${currentStep + 1}/${taskQueue.length}`;
        } else {
            statusText.textContent = 'Idle';
        }

        // Record button
        btnRecord.classList.toggle('active', isRecording);
        btnRecord.querySelector('span').textContent = isRecording ? 'Stop' : 'Record';
        btnRecord.disabled = isPlaying;

        // Play button
        btnPlay.classList.toggle('active', isPlaying);
        btnPlay.querySelector('span').textContent = isPlaying ? 'Stop' : 'Play';
        btnPlay.disabled = isRecording || taskQueue.length === 0;

        // Clear button
        btnClear.disabled = isRecording || isPlaying || taskQueue.length === 0;

        // Export button
        btnExport.disabled = taskQueue.length === 0;

        // Step counter
        stepCounter.innerHTML = `<span class="step-count">${taskQueue.length}</span> step${taskQueue.length !== 1 ? 's' : ''} recorded`;

        // Steps list
        renderSteps(taskQueue, currentStep, isPlaying);

        // If we have a draft selector from the inspector, populate it
        if (currentState.draftSelector) {
            // Open modal if it's closed (likely standard flow)
            if (addStepModal.classList.contains('hidden')) {
                showModal();
            }
            stepSelectorInput.value = currentState.draftSelector;
            // Also might want to stop inspection if we was
            isInspecting = false;
            btnInspect.classList.remove('active');
        }
    }

    function renderSteps(queue, currentStep, isPlaying) {
        if (queue.length === 0) {
            emptyState.style.display = 'flex';
            stepsList.style.display = 'none';
            return;
        }

        emptyState.style.display = 'none';
        stepsList.style.display = 'block';
        stepsList.innerHTML = '';

        queue.forEach((step, i) => {
            const li = document.createElement('li');
            li.className = 'step-item';
            li.draggable = true;
            li.dataset.index = i;
            if (isPlaying && i === currentStep) {
                li.classList.add('active');
            }

            // Action type icon color
            const typeBadgeClass = step.type === 'click' ? 'click'
                : step.type === 'input' ? 'input'
                    : step.type === 'keypress' ? 'keypress'
                        : 'change';

            // Truncate selector for display
            const safeSelector = step.selector || '';
            const shortSelector = safeSelector.length > 40
                ? safeSelector.substring(0, 37) + '...'
                : safeSelector;

            let valueHtml = '';
            if (step.value !== undefined && step.value !== null) {
                // If it's an input/change step, make it editable
                if (step.type === 'input' || step.type === 'change') {
                    valueHtml = `
                        <div class="step-value">
                            → <input type="text" 
                                     class="edit-value" 
                                     data-index="${i}" 
                                     value="${escapeHtml(String(step.value))}"
                                     placeholder="Value...">
                        </div>`;
                } else if (step.type === 'keypress') {
                    valueHtml = `<div class="step-value">→ [${escapeHtml(String(step.value))}]</div>`;
                } else {
                    const displayVal = String(step.value).length > 25
                        ? String(step.value).substring(0, 22) + '...'
                        : String(step.value);
                    valueHtml = `<div class="step-value">→ "${escapeHtml(displayVal)}"</div>`;
                }
            } else if (step.text) {
                const displayText = step.text.length > 25
                    ? step.text.substring(0, 22) + '...'
                    : step.text;
                valueHtml = `<div class="step-value">"${escapeHtml(displayText)}"</div>`;
            } else if (step.type === 'goto') {
                valueHtml = `<div class="step-value">🔗 ${escapeHtml(step.url)}</div>`;
            } else if (step.type === 'delay') {
                valueHtml = `<div class="step-value">⏳ ${step.delayTime || step.delay} ms</div>`;
            } else if (step.type === 'javascript') {
                const jsSnippet = String(step.value || '').substring(0, 30);
                valueHtml = `<div class="step-value"><i>Eval:</i> ${escapeHtml(jsSnippet)}...</div>`;
            }

            // Delay editing (User Request)
            const delayValue = step.delay || 0;
            const delayHtml = `
                <div class="step-delay">
                    Wait: <input type="number" 
                                 class="edit-delay" 
                                 data-index="${i}" 
                                 value="${delayValue}"
                                 min="0"
                                 step="100"> ms
                </div>
            `;

            // Step controls (New Feature)
            const controlsHtml = `
                <div class="step-controls">
                    <button class="btn-step-action play-from" data-index="${i}" title="Play from here">
                        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                    </button>
                    <button class="btn-step-action record-from" data-index="${i}" title="Record from here">
                        <svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="8"/></svg>
                    </button>
                    <button class="btn-step-action edit-step" data-index="${i}" title="Edit step">
                        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a.996.996 0 000-1.41l-2.34-2.34a.996.996 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
                    </button>
                    <button class="btn-step-action delete-step" data-index="${i}" title="Delete step">
                        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
                    </button>
                </div>
            `;

            // Optional Step editing (New Feature)
            const isOptional = step.optional ? 'checked' : '';
            const optionalHtml = `
                <div class="step-optional">
                    <label>
                        <input type="checkbox" class="edit-optional" data-index="${i}" ${isOptional}>
                        Optional
                    </label>
                </div>
            `;

            // Bug 5.4: escape step.tag to prevent XSS from crafted JSON imports
            li.innerHTML = `
        <div class="drag-handle" title="Drag to reorder"><svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><path d="M4 15h16v-2H4v2zm0 4h16v-2H4v2zm0-8h16V9H4v2zm0-6v2h16V5H4z"/></svg></div>
        <div class="step-number">${i + 1}</div>
        <div class="step-info">
          <div class="step-action">
            <span class="step-type-badge ${typeBadgeClass}">${escapeHtml(step.type)}</span>
            ${step.tag ? `<span>${escapeHtml(step.tag)}</span>` : ''}
            ${step.type === 'delay' ? '<span>Manual Delay</span>' : ''}
            ${step.type === 'goto' ? '<span>Navigation</span>' : ''}
            ${step.type === 'javascript' ? '<span>Page Context Code</span>' : ''}
          </div>
          <div class="step-selector">${escapeHtml(shortSelector)}</div>
          ${valueHtml}
          <div style="display:flex; align-items:center;">
              ${delayHtml}
              ${optionalHtml}
          </div>
        </div>
        ${controlsHtml}
      `;

            // HTML5 Drag & Drop Logic (Phase 4)
            li.addEventListener('dragstart', (e) => {
                dragStartIndex = i;
                e.dataTransfer.effectAllowed = 'move';
                // Defer adding the class so the dragged ghost image looks normal
                setTimeout(() => li.classList.add('dragging'), 0);
            });

            li.addEventListener('dragover', (e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
            });

            li.addEventListener('dragenter', (e) => {
                e.preventDefault();
                if (dragStartIndex !== i) {
                    li.classList.add('drag-over');
                }
            });

            li.addEventListener('dragleave', (e) => {
                li.classList.remove('drag-over');
            });

            li.addEventListener('drop', (e) => {
                e.stopPropagation();
                li.classList.remove('drag-over');

                const dragEndIndex = i;
                if (dragStartIndex !== null && dragStartIndex !== dragEndIndex) {
                    // Reorder the array locally
                    const itemOne = currentState.taskQueue.splice(dragStartIndex, 1)[0];
                    currentState.taskQueue.splice(dragEndIndex, 0, itemOne);

                    // Sync to background
                    chrome.runtime.sendMessage({
                        type: 'IMPORT_TASKS',
                        tasks: currentState.taskQueue
                    });

                    // Rerender
                    render();
                }
            });

            li.addEventListener('dragend', () => {
                li.classList.remove('dragging');
                dragStartIndex = null;
                stepsList.querySelectorAll('.step-item').forEach(x => x.classList.remove('drag-over'));
            });

            stepsList.appendChild(li);
        });

        // Add event listeners for edit inputs
        const editInputs = stepsList.querySelectorAll('.edit-value');
        editInputs.forEach(input => {
            input.addEventListener('change', (e) => {
                const index = parseInt(e.target.dataset.index);
                const newValue = e.target.value;

                // Update local state
                currentState.taskQueue[index].value = newValue;

                // Sync to background
                chrome.runtime.sendMessage({
                    type: 'IMPORT_TASKS',
                    tasks: currentState.taskQueue
                });
            });

            input.addEventListener('click', (e) => e.stopPropagation());
        });

        // Add event listeners for delay inputs
        const delayInputs = stepsList.querySelectorAll('.edit-delay');
        delayInputs.forEach(input => {
            input.addEventListener('change', (e) => {
                const index = parseInt(e.target.dataset.index);
                const newDelay = parseInt(e.target.value) || 0;

                // Update local state
                currentState.taskQueue[index].delay = newDelay;

                // Sync to background
                chrome.runtime.sendMessage({
                    type: 'IMPORT_TASKS',
                    tasks: currentState.taskQueue
                });
            });

            input.addEventListener('click', (e) => e.stopPropagation());
        });

        // Add event listeners for optional checkboxes (New Feature)
        const optionalInputs = stepsList.querySelectorAll('.edit-optional');
        optionalInputs.forEach(input => {
            input.addEventListener('change', (e) => {
                const index = parseInt(e.target.dataset.index);
                const isOptional = e.target.checked;

                // Update local state
                currentState.taskQueue[index].optional = isOptional;

                // Sync to background
                chrome.runtime.sendMessage({
                    type: 'IMPORT_TASKS',
                    tasks: currentState.taskQueue
                });
            });

            input.addEventListener('click', (e) => e.stopPropagation());
        });

        // Per-step action buttons (New Feature)
        stepsList.querySelectorAll('.play-from').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const index = parseInt(e.currentTarget.dataset.index);
                chrome.runtime.sendMessage({ type: 'START_PLAYING_FROM_INDEX', index });
            });
        });

        stepsList.querySelectorAll('.record-from').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const index = parseInt(e.currentTarget.dataset.index);
                chrome.runtime.sendMessage({ type: 'START_RECORDING_FROM_INDEX', index });
            });
        });

        stepsList.querySelectorAll('.edit-step').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const index = parseInt(e.currentTarget.dataset.index);
                const step = currentState.taskQueue[index];

                editStepIndex = index;
                document.querySelector('#addStepModal h3').textContent = 'Edit Step';
                btnSaveStep.textContent = 'Save Changes';

                document.getElementById('stepSelector').value = step.selector || '';
                document.getElementById('stepValue').value = step.type !== 'javascript' ? (step.value || '') : '';
                document.getElementById('stepJs').value = step.type === 'javascript' ? (step.value || '') : '';
                document.getElementById('stepUrl').value = step.url || '';
                document.getElementById('stepDelayTime').value = step.delayTime || step.delay || '2000';

                stepType.value = step.type;
                stepType.dispatchEvent(new Event('change'));
                addStepModal.classList.remove('hidden');
            });
        });

        stepsList.querySelectorAll('.delete-step').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const index = parseInt(e.currentTarget.dataset.index);
                // Safari blocks confirm() in popups, remove it to fix deletion
                chrome.runtime.sendMessage({ type: 'DELETE_STEP', index });
            });
        });

        // Auto-scroll to active step during playback
        if (isPlaying) {
            const activeItem = stepsList.querySelector('.step-item.active');
            if (activeItem) {
                activeItem.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        }
    }

    // ─── Event Handlers ───────────────────────────────────────────────────

    btnRecord.addEventListener('click', () => {
        if (currentState.isRecording) {
            chrome.runtime.sendMessage({ type: 'STOP_RECORDING' });
        } else {
            chrome.runtime.sendMessage({ type: 'START_RECORDING' });
        }
    });

    btnPlay.addEventListener('click', () => {
        if (currentState.isPlaying) {
            chrome.runtime.sendMessage({ type: 'STOP_PLAYING' });
        } else {
            chrome.runtime.sendMessage({ type: 'START_PLAYING' });
        }
    });

    if (btnCloseSidebar) {
        btnCloseSidebar.addEventListener('click', () => {
            window.close();
        });
    }

    btnClear.addEventListener('click', () => {
        // Safari popups sometimes block confirm(). Removing for better reliability.
        chrome.runtime.sendMessage({ type: 'CLEAR_TASKS' });
    });

    // ─── Add Step Modal Logic (Phase 3) ───────────────────────────────────

    function hideModal() {
        addStepModal.classList.add('hidden');
    }

    function showModal() {
        // Reset form
        editStepIndex = null;
        document.querySelector('#addStepModal h3').textContent = 'Add Manual Step';
        btnSaveStep.textContent = 'Insert Step';

        document.getElementById('stepSelector').value = '';
        document.getElementById('stepValue').value = '';
        document.getElementById('stepUrl').value = '';
        document.getElementById('stepDelayTime').value = '2000';
        document.getElementById('stepJs').value = '';
        stepType.value = 'click';
        stepType.dispatchEvent(new Event('change'));
        addStepModal.classList.remove('hidden');
    }

    btnAddStep.addEventListener('click', showModal);
    btnCloseModal.addEventListener('click', hideModal);
    btnCancelModal.addEventListener('click', hideModal);

    stepType.addEventListener('change', (e) => {
        const type = e.target.value;
        groupSelector.classList.add('hidden');
        groupValue.classList.add('hidden');
        groupUrl.classList.add('hidden');
        groupDelay.classList.add('hidden');
        groupJs.classList.add('hidden');

        if (type === 'click' || type === 'hover') {
            groupSelector.classList.remove('hidden');
            stepHint.textContent = type === 'click' ? 'Wait for an element matching the selector and click it.' : 'Wait for an element and simulate a mouse hover over it.';
        } else if (type === 'input' || type === 'keypress') {
            groupSelector.classList.remove('hidden');
            groupValue.classList.remove('hidden');
            stepHint.textContent = 'Wait for an element, then input text or send a keypress.';
        } else if (type === 'goto') {
            groupUrl.classList.remove('hidden');
            stepHint.textContent = 'Navigate the tab directly to this URL.';
        } else if (type === 'delay') {
            groupDelay.classList.remove('hidden');
            stepHint.textContent = 'Pause execution for the specified milliseconds.';
        } else if (type === 'javascript') {
            groupJs.classList.remove('hidden');
            stepHint.textContent = 'Execute custom JS in the page context. Bypasses waiting for selectors.';
        }
    });

    btnSaveStep.addEventListener('click', () => {
        const type = stepType.value;
        const selector = document.getElementById('stepSelector').value.trim();
        const value = type === 'javascript' ? document.getElementById('stepJs').value : document.getElementById('stepValue').value;
        const url = document.getElementById('stepUrl').value.trim();
        const delayTime = parseInt(document.getElementById('stepDelayTime').value) || 0;

        // Basic Validation
        if (['click', 'input', 'keypress', 'hover'].includes(type) && !selector) {
            alert('A CSS Selector is required for this action.');
            return;
        }
        if (type === 'goto' && !url) {
            alert('A valid URL is required.');
            return;
        }
        if (type === 'javascript' && !value.trim()) {
            alert('Custom JavaScript code is required.');
            return;
        }

        const newStep = {
            type: type,
            selector: selector,
            url: url || (currentState.taskQueue.length > 0 ? currentState.taskQueue[currentState.taskQueue.length - 1].url : ''),
            value: ['input', 'keypress', 'javascript'].includes(type) ? value : undefined,
            delayTime: type === 'delay' ? delayTime : undefined,
            timestamp: Date.now()
        };

        if (editStepIndex !== null) {
            // Keep existing properties like 'optional', 'tag', etc.
            const updatedStep = { ...currentState.taskQueue[editStepIndex], ...newStep };
            currentState.taskQueue[editStepIndex] = updatedStep;

            chrome.runtime.sendMessage({
                type: 'IMPORT_TASKS',
                tasks: currentState.taskQueue
            }, (res) => {
                if (res && res.ok) hideModal();
            });
        } else {
            chrome.runtime.sendMessage({
                type: 'MANUAL_ADD_STEP',
                step: newStep
            }, (res) => {
                if (res && res.ok) hideModal();
            });
        }
    });

    // ─── Export JSON (Safari Compatible) ──────────────────────────────────

    btnExport.addEventListener('click', () => {
        const data = {
            name: 'GhostOperator Recording',
            version: '1.0.0',
            exportedAt: new Date().toISOString(),
            steps: currentState.taskQueue,
        };

        const jsonString = JSON.stringify(data, null, 2);
        const filename = `ghost-recording-${Date.now()}.json`;

        // Safari treats Blob URLs as navigation targets in extensions. 
        // Using a Base64 Data URI is more reliable for downloads.
        const base64Data = btoa(unescape(encodeURIComponent(jsonString)));
        const dataUri = `data:application/json;base64,${base64Data}`;

        if (typeof chrome.downloads !== 'undefined') {
            chrome.downloads.download({
                url: dataUri,
                filename: filename
                // Safari does not support 'saveAs' and it can cause navigation issues
            });
        } else {
            // Fallback for missing chrome.downloads
            const a = document.createElement('a');
            a.href = dataUri;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
        }
    });

    // ─── Import JSON (Bugs 5.1, 5.2, 5.3, 5.4 — hardened validation) ────

    btnImport.addEventListener('click', () => {
        fileInput.click();
    });

    fileInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = (event) => {
            try {
                const data = JSON.parse(event.target.result);
                const steps = Array.isArray(data)
                    ? data                  // Plain array format
                    : data.steps || [];     // Object with "steps" key

                if (!Array.isArray(steps) || steps.length === 0) {
                    alert('Invalid recording file: no steps found.');
                    return;
                }

                // Bug 5.3: Size limit
                if (steps.length > MAX_IMPORT_STEPS) {
                    alert(`Recording too large: ${steps.length} steps (max ${MAX_IMPORT_STEPS}).`);
                    return;
                }

                // Bugs 5.1, 5.2: Thorough validation
                const errors = [];
                const sanitized = steps.map((s, i) => {
                    if (!s.type || !VALID_TYPES.includes(s.type)) {
                        errors.push(`Step ${i + 1}: invalid type "${s.type || '(missing)'}"`);
                    }

                    // Context-aware validation
                    const needsSelector = ['click', 'input', 'change', 'hover', 'keypress'].includes(s.type);
                    if (needsSelector && (!s.selector || typeof s.selector !== 'string' || s.selector.trim() === '')) {
                        errors.push(`Step ${i + 1}: missing or empty selector for type "${s.type}"`);
                    }

                    const needsUrl = ['goto'].includes(s.type);
                    if (needsUrl && (!s.url || typeof s.url !== 'string')) {
                        errors.push(`Step ${i + 1}: missing URL for type "${s.type}"`);
                    }

                    // Bug 5.4: Sanitize tag to prevent XSS when rendered
                    return { ...s, tag: (s.tag || '').replace(/[<>"'&]/g, '') };
                });

                if (errors.length > 0) {
                    const preview = errors.slice(0, 5).join('\n');
                    const suffix = errors.length > 5 ? `\n...and ${errors.length - 5} more` : '';
                    alert(`Import validation errors:\n${preview}${suffix}`);
                    return;
                }

                chrome.runtime.sendMessage({ type: 'IMPORT_TASKS', tasks: sanitized });
            } catch (err) {
                alert('Failed to parse JSON file: ' + err.message);
            }
        };

        reader.readAsText(file);
        // Reset file input so the same file can be imported again
        fileInput.value = '';
    });

    // ─── Helpers ──────────────────────────────────────────────────────────

    // ─── Inspector Logic (Phase 5) ─────────────────────────────────────────

    btnInspect.addEventListener('click', () => {
        if (isInspecting) {
            stopInspection();
        } else {
            startInspection();
        }
    });

    function startInspection() {
        isInspecting = true;
        btnInspect.classList.add('active');
        chrome.runtime.sendMessage({ type: 'START_INSPECTION' });
        // Close modal temporarily or just let it stay but dimmed? 
        // Better: Minimize popup/notify user
        window.close(); // Closing popup is standard for "eye-dropper" style tools
    }

    function stopInspection() {
        isInspecting = false;
        btnInspect.classList.remove('active');
        chrome.runtime.sendMessage({ type: 'STOP_INSPECTION' });
    }

    // Listen for picked selector
    chrome.runtime.onMessage.addListener((msg) => {
        if (msg.type === 'SELECTOR_PICKED') {
            // If the popup was closed, we might need a way to reopen or persist
            // Actually, background.js can save it to a temporary 'draftSelector' state
            render();
        }
        return true;
    });

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }
});
