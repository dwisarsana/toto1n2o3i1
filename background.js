/**
 * GhostOperator — background.js (Service Worker)
 * ================================================
 * Single Source of Truth for the extension's global state.
 *
 * Responsibilities:
 *  1. Manage state: isRecording, isPlaying, taskQueue, currentStep
 *  2. Persist FULL state to chrome.storage.local (survives SW restarts)
 *  3. Inject content scripts (recorder.js / executor.js) on demand
 *  4. Handle page-navigation race conditions via chrome.tabs.onUpdated
 *  5. Route messages between popup ↔ content scripts
 *
 * QA Fixes Applied:
 *  - [1.1] Persist full state (not just taskQueue) to survive SW restarts
 *  - [1.2] Back/Forward URL mismatch guard pauses playback
 *  - [2.2] allFrames: true for iFrame support
 *  - [4.1] navigationPending lock prevents double-fire after navigation
 *  - [4.2] sendStepWithRetry replaces hard 100ms delay
 */

// ─── In-Memory State ────────────────────────────────────────────────────────
let state = {
  isRecording: false,
  isPlaying: false,
  taskQueue: [],
  currentStep: 0,
  activeTabId: null,
  insertIndex: null,
  draftSelector: '',
};

// Navigation lock to prevent double execution (Bug 4.1)
let navigationPending = false;

// ─── Network Monitoring (New Feature: Wait for Network Idle) ────────────────
let activeNetworkRequests = 0;

if (chrome.webRequest) {
  const filters = { urls: ["<all_urls>"] };

  chrome.webRequest.onBeforeRequest.addListener((details) => {
    // Only track requests from the main frame or subframes (ignore background extension requests)
    if (details.type === 'xmlhttprequest' || details.type === 'fetch' || details.type === 'main_frame' || details.type === 'sub_frame') {
      activeNetworkRequests++;
    }
  }, filters);

  const onComplete = (details) => {
    if (details.type === 'xmlhttprequest' || details.type === 'fetch' || details.type === 'main_frame' || details.type === 'sub_frame') {
      activeNetworkRequests = Math.max(0, activeNetworkRequests - 1);
    }
  };

  chrome.webRequest.onCompleted.addListener(onComplete, filters);
  chrome.webRequest.onErrorOccurred.addListener(onComplete, filters);
}

// ─── Restore persisted state on service-worker startup (Bug 1.1) ────────────
chrome.storage.local.get(
  ['taskQueue', 'isRecording', 'isPlaying', 'currentStep', 'activeTabId', 'insertIndex', 'draftSelector'],
  (result) => {
    if (result.taskQueue) state.taskQueue = result.taskQueue;
    if (result.insertIndex !== undefined) state.insertIndex = result.insertIndex;
    if (result.draftSelector !== undefined) state.draftSelector = result.draftSelector;

    // Resume playback if SW was killed mid-playback
    if (result.isPlaying) {
      state.isPlaying = true;
      state.currentStep = result.currentStep || 0;
      state.activeTabId = result.activeTabId || null;
      if (state.activeTabId) {
        setTimeout(() => executeCurrentStep(), 500);
      }
    }

    // Resume recording if SW was killed mid-recording
    if (result.isRecording) {
      state.isRecording = true;
      state.activeTabId = result.activeTabId || null;
      if (state.activeTabId) {
        injectScript(state.activeTabId, 'recorder.js');
      }
    }
  }
);

// ─── Persist helpers (Bug 1.1 — persist FULL state) ─────────────────────────
function persistState() {
  chrome.storage.local.set({
    taskQueue: state.taskQueue,
    isRecording: state.isRecording,
    isPlaying: state.isPlaying,
    currentStep: state.currentStep,
    activeTabId: state.activeTabId,
    insertIndex: state.insertIndex,
  });
}

// ─── Script injection helper (Bug 2.2 — allFrames for iFrame support) ──────
async function injectScript(tabId, file) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: [file],
    });
  } catch (err) {
    console.warn(`[GhostOperator] Failed to inject ${file}:`, err.message);
  }
}

// ─── Send Step with Retry (Bug 4.2 — exponential backoff) ──────────────────
async function sendStepWithRetry(tabId, step, stepIndex, totalSteps, attempts = 0) {
  const MAX_ATTEMPTS = 5;
  const BASE_DELAY = 150;

  if (!state.isPlaying) return; // Abort if stopped

  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'EXECUTE_STEP',
      step,
      stepIndex,
      totalSteps,
    });
  } catch (err) {
    if (attempts < MAX_ATTEMPTS) {
      const delay = BASE_DELAY * Math.pow(2, attempts); // 150, 300, 600, 1200, 2400
      console.log(`[GhostOperator] Retry ${attempts + 1}/${MAX_ATTEMPTS} in ${delay}ms`);
      setTimeout(() =>
        sendStepWithRetry(tabId, step, stepIndex, totalSteps, attempts + 1),
        delay
      );
    } else {
      console.error('[GhostOperator] Failed to send step after max retries');
      state.isPlaying = false;
      persistState();
      broadcastStateUpdate();
    }
  }
}

// ─── Execute current step ───────────────────────────────────────────────────
async function executeCurrentStep() {
  if (!state.isPlaying) return;

  const step = state.taskQueue[state.currentStep];
  if (!step) {
    // All steps completed
    state.isPlaying = false;
    state.currentStep = 0;
    state.activeTabId = null;
    persistState();
    broadcastStateUpdate();
    return;
  }

  // If the step's URL differs from the current tab URL, navigate first.
  // The tabs.onUpdated listener will re-inject and continue.
  try {
    const tab = await chrome.tabs.get(state.activeTabId);
    const stepUrlBase = normalizeUrl(step.url);
    const tabUrlBase = normalizeUrl(tab.url);

    if (stepUrlBase !== tabUrlBase) {
      // Set navigation lock (Bug 4.1)
      navigationPending = true;
      await chrome.tabs.update(state.activeTabId, { url: step.url });
      return; // onUpdated will call executeCurrentStep again
    }
  } catch (err) {
    console.warn('[GhostOperator] Tab access error:', err.message);
  }

  // Inject executor and send the step with retry logic
  await injectScript(state.activeTabId, 'executor.js');
  await sendStepWithRetry(
    state.activeTabId,
    step,
    state.currentStep,
    state.taskQueue.length
  );
}

// ─── Normalize URL (strip hash, trailing slash) ─────────────────────────────
function normalizeUrl(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname.replace(/\/$/, '') + u.search;
  } catch {
    return url || '';
  }
}

// ─── Broadcast state to popup ───────────────────────────────────────────────
function broadcastStateUpdate() {
  chrome.runtime.sendMessage({
    type: 'STATE_UPDATE',
    state: {
      isRecording: state.isRecording,
      isPlaying: state.isPlaying,
      taskQueue: state.taskQueue,
      currentStep: state.currentStep,
      draftSelector: state.draftSelector,
    },
  }).catch(() => { });
}

// ─── Message Router ─────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.type) {

    // ── Get current state (popup init) ──
    case 'GET_STATE':
      sendResponse({
        isRecording: state.isRecording,
        isPlaying: state.isPlaying,
        taskQueue: state.taskQueue,
        currentStep: state.currentStep,
        draftSelector: state.draftSelector,
      });
      return true;

    // ── Start recording ──
    case 'START_RECORDING':
      state.isRecording = true;
      state.isPlaying = false;
      state.taskQueue = [];
      state.currentStep = 0;
      state.insertIndex = null;
      persistState();

      chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
        if (tabs[0]) {
          state.activeTabId = tabs[0].id;
          persistState();
          await injectScript(tabs[0].id, 'recorder.js');
        }
        broadcastStateUpdate();
      });
      sendResponse({ ok: true });
      return true;

    // ── Start recording from a specific step (New Feature) ──
    case 'START_RECORDING_FROM_INDEX':
      state.isRecording = true;
      state.isPlaying = false;
      state.insertIndex = msg.index + 1; // Insert AFTER the selected step
      persistState();

      chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
        if (tabs[0]) {
          state.activeTabId = tabs[0].id;
          persistState();
          await injectScript(tabs[0].id, 'recorder.js');
        }
        broadcastStateUpdate();
      });
      sendResponse({ ok: true });
      return true;

    // ── Stop recording ──
    case 'STOP_RECORDING':
      state.isRecording = false;
      state.insertIndex = null;
      persistState();
      broadcastStateUpdate();
      sendResponse({ ok: true });
      return true;

    // ── Manual Add Step (New Feature Phase 3) ──
    case 'MANUAL_ADD_STEP':
      if (state.insertIndex !== null && state.insertIndex !== undefined) {
        state.taskQueue.splice(state.insertIndex, 0, msg.step);
        state.insertIndex++;
      } else {
        state.taskQueue.push(msg.step);
      }
      state.draftSelector = ''; // Clear draft after save
      persistState();
      broadcastStateUpdate();
      sendResponse({ ok: true });
      return true;

    // ── Record a single action from recorder.js ──
    case 'RECORD_ACTION':
      if (state.isRecording) {
        if (state.insertIndex !== null && state.insertIndex !== undefined) {
          state.taskQueue.splice(state.insertIndex, 0, msg.action);
          state.insertIndex++;
        } else {
          state.taskQueue.push(msg.action);
        }
        persistState();
        broadcastStateUpdate();
      }
      sendResponse({ ok: true });
      return true;

    // ── Start playback ──
    case 'START_PLAYING':
      if (state.taskQueue.length === 0) {
        sendResponse({ ok: false, error: 'No steps recorded' });
        return true;
      }
      state.isPlaying = true;
      state.isRecording = false;
      state.currentStep = 0;
      navigationPending = false;

      chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
        if (tabs[0]) {
          state.activeTabId = tabs[0].id;
          persistState();
          broadcastStateUpdate();
          await executeCurrentStep();
        }
      });
      sendResponse({ ok: true });
      return true;

    // ── Wait for Network Idle (New Feature) ──
    case 'WAIT_NETWORK_IDLE':
      const maxWaitTimeout = 5000; // Max 5 seconds
      const pollInterval = 100;
      let timeWaited = 0;
      let idleTime = 0;
      const requiredIdleTime = 500; // Must be 0 requests for 500ms

      const checkIdle = setInterval(() => {
        if (activeNetworkRequests === 0) {
          idleTime += pollInterval;
        } else {
          idleTime = 0; // Reset if new requests appear
        }

        timeWaited += pollInterval;

        if (idleTime >= requiredIdleTime || timeWaited >= maxWaitTimeout) {
          clearInterval(checkIdle);
          if (timeWaited >= maxWaitTimeout) {
            console.log('[GhostOperator] WAIT_NETWORK_IDLE timed out after 5s');
          } else {
            console.log(`[GhostOperator] Network idle detected after ${timeWaited}ms`);
          }
          sendResponse({ ok: true });
        }
      }, pollInterval);

      return true; // Keep message channel open for async response

    // ── Play from a specific step (New Feature) ──
    case 'START_PLAYING_FROM_INDEX':
      state.isPlaying = true;
      state.isRecording = false;
      state.currentStep = msg.index || 0;
      navigationPending = false;

      chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
        if (tabs[0]) {
          state.activeTabId = tabs[0].id;
          persistState();
          broadcastStateUpdate();
          await executeCurrentStep();
        }
      });
      sendResponse({ ok: true });
      return true;

    // ── Delete a single step (New Feature) ──
    case 'DELETE_STEP':
      if (msg.index >= 0 && msg.index < state.taskQueue.length) {
        state.taskQueue.splice(msg.index, 1);
        // Adjust currentStep if needed
        if (state.currentStep >= state.taskQueue.length) {
          state.currentStep = Math.max(0, state.taskQueue.length - 1);
        }
        persistState();
        broadcastStateUpdate();
      }
      sendResponse({ ok: true });
      return true;

    // ── Stop playback ──
    case 'STOP_PLAYING':
      state.isPlaying = false;
      state.currentStep = 0;
      state.activeTabId = null;
      navigationPending = false;
      persistState();
      broadcastStateUpdate();
      // Signal executor to abort any in-flight waitForElement
      if (state.activeTabId) {
        chrome.tabs.sendMessage(state.activeTabId, { type: 'STOP_PLAYING_SIGNAL' }).catch(() => { });
      }
      sendResponse({ ok: true });
      return true;

    // ── Executor signals it finished a step (Bug 4.1 — navigation lock) ──
    case 'STEP_COMPLETED':
      if (state.isPlaying) {
        state.currentStep++;
        persistState();
        broadcastStateUpdate();
        // Only schedule next step if a navigation isn't pending.
        // If navigationPending, tabs.onUpdated will handle resumption.
        if (!navigationPending) {
          setTimeout(() => executeCurrentStep(), 300);
        }
      }
      sendResponse({ ok: true });
      return true;

    // ── Executor signals an error ──
    case 'STEP_ERROR':
      console.error(`[GhostOperator] Step ${state.currentStep} failed:`, msg.error);
      state.isPlaying = false;
      persistState();
      broadcastStateUpdate();

      // Auto-Screenshot on Error (New Feature)
      if (state.activeTabId) {
        chrome.tabs.captureVisibleTab(state.activeTabId, { format: 'png' }, (dataUrl) => {
          if (chrome.runtime.lastError) {
            console.error('[GhostOperator] Screenshot error:', chrome.runtime.lastError.message);
          } else if (dataUrl) {
            const filename = `ghost-error-${Date.now()}.png`;
            if (typeof chrome.downloads !== 'undefined') {
              chrome.downloads.download({ url: dataUrl, filename });
            } else {
              // Fallback if downloads API is unavailable
              chrome.scripting.executeScript({
                target: { tabId: state.activeTabId },
                func: (url, name) => {
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = name;
                  a.click();
                },
                args: [dataUrl, filename]
              }).catch(err => console.error('[GhostOperator] Script Fallback Error', err));
            }
          }
        });
      }

      sendResponse({ ok: true });
      return true;

    // ── Import task queue from JSON ──
    case 'IMPORT_TASKS':
      state.taskQueue = msg.tasks || [];
      state.currentStep = 0;
      persistState();
      broadcastStateUpdate();
      sendResponse({ ok: true });
      return true;

    // ── Clear all recorded tasks ──
    case 'CLEAR_TASKS':
      state.taskQueue = [];
      state.currentStep = 0;
      state.isRecording = false;
      state.isPlaying = false;
      persistState();
      broadcastStateUpdate();
      sendResponse({ ok: true });
      return true;

    // ── Inspect Logic (Phase 5) ──
    case 'START_INSPECTION':
      chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
        if (tabs[0]) {
          state.activeTabId = tabs[0].id;
          await injectScript(tabs[0].id, 'recorder.js');
          chrome.tabs.sendMessage(tabs[0].id, { type: 'ENABLE_INSPECTOR' });
        }
      });
      sendResponse({ ok: true });
      return true;

    case 'STOP_INSPECTION':
      chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
        if (tabs[0]) {
          chrome.tabs.sendMessage(tabs[0].id, { type: 'DISABLE_INSPECTOR' });
        }
      });
      sendResponse({ ok: true });
      return true;

    case 'SELECTOR_PICKED':
      state.draftSelector = msg.selector;
      persistState();
      broadcastStateUpdate();
      sendResponse({ ok: true });
      return true;

    default:
      sendResponse({ ok: false, error: 'Unknown message type' });
      return true;
  }
});

// ─── Tab Navigation Handler (Bugs 1.2 + 4.1) ───────────────────────────────
// Re-inject scripts after page navigations to maintain persistence.
// Includes URL mismatch guard for Back/Forward and navigation lock reset.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tabId !== state.activeTabId) return;
  if (changeInfo.status !== 'complete') return;

  if (state.isRecording) {
    // Re-inject recorder on the new page
    injectScript(tabId, 'recorder.js');
  }

  if (state.isPlaying) {
    // Clear navigation lock (Bug 4.1)
    navigationPending = false;

    // Guard: if the user navigated manually (Back/Forward) to a URL
    // that doesn't match the current step, pause playback (Bug 1.2)
    const step = state.taskQueue[state.currentStep];
    if (step) {
      const expectedUrl = normalizeUrl(step.url);
      const actualUrl = normalizeUrl(tab.url);
      if (expectedUrl !== actualUrl) {
        console.warn('[GhostOperator] URL mismatch — pausing playback.',
          { expected: expectedUrl, actual: actualUrl });
        state.isPlaying = false;
        persistState();
        broadcastStateUpdate();
        return;
      }
    }

    // Resume playback on the new page
    setTimeout(() => executeCurrentStep(), 200);
  }
});

// ─── Sidebar Toggle (New Feature) ───────────────────────────────────────────
if (chrome.sidePanel) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error) => console.error(error));
}

// ─── Context Menu (Open Sidebar) ─────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'openSidePanel',
    title: 'Open GhostOperator Sidebar',
    contexts: ['all']
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'openSidePanel') {
    // Open the side panel in the current window
    chrome.sidePanel.open({ windowId: tab.windowId })
      .catch((error) => console.error(error));
  }
});
