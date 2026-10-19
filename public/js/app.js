/**
 * Smart Drive File Manager - Frontend Application Coordinator (v3 Architecture)
 */

import { initAuth, login, reconnectDrive, getAccessToken, getProfile, logout, deleteAccount } from './auth.js';
import { validateStorageQuota, ensureWorkspaceFolder, fetchStorageQuota, fetchWorkspaceFiles, WORKSPACE_FOLDER_NAME } from './driveManager.js';
import { uploadFileResumable, FatalUploadError } from './uploadEngine.js';

// Application State
const state = {
  user: null,
  folderId: null,
  accessToken: null,
  uploadControllers: new Map(), // fileId -> AbortController
};

// UI Elements
const el = {
  heroView: document.getElementById('hero-view'),
  dashboardView: document.getElementById('dashboard-view'),
  loginBtn: document.getElementById('login-btn'),
  reconsentModal: document.getElementById('reconsent-modal'),
  reconsentBtn: document.getElementById('reconsent-btn'),
  logoutBtn: document.getElementById('logout-btn'),
  deleteAccountBtn: document.getElementById('delete-account-btn'),
  userBadge: document.getElementById('user-badge'),
  navAvatar: document.getElementById('nav-avatar'),
  navUsername: document.getElementById('nav-username'),
  welcomeMessage: document.getElementById('welcome-message'),
  folderIdDisplay: document.getElementById('folder-id-display'),
  quotaStatsText: document.getElementById('quota-stats-text'),
  quotaBarFill: document.getElementById('quota-bar-fill'),
  dropZone: document.getElementById('drop-zone'),
  browseBtn: document.getElementById('browse-btn'),
  fileInput: document.getElementById('file-input'),
  uploadQueueSection: document.getElementById('upload-queue-section'),
  uploadQueueList: document.getElementById('upload-queue-list'),
  queueCountBadge: document.getElementById('queue-count-badge'),
  refreshFilesBtn: document.getElementById('refresh-files-btn'),
  filesTableBody: document.getElementById('files-table-body'),
  toastContainer: document.getElementById('toast-container'),
  setupModal: document.getElementById('setup-modal'),
  setupClientId: document.getElementById('setup-client-id'),
  setupClientSecret: document.getElementById('setup-client-secret'),
  setupSaveBtn: document.getElementById('setup-save-btn'),
  setupCancelBtn: document.getElementById('setup-cancel-btn'),
};

/**
 * Shows user-facing toast alert
 */
function showToast(message, type = 'info', durationMs = 4500) {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;

  const icon = type === 'error' ? 'fa-circle-xmark' : type === 'success' ? 'fa-circle-check' : 'fa-circle-info';
  toast.innerHTML = `<i class="fa-solid ${icon}"></i><span>${message}</span>`;

  el.toastContainer.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(20px)';
    setTimeout(() => toast.remove(), 300);
  }, durationMs);
}

/**
 * Formats bytes into human-readable representation
 */
function formatBytes(bytes, decimals = 1) {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

/**
 * Initializes Application
 */
let isConfigured = false;

function setupGis(id) {
  try {
    initAuth({
      clientId: id,
      onLoginSuccess: handleAuthSuccess,
      onReconsentRequired: () => {
        el.reconsentModal.classList.add('active');
      },
      onError: (err) => {
        showToast(err, 'error');
      },
    });
    isConfigured = true;
    return true;
  } catch (authInitErr) {
    console.warn('GIS Init warning:', authInitErr.message);
    return false;
  }
}

async function initApp() {
  // 1. Fetch public client configuration from backend
  let clientId = '';
  try {
    const configRes = await fetch('/api/config');
    if (configRes.ok) {
      const data = await configRes.json();
      clientId = data.clientId;
      isConfigured = Boolean(data.isConfigured);
    }
  } catch (err) {
    console.warn('Could not fetch client config:', err);
  }

  // 2. Setup Google Identity Services Client
  if (clientId && isConfigured) {
    setupGis(clientId);
  }

  // 3. Check for existing active session cookie
  try {
    const existingProfile = await getProfile();
    if (existingProfile && existingProfile.uid) {
      await handleAuthSuccess(existingProfile);
    }
  } catch {
    // Unauthenticated, stay on hero view
  }

  // 4. Attach Event Listeners
  attachEventListeners();
}

/**
 * Attaches UI Event Listeners
 */
function attachEventListeners() {
  // Login Button
  el.loginBtn.addEventListener('click', () => {
    if (!isConfigured) {
      el.setupModal.classList.add('active');
      return;
    }
    try {
      login();
    } catch (err) {
      if (err.message?.includes('not initialized')) {
        el.setupModal.classList.add('active');
      } else {
        showToast(err.message, 'error');
      }
    }
  });

  // Setup Modal Actions
  el.setupCancelBtn.addEventListener('click', () => {
    el.setupModal.classList.remove('active');
  });

  el.setupSaveBtn.addEventListener('click', async () => {
    const enteredId = el.setupClientId.value.trim();
    const enteredSecret = el.setupClientSecret.value.trim();

    if (!enteredId || !enteredId.includes('.apps.googleusercontent.com')) {
      showToast('Please enter a valid Client ID ending with .apps.googleusercontent.com', 'error');
      return;
    }

    try {
      el.setupSaveBtn.disabled = true;
      el.setupSaveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';

      const saveRes = await fetch('/api/config/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: enteredId, clientSecret: enteredSecret }),
      });

      const data = await saveRes.json();
      if (!saveRes.ok) {
        throw new Error(data.message || 'Failed to save credentials');
      }

      setupGis(enteredId);
      el.setupModal.classList.remove('active');
      showToast('Google OAuth Client ID initialized! You can now sign in.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      el.setupSaveBtn.disabled = false;
      el.setupSaveBtn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Save & Initialize';
    }
  });

  // Re-consent Button
  el.reconsentBtn.addEventListener('click', () => {
    el.reconsentModal.classList.remove('active');
    try {
      reconnectDrive();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Logout Button
  el.logoutBtn.addEventListener('click', async () => {
    await logout();
    state.user = null;
    state.folderId = null;
    state.accessToken = null;
    updateUIAfterLogout();
    showToast('Signed out successfully.', 'info');
  });

  // Delete Account Button (GDPR & Revocation)
  el.deleteAccountBtn.addEventListener('click', async () => {
    const confirmed = confirm(
      'Are you sure you want to disconnect Google Drive?\n\nThis will revoke Google OAuth refresh tokens and scrub your profile from our database. Your files in Google Drive will remain safe.'
    );
    if (!confirmed) return;

    try {
      await deleteAccount();
      state.user = null;
      state.folderId = null;
      state.accessToken = null;
      updateUIAfterLogout();
      showToast('Account disconnected and Google tokens revoked.', 'success');
    } catch (err) {
      showToast(`Account deletion failed: ${err.message}`, 'error');
    }
  });

  // Refresh Files Button
  el.refreshFilesBtn.addEventListener('click', async () => {
    await loadWorkspaceFiles();
    await updateStorageQuotaDisplay();
    showToast('File list updated from Google Drive.', 'info');
  });

  // Drag and Drop Zone
  el.dropZone.addEventListener('click', () => el.fileInput.click());
  el.browseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    el.fileInput.click();
  });

  el.fileInput.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    handleFilesSelected(files);
    el.fileInput.value = ''; // Reset input
  });

  el.dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.dropZone.classList.add('dragover');
  });

  el.dropZone.addEventListener('dragleave', () => {
    el.dropZone.classList.remove('dragover');
  });

  el.dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    el.dropZone.classList.remove('dragover');
    const files = Array.from(e.dataTransfer.files || []);
    handleFilesSelected(files);
  });
}

/**
 * Handles transition to authenticated Dashboard
 */
async function handleAuthSuccess(userProfile) {
  state.user = userProfile;
  el.reconsentModal.classList.remove('active');

  // Update Navigation
  el.userBadge.style.display = 'flex';
  el.logoutBtn.style.display = 'inline-flex';
  el.deleteAccountBtn.style.display = 'inline-flex';

  el.navUsername.textContent = userProfile.displayName || userProfile.email || 'Google User';
  if (userProfile.avatarUrl) {
    el.navAvatar.src = userProfile.avatarUrl;
    el.navAvatar.style.display = 'block';
  } else {
    el.navAvatar.style.display = 'none';
  }

  el.welcomeMessage.textContent = `Welcome back, ${userProfile.displayName || userProfile.email}!`;

  // Transition View
  el.heroView.style.display = 'none';
  el.dashboardView.style.display = 'flex';

  showToast(`Signed in as ${userProfile.email}`, 'success');

  // Mint / Fetch fresh Google access token
  try {
    state.accessToken = await getAccessToken();

    // Step 2 & 3: Ensure race-proof folder handshake
    el.folderIdDisplay.textContent = 'Provisioning folder...';
    state.folderId = await ensureWorkspaceFolder(state.accessToken);
    el.folderIdDisplay.textContent = `"${WORKSPACE_FOLDER_NAME}"`;

    // Step 4: Load storage quota & files
    await updateStorageQuotaDisplay();
    await loadWorkspaceFiles();
  } catch (err) {
    if (err.message === 'RECONSENT_REQUIRED') {
      el.reconsentModal.classList.add('active');
    } else {
      showToast(`Handshake failed: ${err.message}`, 'error');
    }
  }
}

/**
 * Updates UI back to unauthenticated Hero view
 */
function updateUIAfterLogout() {
  el.heroView.style.display = 'flex';
  el.dashboardView.style.display = 'none';
  el.userBadge.style.display = 'none';
  el.logoutBtn.style.display = 'none';
  el.deleteAccountBtn.style.display = 'none';
  el.uploadQueueSection.style.display = 'none';
  el.uploadQueueList.innerHTML = '';
}

/**
 * Updates Live Google Drive Storage Quota Display
 */
async function updateStorageQuotaDisplay() {
  try {
    const quota = await fetchStorageQuota(state.accessToken);

    if (quota.limit && quota.usage) {
      const limit = parseInt(quota.limit, 10);
      const usage = parseInt(quota.usage, 10);
      const percent = Math.min(Math.round((usage / limit) * 100), 100);

      const usedMB = (usage / (1024 * 1024 * 1024)).toFixed(2);
      const totalMB = (limit / (1024 * 1024 * 1024)).toFixed(2);

      el.quotaStatsText.textContent = `${usedMB} GB of ${totalMB} GB used (${percent}%)`;
      el.quotaBarFill.style.width = `${percent}%`;

      if (percent >= 90) {
        el.quotaBarFill.classList.add('warning');
      } else {
        el.quotaBarFill.classList.remove('warning');
      }
    } else {
      el.quotaStatsText.textContent = 'Personal Google Drive storage active (unmetered quota)';
      el.quotaBarFill.style.width = '10%';
    }
  } catch (err) {
    el.quotaStatsText.textContent = 'Storage quota unavailable';
  }
}

/**
 * Loads and renders live files inside workspace folder directly from Google Drive
 */
async function loadWorkspaceFiles() {
  if (!state.accessToken || !state.folderId) return;

  try {
    const files = await fetchWorkspaceFiles(state.accessToken, state.folderId);

    if (files.length === 0) {
      el.filesTableBody.innerHTML = `
        <tr>
          <td colspan="4">
            <div class="empty-state">
              <i class="fa-regular fa-folder-open empty-state-icon"></i>
              <p>No files uploaded yet in "Smart File Portal".</p>
              <p style="font-size: 0.8rem; margin-top: 0.25rem;">Drop files above to stream directly to Google Drive.</p>
            </div>
          </td>
        </tr>
      `;
      return;
    }

    el.filesTableBody.innerHTML = files.map((file) => {
      const sizeStr = file.size ? formatBytes(parseInt(file.size, 10)) : '0 Bytes';
      const dateStr = file.modifiedTime ? new Date(file.modifiedTime).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      }) : '—';

      return `
        <tr>
          <td>
            <a href="${file.webViewLink}" target="_blank" rel="noopener noreferrer" class="drive-file-link">
              <i class="fa-solid fa-file" style="color: var(--accent-cyan);"></i>
              <span>${escapeHtml(file.name)}</span>
            </a>
          </td>
          <td style="font-family: var(--font-mono); color: var(--text-muted);">${sizeStr}</td>
          <td style="color: var(--text-muted); font-size: 0.825rem;">${dateStr}</td>
          <td>
            <a href="${file.webViewLink}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary" style="padding: 0.35rem 0.75rem; font-size: 0.775rem;">
              <i class="fa-solid fa-arrow-up-right-from-square"></i> Open in Drive
            </a>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    el.filesTableBody.innerHTML = `
      <tr>
        <td colspan="4">
          <div class="empty-state" style="color: var(--color-danger);">
            <i class="fa-solid fa-circle-exclamation empty-state-icon"></i>
            <p>Failed to load files: ${err.message}</p>
          </div>
        </td>
      </tr>
    `;
  }
}

/**
 * Handles newly selected or dropped files
 */
async function handleFilesSelected(files) {
  if (!files || files.length === 0) return;

  if (!state.accessToken || !state.folderId) {
    showToast('Please wait for folder provisioning to finish.', 'warning');
    return;
  }

  el.uploadQueueSection.style.display = 'flex';

  for (const file of files) {
    await processFileUpload(file);
  }
}

/**
 * Handles individual file upload workflow
 */
async function processFileUpload(file) {
  const fileId = `file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const abortController = new AbortController();
  state.uploadControllers.set(fileId, abortController);

  // 1. Render optimistic upload card
  const card = createUploadCard(fileId, file.name, file.size);
  el.uploadQueueList.prepend(card);
  updateQueueCountBadge();

  // 2. Pre-flight storage quota check
  try {
    await validateStorageQuota(state.accessToken, file.size);
  } catch (quotaErr) {
    updateCardFailed(fileId, quotaErr.message);
    showToast(quotaErr.message, 'error');
    return;
  }

  // 3. Initiate chunked resumable upload
  try {
    const uploadedFile = await uploadFileResumable({
      file,
      folderId: state.folderId,
      accessToken: state.accessToken,
      signal: abortController.signal,
      onProgress: (ratio, loaded, total) => {
        updateCardProgress(fileId, ratio, loaded, total);
      },
    });

    updateCardCompleted(fileId, uploadedFile);
    showToast(`Uploaded "${file.name}" successfully!`, 'success');

    // Refresh Drive explorer & quota
    await loadWorkspaceFiles();
    await updateStorageQuotaDisplay();
  } catch (err) {
    if (abortController.signal.aborted) {
      updateCardCancelled(fileId);
    } else {
      updateCardFailed(fileId, err.message);
      showToast(`Upload failed for "${file.name}": ${err.message}`, 'error');
    }
  } finally {
    state.uploadControllers.delete(fileId);
    updateQueueCountBadge();
  }
}

/**
 * Creates DOM card for active upload
 */
function createUploadCard(fileId, name, size) {
  const card = document.createElement('div');
  card.className = 'upload-card';
  card.id = fileId;

  card.innerHTML = `
    <div class="upload-card-header">
      <div class="file-info-group">
        <div class="file-icon-box">
          <i class="fa-solid fa-cloud-arrow-up"></i>
        </div>
        <div class="file-details">
          <div class="file-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
          <div class="file-size-meta">${formatBytes(size)}</div>
        </div>
      </div>
      <div>
        <span class="upload-status-badge status-uploading" id="${fileId}-status">Uploading</span>
        <button class="btn btn-secondary" id="${fileId}-cancel-btn" style="padding: 0.25rem 0.5rem; margin-left: 0.5rem; font-size: 0.75rem;">
          <i class="fa-solid fa-xmark"></i>
        </button>
      </div>
    </div>
    <div class="progress-track">
      <div class="progress-fill" id="${fileId}-fill"></div>
    </div>
    <div class="upload-footer">
      <span id="${fileId}-stats">0% (0 / ${formatBytes(size)})</span>
      <span id="${fileId}-speed">Streaming 5 MB chunks...</span>
    </div>
  `;

  // Attach cancel handler
  const cancelBtn = card.querySelector(`#${fileId}-cancel-btn`);
  cancelBtn.addEventListener('click', () => {
    const controller = state.uploadControllers.get(fileId);
    if (controller) {
      controller.abort();
    }
  });

  return card;
}

function updateCardProgress(fileId, ratio, loaded, total) {
  const fill = document.getElementById(`${fileId}-fill`);
  const stats = document.getElementById(`${fileId}-stats`);
  if (!fill || !stats) return;

  const pct = Math.round(ratio * 100);
  fill.style.width = `${pct}%`;
  stats.textContent = `${pct}% (${formatBytes(loaded)} / ${formatBytes(total)})`;
}

function updateCardCompleted(fileId, driveFile) {
  const status = document.getElementById(`${fileId}-status`);
  const fill = document.getElementById(`${fileId}-fill`);
  const stats = document.getElementById(`${fileId}-stats`);
  const cancelBtn = document.getElementById(`${fileId}-cancel-btn`);

  if (status) {
    status.className = 'upload-status-badge status-completed';
    status.textContent = 'Completed';
  }
  if (fill) fill.style.width = '100%';
  if (stats) stats.textContent = 'Uploaded to Google Drive';
  if (cancelBtn) cancelBtn.remove();
}

function updateCardFailed(fileId, errorMessage) {
  const status = document.getElementById(`${fileId}-status`);
  const stats = document.getElementById(`${fileId}-stats`);
  const speed = document.getElementById(`${fileId}-speed`);
  const cancelBtn = document.getElementById(`${fileId}-cancel-btn`);

  if (status) {
    status.className = 'upload-status-badge status-failed';
    status.textContent = 'Failed';
  }
  if (stats) stats.textContent = 'Upload failed';
  if (speed) speed.textContent = errorMessage;
  if (cancelBtn) cancelBtn.remove();
}

function updateCardCancelled(fileId) {
  const status = document.getElementById(`${fileId}-status`);
  const stats = document.getElementById(`${fileId}-stats`);
  const cancelBtn = document.getElementById(`${fileId}-cancel-btn`);

  if (status) {
    status.className = 'upload-status-badge status-failed';
    status.textContent = 'Cancelled';
  }
  if (stats) stats.textContent = 'Upload cancelled by user';
  if (cancelBtn) cancelBtn.remove();
}

function updateQueueCountBadge() {
  const activeCount = state.uploadControllers.size;
  el.queueCountBadge.textContent = `${activeCount} Active`;
}

function escapeHtml(str) {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// Start application when DOM is ready
window.addEventListener('DOMContentLoaded', initApp);
