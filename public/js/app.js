/**
 * Smart Drive File Manager - Frontend Application Coordinator (v3 Architecture)
 */

import { initAuth, login, reconnectDrive, getAccessToken, getProfile, logout, deleteAccount, updateUserRole } from './auth.js';
import {
  validateStorageQuota,
  ensureWorkspaceFolder,
  fetchStorageQuota,
  fetchWorkspaceFiles,
  WORKSPACE_FOLDER_NAME,
  createDriveSubfolder,
  fetchDriveSubfolders,
  fetchSubfolderFiles,
  fetchFolderFilesCount,
  trashDriveItem,
  batchTrashDriveItems,
} from './driveManager.js';
import { uploadFileResumable, FatalUploadError } from './uploadEngine.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(val) {
  return typeof val === 'string' && UUID_RE.test(val);
}
function isDriveFolderId(val) {
  return (
    typeof val === 'string' &&
    val.length > 0 &&
    val !== 'client' &&
    !isUuid(val) &&
    !val.startsWith('mock-') &&
    !val.startsWith('client-') &&
    !val.startsWith('proj-') &&
    !val.startsWith('local-') &&
    !val.startsWith('asset-')
  );
}
function getProjectDbId(proj) {
  if (!proj) return null;
  if (isUuid(proj.dbId)) return proj.dbId;
  if (isUuid(proj.id)) return proj.id;
  return null;
}

async function ensureActiveProjectDbId() {
  const proj = state.activeSubfolder;
  if (!proj) return null;
  const existingDbId = getProjectDbId(proj);
  if (existingDbId) return existingDbId;

  const clientFolder = state.activeClientFolder;
  const clientId = isUuid(clientFolder?.dbId)
    ? clientFolder.dbId
    : (isUuid(clientFolder?.id) ? clientFolder.id : (isUuid(proj.clientId) ? proj.clientId : undefined));
  const clientName = clientFolder?.name || proj.clientName || undefined;
  const parentFolderId = isDriveFolderId(clientFolder?.id) ? clientFolder.id : undefined;

  const createRes = await fetch('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      title: proj.title || proj.name || 'Untitled Project',
      clientId,
      clientName,
      description: proj.description || '',
      parentFolderId,
    }),
  });

  if (!createRes.ok) {
    const errData = await createRes.json().catch(() => ({}));
    throw new Error(errData.message || `HTTP ${createRes.status}`);
  }

  const createData = await createRes.json();
  const created = createData.project;
  if (!created || !isUuid(created.id)) {
    throw new Error('Backend did not return a valid project UUID.');
  }

  proj.dbId = created.id;
  if (clientFolder && created.client_id && !isUuid(clientFolder.dbId)) {
    clientFolder.dbId = created.client_id;
  }
  if (!state.activeProjectData || !isUuid(state.activeProjectData.id)) {
    state.activeProjectData = created;
  }
  return created.id;
}

// Application State
const state = {
  user: null,
  folderId: null,
  accessToken: null,
  citConsumedBytes: 0,
  currentView: 'dashboard', // 'dashboard' | 'projects'
  projectSectionMode: 'client', // 'client' | 'project'
  subfolders: [], // client folders (root level in client mode)
  activeSubfolder: null, // folder currently inspected in view
  activeClientFolder: null, // client folder context when viewing client or project inside client
  clientProjectsMap: new Map(), // clientId -> Array of project folder objects
  projectAssetsMap: new Map(), // projectId -> Array of deliverable assets
  selectedItems: new Map(), // itemKey -> { id, name, type: 'client'|'project'|'asset', clientId, webViewLink }
  pendingDelete: [], // items queued for deletion on confirmation
  rootFiles: [], // files inside Smart File Portal root
  uploadControllers: new Map(), // fileId -> AbortController
  quotaBreakdown: {
    cit: {
      bytes: 3.75 * 1024 * 1024 * 1024,
      formatted: '3.75 GB',
      percent: 25,
      label: 'CIT Workspace',
      color: '#ffffff',
    },
    other: {
      bytes: 7.25 * 1024 * 1024 * 1024,
      formatted: '7.25 GB',
      percent: 48,
      label: 'Other Google Drive',
      color: '#71717a',
    },
    free: {
      bytes: 4.0 * 1024 * 1024 * 1024,
      formatted: '4.00 GB',
      percent: 27,
      label: 'Free Available',
      color: '#27272a',
    },
    defaultSummary: '11GB of 15GB used',
  },
  projectSearchQuery: '',
  initSubfolders: [],
  initResources: [],
  currentProjectTab: 'workspace',
  activeParentProject: null,
  activeProjectData: null,
  selectedAspectRatio: '16:9',
  rawContentMode: 'external',
  clientRequirements: [],
  referenceLinks: [],
};

// UI Elements
const el = {
  heroView: document.getElementById('hero-view'),
  onboardingView: document.getElementById('onboarding-view'),
  dashboardView: document.getElementById('dashboard-view') || document.getElementById('creative-dashboard-view'),
  clientDashboardView: document.getElementById('dashboard-view') || document.getElementById('client-dashboard-view'),
  creativeDashboardView: document.getElementById('dashboard-view') || document.getElementById('creative-dashboard-view'),
  dashboardMainView: document.getElementById('dashboard-main-view'),
  projectsMainView: document.getElementById('projects-main-view'),
  projectsRootView: document.getElementById('projects-root-view'),
  projectsFolderView: document.getElementById('projects-folder-view'),
  toggleViewClient: document.getElementById('toggle-view-client'),
  toggleViewProject: document.getElementById('toggle-view-project'),
  btnRootNewProject: document.getElementById('btn-root-new-project'),
  btnFooterNewProject: document.getElementById('btn-footer-new-project'),
  projectsStatsSummary: document.getElementById('projects-stats-summary'),
  projectsStatsText: document.getElementById('projects-stats-text'),
  btnExplorerBack: document.getElementById('btn-explorer-back'),
  breadcrumbRootBtn: document.getElementById('breadcrumb-root-btn'),
  breadcrumbSep1: document.getElementById('breadcrumb-sep-1'),
  breadcrumbClientBtn: document.getElementById('breadcrumb-client-btn'),
  breadcrumbClientName: document.getElementById('breadcrumb-client-name'),
  breadcrumbSep2: document.getElementById('breadcrumb-sep-2'),
  breadcrumbParentBtn: document.getElementById('breadcrumb-parent-btn'),
  breadcrumbParentName: document.getElementById('breadcrumb-parent-name'),
  breadcrumbSep3: document.getElementById('breadcrumb-sep-3'),
  breadcrumbCurrentFolder: document.getElementById('breadcrumb-current-folder'),
  breadcrumbFolderName: document.getElementById('breadcrumb-folder-name'),
  breadcrumbRoleDot: document.getElementById('breadcrumb-role-dot'),
  projectPrimaryActionBar: document.getElementById('project-primary-action-bar'),
  btnActionSubproject: document.getElementById('btn-action-subproject'),
  btnActionBrief: document.getElementById('btn-action-brief'),
  btnActionResources: document.getElementById('btn-action-resources'),
  badgeBriefStatus: document.getElementById('badge-brief-status'),
  badgeResourcesStatus: document.getElementById('badge-resources-status'),
  tabProjectWorkspace: document.getElementById('tab-project-workspace'),
  projectWorkspaceSection: document.getElementById('project-workspace-section'),
  subprojectsHierarchyContainer: document.getElementById('subprojects-hierarchy-container'),
  btnCenterAddSubproject: document.getElementById('btn-center-add-subproject'),
  drawerSubprojectOverlay: document.getElementById('drawer-subproject-overlay'),
  drawerSubproject: document.getElementById('drawer-subproject'),
  btnCloseSubprojectDrawer: document.getElementById('btn-close-subproject-drawer'),
  btnCancelSubprojectDrawer: document.getElementById('btn-cancel-subproject-drawer'),
  btnSubmitSubproject: document.getElementById('btn-submit-subproject'),
  inputSubprojectTitle: document.getElementById('input-subproject-title'),
  inputSubprojectDesc: document.getElementById('input-subproject-desc'),
  subprojectParentDisplayName: document.getElementById('subproject-parent-display-name'),
  drawerBriefOverlay: document.getElementById('drawer-brief-overlay'),
  drawerBrief: document.getElementById('drawer-brief'),
  btnCloseBriefDrawer: document.getElementById('btn-close-brief-drawer'),
  btnSaveBrief: document.getElementById('btn-save-brief'),
  btnPreviewAndPrintContract: document.getElementById('btn-preview-and-print-contract'),
  briefFooterActiveCount: document.getElementById('brief-footer-active-count'),
  briefClausesChips: document.getElementById('brief-clauses-chips'),
  drawerResourcesOverlay: document.getElementById('drawer-resources-overlay'),
  drawerResources: document.getElementById('drawer-resources'),
  btnCloseResourcesDrawer: document.getElementById('btn-close-resources-drawer'),
  btnCancelResourcesDrawer: document.getElementById('btn-cancel-resources-drawer'),
  btnSaveResources: document.getElementById('btn-save-resources'),
  btnJumpToBrief: document.getElementById('btn-jump-to-brief'),
  contractPrintModal: document.getElementById('contract-print-modal'),
  btnCloseContractModal: document.getElementById('btn-close-contract-modal'),
  btnExecutePrint: document.getElementById('btn-execute-print'),
  contractPaper: document.getElementById('contract-paper'),
  btnFolderNewProject: document.getElementById('btn-folder-new-project'),
  btnClientInlineNewProject: document.getElementById('btn-client-inline-new-project'),
  clientProjectsSection: document.getElementById('client-projects-section'),
  clientProjectsGrid: document.getElementById('client-projects-grid'),
  projectDeliverablesSection: document.getElementById('project-deliverables-section'),
  projectParentClientName: document.getElementById('project-parent-client-name'),
  projectClientSelectGroup: document.getElementById('project-client-select-group'),
  projectClientSelect: document.getElementById('project-client-select'),
  projectClientContextHint: document.getElementById('project-client-context-hint'),
  projectNewClientInputGroup: document.getElementById('project-new-client-input-group'),
  projectNewClientNameInput: document.getElementById('project-new-client-name-input'),
  deleteConfirmModal: document.getElementById('delete-confirm-modal'),
  deleteModalTitle: document.getElementById('delete-modal-title'),
  deleteModalSubtitle: document.getElementById('delete-modal-subtitle'),
  deleteModalMessage: document.getElementById('delete-modal-message'),
  cancelDeleteBtn: document.getElementById('cancel-delete-btn'),
  confirmDeleteBtn: document.getElementById('confirm-delete-btn'),
  multiselectBar: document.getElementById('multiselect-bar'),
  multiselectCount: document.getElementById('multiselect-count'),
  btnMultiselectAll: document.getElementById('btn-multiselect-all'),
  btnMultiselectClear: document.getElementById('btn-multiselect-clear'),
  btnMultiselectDelete: document.getElementById('btn-multiselect-delete'),
  subfolderDesc: document.getElementById('subfolder-desc'),
  sidebarNavDashboard: document.getElementById('sidebar-nav-dashboard'),
  sidebarNavProjects: document.getElementById('sidebar-nav-projects'),
  projectsFolderGrid: document.getElementById('projects-folder-grid'),
  btnNewClient: document.getElementById('btn-new-client'),
  btnNewProject: document.getElementById('btn-new-project'),
  newClientModal: document.getElementById('new-client-modal'),
  newProjectModal: document.getElementById('new-project-modal'),
  newClientForm: document.getElementById('new-client-form'),
  newProjectForm: document.getElementById('new-project-form'),
  clientNameInput: document.getElementById('client-name-input'),
  projectNameInput: document.getElementById('project-name-input'),
  clientDescInput: document.getElementById('client-desc-input'),
  projectDescInput: document.getElementById('project-desc-input'),
  cancelClientBtn: document.getElementById('cancel-client-btn'),
  cancelProjectBtn: document.getElementById('cancel-project-btn'),
  projectSubfolderDrawer: document.getElementById('projects-folder-view'),
  projectsFolderView: document.getElementById('projects-folder-view'),
  projectDeliverablesSection: document.getElementById('project-deliverables-section'),
  projectInitializationSection: document.getElementById('project-initialization-section'),
  projectViewModeTabs: document.getElementById('project-view-mode-tabs'),
  tabProjectInit: document.getElementById('tab-project-init'),
  tabProjectDeliverables: document.getElementById('tab-project-deliverables'),
  initSubfolderInput: document.getElementById('init-subfolder-input'),
  btnAddSubfolder: document.getElementById('btn-add-subfolder'),
  initSubfoldersList: document.getElementById('init-subfolders-list'),
  initSubfoldersEmptyHint: document.getElementById('init-subfolders-empty-hint'),
  initSubfoldersBadge: document.getElementById('init-subfolders-badge'),
  initStatSubfoldersCount: document.getElementById('init-stat-subfolders-count'),
  initStatResourcesCount: document.getElementById('init-stat-resources-count'),
  initStatStatusBadge: document.getElementById('init-stat-status-badge'),
  initRequirementScope: document.getElementById('init-requirement-scope'),
  initBriefText: document.getElementById('init-brief-text'),
  initContractTerms: document.getElementById('init-contract-terms'),
  btnAddResourceRow: document.getElementById('btn-add-resource-row'),
  initResourcesList: document.getElementById('init-resources-list'),
  initFooterSubfoldersSummary: document.getElementById('init-footer-subfolders-summary'),
  initFooterResourcesSummary: document.getElementById('init-footer-resources-summary'),
  initFooterBriefSummary: document.getElementById('init-footer-brief-summary'),
  btnSubmitSetup: document.getElementById('btn-submit-setup'),
  btnInitCancel: document.getElementById('btn-init-cancel'),
  btnPreset12Reels: document.getElementById('btn-preset-12-reels'),
  btnPreset5Clips: document.getElementById('btn-preset-5-clips'),
  btnPreset3Cuts: document.getElementById('btn-preset-3-cuts'),
  btnQuickLogo: document.getElementById('btn-quick-logo'),
  btnQuickFootage: document.getElementById('btn-quick-footage'),
  btnQuickAudio: document.getElementById('btn-quick-audio'),
  btnQuickLink: document.getElementById('btn-quick-link'),
  subfolderRoleTag: document.getElementById('subfolder-role-tag'),
  subfolderTitle: document.getElementById('subfolder-title'),
  subfolderPath: document.getElementById('subfolder-path'),
  subfolderDriveLink: document.getElementById('subfolder-drive-link'),
  subfolderDropZone: document.getElementById('project-deliverables-section'),
  subfolderFileInput: document.getElementById('subfolder-file-input'),
  subfolderVideoInput: document.getElementById('subfolder-video-input'),
  subfolderFolderInput: document.getElementById('subfolder-folder-input'),
  workspaceDragOverlay: document.getElementById('workspace-drag-overlay'),
  assetsCardsGrid: document.getElementById('assets-cards-grid'),
  assetsEmptyState: document.getElementById('assets-empty-state'),
  folderContextMenu: document.getElementById('folder-context-menu'),
  ctxBtnUploadAsset: document.getElementById('ctx-btn-upload-asset'),
  ctxBtnUploadFolder: document.getElementById('ctx-btn-upload-folder'),
  ctxBtnNewFolder: document.getElementById('ctx-btn-new-folder'),
  subfolderFilesTableBody: document.getElementById('subfolder-files-table-body'),
  subfolderRefreshBtn: document.getElementById('subfolder-refresh-btn'),
  subfolderUploadTargetName: document.getElementById('subfolder-upload-target-name'),
  roleCardClient: document.getElementById('role-card-client'),
  roleCardCreative: document.getElementById('role-card-creative'),
  btnSelectClient: document.getElementById('btn-select-client'),
  btnSelectCreative: document.getElementById('btn-select-creative'),
  onboardingCompanyInput: document.getElementById('onboarding-company-input'),
  navRoleBadge: document.getElementById('nav-role-badge'),
  clientWelcomeMessage: document.getElementById('client-welcome-message'),
  creativeWelcomeMessage: document.getElementById('creative-welcome-message'),
  clientCompanyBadge: document.getElementById('client-company-badge'),
  creativeCompanyBadge: document.getElementById('creative-company-badge'),
  clientRefreshBtn: document.getElementById('client-refresh-btn'),
  loginBtn: document.getElementById('login-btn'),
  reconsentModal: document.getElementById('reconsent-modal'),
  reconsentBtn: document.getElementById('reconsent-btn'),
  logoutBtn: document.getElementById('logout-btn'),
  deleteAccountBtn: document.getElementById('delete-account-btn'),
  userBadge: document.getElementById('user-badge'),
  navAvatar: document.getElementById('nav-avatar'),
  navUsername: document.getElementById('nav-username'),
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
  topbarNavDashboard: document.getElementById('topbar-nav-dashboard'),
  topbarNavProjects: document.getElementById('topbar-nav-projects'),
  topbarToggleUpload: document.getElementById('topbar-toggle-upload'),
  topbarOpenDriveBtn: document.getElementById('topbar-open-drive-btn'),
  topbarSettingsBtn: document.getElementById('topbar-settings-btn'),
  topbarDisconnectBtn: document.getElementById('topbar-disconnect-btn'),
  topbarLogoutBtn: document.getElementById('topbar-logout-btn'),
  btnOpenUploadDrawer: document.getElementById('btn-open-upload-drawer'),
  btnDashboardNewProject: document.getElementById('btn-dashboard-new-project'),
  btnCloseDrawer: document.getElementById('btn-close-drawer'),
  projectWorkspaceDrawer: document.getElementById('project-workspace-drawer'),
  btnViewAllProjects: document.getElementById('btn-view-all-projects'),
  projectsSearchInput: document.getElementById('projects-search-input'),
  recentsEmptyNote: document.getElementById('recents-empty-note'),
  activeProjectsTableWrap: document.getElementById('active-projects-table-wrap'),
  activeProjectsTbody: document.getElementById('active-projects-tbody'),
  activeProjectsEmpty: document.getElementById('active-projects-empty'),
  metricClientsCount: document.getElementById('metric-clients-count'),
  metricProjectsCount: document.getElementById('metric-projects-count'),
  metricFilesCount: document.getElementById('metric-files-count'),
  metricDriveUsed: document.getElementById('metric-drive-used'),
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
let configuredClientId = '';

/**
 * Robustly waits for the Google Identity Services SDK (gsi/client) to load
 */
function waitForGis(timeoutMs = 6000) {
  return new Promise((resolve) => {
    if (window.google?.accounts?.oauth2) {
      return resolve(true);
    }
    const startTime = Date.now();
    const interval = setInterval(() => {
      if (window.google?.accounts?.oauth2) {
        clearInterval(interval);
        resolve(true);
      } else if (Date.now() - startTime > timeoutMs) {
        clearInterval(interval);
        resolve(false);
      }
    }, 50);
  });
}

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
  try {
    const configRes = await fetch('/api/config');
    if (configRes.ok) {
      const data = await configRes.json();
      configuredClientId = data.clientId || '';
      isConfigured = Boolean(data.isConfigured);
    }
  } catch (err) {
    console.warn('Could not fetch client config:', err);
  }

  // 2. Pre-fill modal input if client ID is already known from backend
  if (configuredClientId && el.setupClientId) {
    el.setupClientId.value = configuredClientId;
  }

  // 3. Setup Google Identity Services Client (wait for Google SDK to load)
  if (configuredClientId && isConfigured) {
    const gisReady = await waitForGis(5000);
    if (gisReady) {
      setupGis(configuredClientId);
    } else {
      console.warn('Google Identity Services SDK took too long to load.');
    }
  }

  // 4. Check for existing active session cookie
  try {
    const existingProfile = await getProfile();
    if (existingProfile && existingProfile.uid) {
      await handleAuthSuccess(existingProfile);
    }
  } catch {
    // Unauthenticated, stay on hero view
  }

  // 5. Attach Event Listeners & Browser History Navigation
  attachEventListeners();
  setupPopStateHandler();
}

/**
 * Attaches UI Event Listeners
 */
function attachEventListeners() {
  // Login Button
  el.loginBtn.addEventListener('click', async () => {
    // If not yet initialized but credentials exist in config, wait and initialize
    if (!isConfigured || !window.google?.accounts?.oauth2) {
      if (configuredClientId) {
        const gisReady = await waitForGis(4000);
        if (gisReady) {
          setupGis(configuredClientId);
        }
      }
    }

    if (!isConfigured) {
      if (configuredClientId && el.setupClientId) {
        el.setupClientId.value = configuredClientId;
      }
      el.setupModal.classList.add('active');
      return;
    }

    try {
      login();
    } catch (err) {
      if (err.message?.includes('not initialized')) {
        // Attempt recovery initialization before opening setup modal
        if (configuredClientId && (await waitForGis(2000)) && setupGis(configuredClientId)) {
          try {
            login();
            return;
          } catch {}
        }
        if (configuredClientId && el.setupClientId) {
          el.setupClientId.value = configuredClientId;
        }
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

      configuredClientId = enteredId;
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

  // Role Selection Button & Card Handlers (Condition A)
  el.btnSelectClient?.addEventListener('click', (e) => {
    e.stopPropagation();
    handleRoleSelect('client');
  });

  el.btnSelectCreative?.addEventListener('click', (e) => {
    e.stopPropagation();
    handleRoleSelect('creative');
  });

  el.roleCardClient?.addEventListener('click', () => {
    handleRoleSelect('client');
  });

  el.roleCardCreative?.addEventListener('click', () => {
    handleRoleSelect('creative');
  });

  el.clientRefreshBtn?.addEventListener('click', async () => {
    showToast('Refreshing client project workspace...', 'info');
    try {
      const profile = await getProfile();
      if (profile) await routeUser(profile);
      showToast('Client project workspace up to date.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Homepage Navigation: Dashboard vs Projects View Switching
  const addProjectBtn = document.getElementById('btn-add-project');
  const clientAddProjectBtn = document.getElementById('client-add-project-btn');
  const navProjectsBtn = el.sidebarNavProjects;
  const navDashboardBtn = el.sidebarNavDashboard;
  const navNotificationsBtn = document.getElementById('sidebar-nav-notifications');

  navProjectsBtn?.addEventListener('click', () => {
    switchToProjectsView();
  });

  navDashboardBtn?.addEventListener('click', () => {
    switchToDashboardView();
  });

  addProjectBtn?.addEventListener('click', () => {
    switchToProjectsView();
    const targetBtn = el.btnNewProject || el.btnRootNewProject;
    targetBtn?.click();
  });

  el.btnDashboardNewProject?.addEventListener('click', () => {
    switchToProjectsView();
    const targetBtn = el.btnNewProject || el.btnRootNewProject;
    targetBtn?.click();
  });

  el.btnViewAllProjects?.addEventListener('click', () => {
    switchToProjectsView();
  });

  const toggleUploadDrawer = (forceOpen) => {
    switchToDashboardView();
    if (!el.projectWorkspaceDrawer) return;
    const isHidden = el.projectWorkspaceDrawer.style.display === 'none' || !el.projectWorkspaceDrawer.style.display;
    const shouldShow = typeof forceOpen === 'boolean' ? forceOpen : isHidden;
    el.projectWorkspaceDrawer.style.display = shouldShow ? 'flex' : 'none';
  };

  el.btnOpenUploadDrawer?.addEventListener('click', () => toggleUploadDrawer());
  el.topbarToggleUpload?.addEventListener('click', () => toggleUploadDrawer());
  el.btnCloseDrawer?.addEventListener('click', () => {
    if (el.projectWorkspaceDrawer) el.projectWorkspaceDrawer.style.display = 'none';
  });

  el.topbarNavDashboard?.addEventListener('click', () => switchToDashboardView());
  el.topbarNavProjects?.addEventListener('click', () => switchToProjectsView());
  el.topbarOpenDriveBtn?.addEventListener('click', () => {
    const targetUrl = state.folderId
      ? `https://drive.google.com/drive/folders/${state.folderId}`
      : 'https://drive.google.com';
    window.open(targetUrl, '_blank');
  });
  el.topbarSettingsBtn?.addEventListener('click', () => el.setupModal?.classList.add('active'));
  el.topbarDisconnectBtn?.addEventListener('click', () => el.deleteAccountBtn?.click());
  el.topbarLogoutBtn?.addEventListener('click', () => el.logoutBtn?.click());

  el.projectsSearchInput?.addEventListener('input', (e) => {
    state.projectSearchQuery = (e.target.value || '').trim().toLowerCase();
    if (state.projectSectionMode === 'project') {
      switchToProjectMode();
    } else {
      renderFolderCards(state.subfolders);
    }
  });

  clientAddProjectBtn?.addEventListener('click', () => {
    switchToProjectsView();
    if (el.btnNewClient) el.btnNewClient.click();
  });

  navNotificationsBtn?.addEventListener('click', () => {
    showToast('No new notifications at this time.', 'info');
  });

  // Attach Projects View specific event listeners
  attachProjectsEventListeners();

  // Homepage Dashboard: Logout & Settings Actions
  document.querySelectorAll('#sidebar-logout-btn, .client-logout-action').forEach((btn) => {
    btn.addEventListener('click', () => el.logoutBtn.click());
  });

  document.querySelectorAll('#sidebar-settings-btn, .client-settings-action').forEach((btn) => {
    btn.addEventListener('click', () => {
      el.setupModal.classList.add('active');
    });
  });

  // Homepage Dashboard: Open Drive Links
  document.querySelectorAll('.drive-open-link, #drive-open-link').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const targetUrl = state.folderId
        ? `https://drive.google.com/drive/folders/${state.folderId}`
        : 'https://drive.google.com';
      window.open(targetUrl, '_blank');
    });
  });

  // Homepage Dashboard: Interactive Hover Breakdown on Progress Bar Colors
  setupDriveHoverInteractions();
}

/**
 * Sets up mouse hover interactions for the Google Drive Stats multi-colored progress bar
 */
function setupDriveHoverInteractions() {
  document.querySelectorAll('.sidebar-drive-card').forEach((card) => {
    const usageTextEl = card.querySelector('.drive-usage-text');
    const tooltipEl = card.querySelector('.drive-bar-tooltip');
    const citBar = card.querySelector('.drive-progress-cit');
    const otherBar = card.querySelector('.drive-progress-other');
    const freeBar = card.querySelector('.drive-progress-free');

    function showSegmentHover(segmentKey) {
      const breakdown = state.quotaBreakdown;
      if (!breakdown || !breakdown[segmentKey]) return;
      const seg = breakdown[segmentKey];

      // 1. Update text summary above bar
      if (usageTextEl) {
        usageTextEl.innerHTML = `
          <strong style="color: ${seg.color};">${seg.formatted}</strong>
          <span> (${seg.percent}% &bull; ${seg.label})</span>
        `;
      }

      // 2. Position and display floating tooltip
      if (tooltipEl) {
        let leftPct = 50;
        if (segmentKey === 'cit') {
          leftPct = Math.max(16, Math.min(84, seg.percent / 2));
        } else if (segmentKey === 'other') {
          leftPct = Math.max(16, Math.min(84, breakdown.cit.percent + (seg.percent / 2)));
        } else if (segmentKey === 'free') {
          leftPct = Math.max(16, Math.min(84, (100 - seg.percent) + (seg.percent / 2)));
        }

        tooltipEl.style.left = `${leftPct}%`;
        tooltipEl.innerHTML = `
          <span class="drive-tooltip-badge" style="background: ${seg.color};"></span>
          <span><strong>${seg.label}:</strong> ${seg.formatted} (${seg.percent}%)</span>
        `;
        tooltipEl.classList.add('visible');
      }
    }

    function clearSegmentHover() {
      if (usageTextEl && state.quotaBreakdown) {
        usageTextEl.textContent = state.quotaBreakdown.defaultSummary;
      }
      if (tooltipEl) {
        tooltipEl.classList.remove('visible');
      }
    }

    citBar?.addEventListener('mouseenter', () => showSegmentHover('cit'));
    citBar?.addEventListener('mouseleave', clearSegmentHover);

    otherBar?.addEventListener('mouseenter', () => showSegmentHover('other'));
    otherBar?.addEventListener('mouseleave', clearSegmentHover);

    freeBar?.addEventListener('mouseenter', () => showSegmentHover('free'));
    freeBar?.addEventListener('mouseleave', clearSegmentHover);
  });
}

/**
 * Executes PATCH /api/users/role when role is selected in Onboarding
 */
async function handleRoleSelect(role) {
  if (el.btnSelectClient?.disabled || el.btnSelectCreative?.disabled) return;
  const companyName = el.onboardingCompanyInput?.value?.trim() || '';

  if (el.btnSelectClient) el.btnSelectClient.disabled = true;
  if (el.btnSelectCreative) el.btnSelectCreative.disabled = true;

  const targetBtn = role === 'client' ? el.btnSelectClient : el.btnSelectCreative;
  const originalHtml = targetBtn ? targetBtn.innerHTML : '';
  if (targetBtn) {
    targetBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Initializing...';
  }

  try {
    const updatedUser = await updateUserRole(role, companyName);
    showToast(`Role confirmed: ${role === 'client' ? 'Client' : 'Creative'}`, 'success');

    // Reload user state by fetching fresh profile from backend
    const freshProfile = await getProfile();
    await routeUser(freshProfile || updatedUser);
  } catch (err) {
    showToast(err.message || 'Failed to assign role.', 'error');
  } finally {
    if (el.btnSelectClient) el.btnSelectClient.disabled = false;
    if (el.btnSelectCreative) el.btnSelectCreative.disabled = false;
    if (targetBtn) targetBtn.innerHTML = originalHtml;
  }
}

/**
 * Provisions Google Drive workspace for Creative portal
 */
async function initCreativeDriveWorkspace() {
  if (state.folderId && state.accessToken) return;

  try {
    state.accessToken = await getAccessToken();

    // Ensure race-proof folder handshake
    el.folderIdDisplay.textContent = 'Provisioning folder...';
    state.folderId = await ensureWorkspaceFolder(state.accessToken);
    el.folderIdDisplay.textContent = `"${WORKSPACE_FOLDER_NAME}"`;

    // Load storage quota & workspace files
    await updateStorageQuotaDisplay();
    await loadWorkspaceFiles();
  } catch (err) {
    if (el.folderIdDisplay) el.folderIdDisplay.textContent = `"${WORKSPACE_FOLDER_NAME}"`;
    if (err.message === 'RECONSENT_REQUIRED') {
      el.reconsentModal.classList.add('active');
    } else {
      console.warn(`Drive Handshake fallback: ${err.message}`);
    }
  }
}

/**
 * Main Routing Engine: Intercepts user post-login and brings them straight to the dashboard page
 */
async function routeUser(userProfile) {
  state.user = userProfile;
  el.reconsentModal.classList.remove('active');

  // Update base navigation profile
  el.userBadge.style.display = 'flex';
  el.logoutBtn.style.display = 'inline-flex';
  el.deleteAccountBtn.style.display = 'inline-flex';

  el.navUsername.textContent = userProfile.displayName || userProfile.email || 'User';
  if (userProfile.avatarUrl) {
    el.navAvatar.src = userProfile.avatarUrl;
    el.navAvatar.style.display = 'block';
  } else {
    el.navAvatar.style.display = 'none';
  }

  // Extract First Name and populate sidebar header
  const fullName = userProfile.displayName || userProfile.name || (userProfile.email && userProfile.email.split('@')[0]) || 'Keshava';
  const firstName = fullName.split(' ')[0] || 'Keshava';

  document.querySelectorAll('#sidebar-first-name, #sidebar-client-name').forEach((nameEl) => {
    nameEl.textContent = firstName;
  });

  const avatarSrc = userProfile.avatarUrl || '/assets/keshava_avatar.png';
  document.querySelectorAll('#sidebar-user-avatar, #sidebar-client-avatar').forEach((img) => {
    img.src = avatarSrc;
  });

  // Always hide unauthenticated Hero view & Onboarding view
  el.heroView.style.display = 'none';
  if (el.onboardingView) el.onboardingView.style.display = 'none';

  // Bring the user straight to the dashboard page
  const dashboard = el.dashboardView || el.creativeDashboardView || el.clientDashboardView;
  if (dashboard) {
    dashboard.style.display = 'flex';
  }
  if (el.creativeDashboardView && el.creativeDashboardView !== dashboard) {
    el.creativeDashboardView.style.display = 'flex';
  }
  if (el.clientDashboardView && el.clientDashboardView !== dashboard) {
    el.clientDashboardView.style.display = 'flex';
  }
  if (window.location.hash && window.location.hash.startsWith('#projects')) {
    const pathPart = window.location.hash.replace(/^#projects\/?/, '');
    const parts = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts.length === 0) {
      switchToProjectsView(false);
      if (!window.history.state) {
        window.history.replaceState({ view: 'projects' }, '', '#projects');
      }
    } else {
      window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
    }
  } else {
    switchToDashboardView(false);
    if (!window.history.state) {
      window.history.replaceState({ view: 'dashboard' }, '', '#dashboard');
    }
  }

  // Display role badge if assigned
  if (userProfile.role && el.navRoleBadge) {
    el.navRoleBadge.style.display = 'inline-flex';
    if (userProfile.role === 'client') {
      el.navRoleBadge.className = 'role-badge role-badge-client';
      el.navRoleBadge.innerHTML = '<i class="fa-solid fa-briefcase"></i> Client';
    } else if (userProfile.role === 'creative') {
      el.navRoleBadge.className = 'role-badge role-badge-creative';
      el.navRoleBadge.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> Creative';
    }
  } else if (el.navRoleBadge) {
    el.navRoleBadge.style.display = 'none';
  }

  const greetingName = userProfile.displayName || userProfile.email || firstName || 'User';
  if (el.creativeWelcomeMessage) el.creativeWelcomeMessage.textContent = `Welcome back, ${greetingName}!`;
  if (el.clientWelcomeMessage) el.clientWelcomeMessage.textContent = `Welcome back, ${greetingName}!`;

  const company = userProfile.companyName || userProfile.company_name;
  if (el.creativeCompanyBadge) {
    if (company) {
      el.creativeCompanyBadge.style.display = 'inline-flex';
      el.creativeCompanyBadge.textContent = company;
    } else {
      el.creativeCompanyBadge.style.display = 'none';
    }
  }
  if (el.clientCompanyBadge) {
    if (company) {
      el.clientCompanyBadge.style.display = 'inline-flex';
      el.clientCompanyBadge.textContent = company;
    } else {
      el.clientCompanyBadge.style.display = 'none';
    }
  }

  // Connect to Google Drive workspace, initialize folder, quota, and files
  await initCreativeDriveWorkspace();
  await updateDashboardSummary();
}

/**
 * Syncs Dashboard KPI strip & Active Projects table from backend / state
 */
async function updateDashboardSummary() {
  let dbProjects = [];
  let dbClients = [];
  try {
    const [projRes, clientRes] = await Promise.all([
      fetch('/api/projects', { credentials: 'include' }).catch(() => null),
      fetch('/api/clients', { credentials: 'include' }).catch(() => null),
    ]);
    if (projRes && projRes.ok) {
      const data = await projRes.json();
      if (Array.isArray(data.projects)) {
        dbProjects = data.projects;
      }
    }
    if (clientRes && clientRes.ok) {
      const clientData = await clientRes.json();
      if (Array.isArray(clientData.clients)) {
        dbClients = clientData.clients;
      }
    }
  } catch {
    // Offline/unauthenticated fallback
  }

  const subprojectCounts = new Map();
  for (const p of dbProjects) {
    if (p.parent_id) {
      subprojectCounts.set(p.parent_id, (subprojectCounts.get(p.parent_id) || 0) + 1);
    }
  }

  const clientNameMap = new Map();
  for (const c of dbClients) {
    const resolvedName = c.name || c.companyName || c.displayName;
    if (resolvedName) {
      if (c.id) clientNameMap.set(c.id, resolvedName);
      if (c.uid) clientNameMap.set(c.uid, resolvedName);
    }
  }
  for (const sf of state.subfolders) {
    if (sf.name) {
      if (sf.id) clientNameMap.set(sf.id, sf.name);
      if (sf.dbId) clientNameMap.set(sf.dbId, sf.name);
    }
  }

  const topLevelProjects = dbProjects.filter((p) => !p.parent_id);

  let totalProjects = 0;
  for (const projs of state.clientProjectsMap.values()) {
    totalProjects += projs.length;
  }
  const clientCount = state.subfolders.length || DEFAULT_CLIENTS.length;
  const projectCount = dbProjects.length > 0 ? topLevelProjects.length : totalProjects;

  if (el.metricClientsCount) el.metricClientsCount.textContent = String(clientCount);
  if (el.metricProjectsCount) el.metricProjectsCount.textContent = String(projectCount);
  if (el.metricFilesCount) el.metricFilesCount.textContent = String((state.rootFiles || []).length);

  // Render minimal table rows when DB projects exist (or keep clean empty state)
  if (el.activeProjectsTableWrap && el.activeProjectsTbody && el.activeProjectsEmpty) {
    const rows = topLevelProjects.slice(0, 6);
    if (rows.length > 0) {
      el.activeProjectsEmpty.style.display = 'none';
      el.activeProjectsTableWrap.style.display = 'block';
      el.activeProjectsTbody.innerHTML = rows.map((p) => {
        const statusText = (p.status || 'setup').toUpperCase();
        const statusCls = p.status === 'active' ? 'status-badge status-badge-active' : 'status-badge status-badge-setup';
        const clientName = p.client_name || clientNameMap.get(p.client_id) || 'Client';
        const subCount = p.subproject_count ?? subprojectCounts.get(p.id) ?? 0;
        return `
          <tr data-db-proj-id="${p.id}">
            <td>
              <div class="table-cell-primary">${escapeHtml(p.title || 'Untitled Project')}</div>
              <div class="table-cell-sub">${escapeHtml(p.description || 'Project workspace')}</div>
            </td>
            <td class="table-cell-sub">${escapeHtml(clientName)}</td>
            <td><span class="${statusCls}">${statusText}</span></td>
            <td class="table-cell-sub">${subCount} subproject${subCount === 1 ? '' : 's'}</td>
            <td class="text-right">
              <button class="btn btn-primary btn-sm btn-open-db-project" type="button" data-proj-id="${p.id}" data-proj-title="${escapeHtml(p.title || 'Project')}" data-client-id="${p.client_id || ''}" data-client-name="${escapeHtml(clientName)}">Open</button>
            </td>
          </tr>
        `;
      }).join('');

      el.activeProjectsTbody.querySelectorAll('.btn-open-db-project').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const projId = btn.getAttribute('data-proj-id');
          const projTitle = btn.getAttribute('data-proj-title') || 'Project';
          const clientId = btn.getAttribute('data-client-id');
          const clientName = btn.getAttribute('data-client-name') || 'Client';
          const clientObj = state.subfolders.find(
            (c) => c.id === clientId || c.dbId === clientId || (clientName && clientName !== 'Client' && c.name?.toLowerCase() === clientName.toLowerCase())
          ) || {
            id: clientId || 'client',
            dbId: isUuid(clientId) ? clientId : undefined,
            name: clientName,
            roleType: 'client',
          };
          await openSubfolderView({
            id: projId,
            dbId: projId,
            name: projTitle,
            title: projTitle,
            roleType: 'creative',
            clientId,
            clientName,
          }, clientObj);
        });
      });
    } else {
      el.activeProjectsTableWrap.style.display = 'none';
      el.activeProjectsEmpty.style.display = 'flex';
    }
  }
}

/**
 * Handles post-login authentication entry point
 */
async function handleAuthSuccess(userProfile) {
  showToast(`Signed in as ${userProfile.email}`, 'success');
  await routeUser(userProfile);
}

/**
 * Updates UI back to unauthenticated Hero view
 */
function updateUIAfterLogout() {
  el.heroView.style.display = 'flex';
  if (el.onboardingView) el.onboardingView.style.display = 'none';
  if (el.dashboardView) el.dashboardView.style.display = 'none';
  if (el.clientDashboardView) el.clientDashboardView.style.display = 'none';
  if (el.creativeDashboardView) el.creativeDashboardView.style.display = 'none';
  if (el.projectsMainView) el.projectsMainView.style.display = 'none';
  if (el.projectSubfolderDrawer) el.projectSubfolderDrawer.style.display = 'none';
  state.currentView = 'dashboard';
  state.subfolders = [];
  state.activeSubfolder = null;
  el.userBadge.style.display = 'none';
  if (el.navRoleBadge) el.navRoleBadge.style.display = 'none';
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
    let limitValBytes = 15 * 1024 * 1024 * 1024;
    let usedValBytes = 11 * 1024 * 1024 * 1024;
    let usedDisplay = '11GB';
    let limitDisplay = '15GB';
    let totalPercent = 73;
    let citPercent = 25; // default fallback ratio
    let citValBytes = state.citConsumedBytes > 0 ? state.citConsumedBytes : (3.75 * 1024 * 1024 * 1024);

    if (state.accessToken) {
      const quota = await fetchStorageQuota(state.accessToken);

      if (quota.limit && quota.usage) {
        limitValBytes = parseInt(quota.limit, 10);
        usedValBytes = parseInt(quota.usage, 10);
        totalPercent = Math.min(Math.round((usedValBytes / limitValBytes) * 100), 100);

        const usedVal = (usedValBytes / (1024 * 1024 * 1024)).toFixed(0);
        const limitVal = (limitValBytes / (1024 * 1024 * 1024)).toFixed(0);
        usedDisplay = `${usedVal}GB`;
        limitDisplay = `${limitVal}GB`;

        // Calculate Smart Storage (CIT) application consumed storage ratio
        if (state.citConsumedBytes > 0 && limitValBytes > 0) {
          citValBytes = state.citConsumedBytes;
          citPercent = Math.min(totalPercent, Math.max(1, Math.round((citValBytes / limitValBytes) * 100)));
        } else if (state.folderId) {
          citValBytes = 0;
          citPercent = 0;
        }

        if (el.quotaStatsText) {
          el.quotaStatsText.textContent = `${usedDisplay} of ${limitDisplay} used (${totalPercent}%)`;
        }
        if (el.quotaBarFill) {
          el.quotaBarFill.style.width = `${totalPercent}%`;
          if (totalPercent >= 90) el.quotaBarFill.classList.add('warning');
          else el.quotaBarFill.classList.remove('warning');
        }
      }
    } else {
      if (el.quotaStatsText) el.quotaStatsText.textContent = '11GB of 15GB used';
      if (el.quotaBarFill) el.quotaBarFill.style.width = '73%';
    }

    const otherValBytes = Math.max(0, usedValBytes - citValBytes);
    const freeValBytes = Math.max(0, limitValBytes - usedValBytes);
    const otherPercent = Math.max(0, totalPercent - citPercent);
    const freePercent = Math.max(0, 100 - totalPercent);

    // Save breakdown for interactive hover tooltip & live text
    state.quotaBreakdown = {
      cit: {
        bytes: citValBytes,
        formatted: formatBytes(citValBytes),
        percent: citPercent,
        label: 'CIT Workspace',
        color: '#ffffff',
      },
      other: {
        bytes: otherValBytes,
        formatted: formatBytes(otherValBytes),
        percent: otherPercent,
        label: 'Other Google Drive',
        color: '#71717a',
      },
      free: {
        bytes: freeValBytes,
        formatted: formatBytes(freeValBytes),
        percent: freePercent,
        label: 'Free Available',
        color: '#27272a',
      },
      defaultSummary: `${usedDisplay} of ${limitDisplay} used`,
    };

    if (el.metricDriveUsed) {
      el.metricDriveUsed.textContent = `${totalPercent}%`;
    }

    // Update Sidebar Google Drive Stats summary: "XGB of YGB used"
    const driveSummaryText = `${usedDisplay} of ${limitDisplay} used`;
    document.querySelectorAll('.drive-usage-text, #sidebar-drive-usage-text').forEach((txt) => {
      txt.textContent = driveSummaryText;
    });

    // 1. Cyan bar (.drive-progress-other): Total consumed storage out of the whole capacity
    document.querySelectorAll('.drive-progress-other, #drive-progress-other').forEach((bar) => {
      bar.style.width = `${totalPercent}%`;
      bar.title = `Other Google Drive: ${formatBytes(otherValBytes)} (${otherPercent}%)`;
    });

    // 2. Green bar (.drive-progress-cit): Smart Storage application consumed storage (layers on top from left)
    document.querySelectorAll('.drive-progress-cit, #drive-progress-cit').forEach((bar) => {
      bar.style.width = `${citPercent}%`;
      bar.title = `Smart Storage (CIT): ${formatBytes(citValBytes)} (${citPercent}%)`;
    });

    // 3. Free segment (.drive-progress-free): Available free space in Google Drive
    document.querySelectorAll('.drive-progress-free, #drive-progress-free').forEach((bar) => {
      bar.style.width = `${freePercent}%`;
      bar.title = `Free Storage: ${formatBytes(freeValBytes)} (${freePercent}%)`;
    });

    // Update CIT label with dynamic size if available
    const citLabelText = state.citConsumedBytes > 0 ? `CIT (${formatBytes(state.citConsumedBytes)})` : 'CIT';
    document.querySelectorAll('.drive-cit-label').forEach((label) => {
      label.textContent = citLabelText;
    });
  } catch (err) {
    if (el.quotaStatsText) el.quotaStatsText.textContent = 'Storage quota unavailable';
  }
}

/**
 * Loads and renders live files inside workspace folder directly from Google Drive
 */
async function loadWorkspaceFiles() {
  if (!state.accessToken || !state.folderId) return;

  try {
    const files = await fetchWorkspaceFiles(state.accessToken, state.folderId);
    state.rootFiles = files;
    if (el.metricFilesCount) el.metricFilesCount.textContent = String(files.length);
    state.citConsumedBytes = files.reduce((acc, f) => acc + (parseInt(f.size, 10) || 0), 0);
    await updateStorageQuotaDisplay();

    // Populate Recents List with the latest files from Google Drive
    const recentBars = document.querySelectorAll('.recent-pill-bar');
    if (recentBars.length > 0) {
      recentBars.forEach((bar, idx) => {
        const file = files[idx];
        const contentSpan = bar.querySelector('.recent-pill-content');
        if (file && contentSpan) {
          const sizeStr = file.size ? formatBytes(parseInt(file.size, 10)) : '';
          contentSpan.innerHTML = `
            <i class="fa-regular fa-file-lines"></i>
            <span class="recent-file-name">${escapeHtml(file.name)}</span>
            <span class="recent-file-size">${sizeStr}</span>
          `;
          bar.classList.remove('is-empty');
          bar.style.cursor = 'pointer';
          bar.title = 'Click to open in Google Drive';
          bar.onclick = () => window.open(file.webViewLink, '_blank');
        } else if (contentSpan) {
          contentSpan.innerHTML = ``;
          bar.classList.add('is-empty');
          bar.style.cursor = 'default';
          bar.onclick = null;
        }
      });
      if (el.recentsEmptyNote) {
        el.recentsEmptyNote.style.display = files.length > 0 ? 'none' : 'block';
      }
    }

    if (files.length === 0) {
      el.filesTableBody.innerHTML = `
        <tr>
          <td colspan="4">
            <div class="empty-state">
              <i class="fa-regular fa-folder-open empty-state-icon"></i>
              <p>No files uploaded yet in "Smart File Portal".</p>
              <p class="empty-state-sub">Drop files above to stream directly to Google Drive.</p>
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
              <i class="fa-regular fa-file"></i>
              <span>${escapeHtml(file.name)}</span>
            </a>
          </td>
          <td class="input-mono">${sizeStr}</td>
          <td class="table-cell-sub">${dateStr}</td>
          <td class="text-right">
            <a href="${file.webViewLink}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm">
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
          <div class="empty-state">
            <i class="fa-solid fa-circle-exclamation empty-state-icon"></i>
            <p>Failed to load files: ${escapeHtml(err.message)}</p>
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

/* ==========================================================================
   Projects Section Logic (Matching Projects.png)
   ========================================================================== */

/**
 * Default Clients representing top-level client workspaces
 */
const DEFAULT_CLIENTS = [
  { id: 'mock-client-1', name: 'Nike', roleType: 'client', description: 'Global sportswear and commercial campaigns', projectCount: 2 },
  { id: 'mock-client-2', name: 'Warner Studios', roleType: 'client', description: 'Feature film cuts, teasers & dailies', projectCount: 2 },
  { id: 'mock-client-3', name: 'A24 Productions', roleType: 'client', description: 'Indie cinema and festival deliverables', projectCount: 1 },
  { id: 'mock-client-4', name: 'Cut & Color Post', roleType: 'client', description: 'Color grading, VFX & finishing', projectCount: 2 },
];

const DEFAULT_PROJECTS = DEFAULT_CLIENTS;

/**
 * Default child projects stored inside their respective Client folders
 */
const DEFAULT_CLIENT_PROJECTS = {
  'mock-client-1': [
    { id: 'mock-proj-1-1', name: 'ROONGTA', roleType: 'creative', projectCount: 7, description: 'Creative workspace folder' },
    { id: 'mock-proj-1-2', name: 'Brand Campaign 2026', roleType: 'creative', projectCount: 8, description: 'Hero TVC, social cuts & motion graphics' },
  ],
  'mock-client-2': [
    { id: 'mock-proj-2-1', name: 'Director Cut V1', roleType: 'creative', projectCount: 4, description: 'Feature film director cut and assembly' },
    { id: 'mock-proj-2-2', name: 'Trailer Master 4K', roleType: 'creative', projectCount: 5, description: 'Theatrical teaser in 4K ProRes 4444' },
  ],
  'mock-client-3': [
    { id: 'mock-proj-3-1', name: 'Festival Screener', roleType: 'creative', projectCount: 3, description: 'Film festival screener with subtitles' },
  ],
  'mock-client-4': [
    { id: 'mock-proj-4-1', name: 'Commercial 30s Reel', roleType: 'creative', projectCount: 3, description: 'Final broadcast master and web exports' },
    { id: 'mock-proj-4-2', name: 'Social Media Promos', roleType: 'creative', projectCount: 4, description: 'Reels and TikTok deliverable versions' },
  ],
};

/**
 * Showcase assets inside projects matching the new UI inspiration
 * Total: 7 Assets
 */
const DEFAULT_PROJECT_ASSETS = [
  {
    id: 'asset-1',
    name: '08_LuxuryOrVolume_v01.mp4',
    mimeType: 'video/mp4',
    size: 71722496,
    duration: '00:40',
    owner: 'Keshav Bhaktha',
    date: 'Oct 11, 2026',
    thumbnail: '/assets/thumb1.png',
    status: 'Status',
  },
  {
    id: 'asset-2',
    name: '12_Advice_4Sub.mp4',
    mimeType: 'video/mp4',
    size: 75497472,
    duration: '00:40',
    owner: 'Keshav Bhaktha',
    date: 'Oct 25, 2026',
    thumbnail: '/assets/thumb2.png',
    status: 'Status',
  },
  {
    id: 'asset-3',
    name: '12_Advice_4Sub.mp4',
    mimeType: 'video/mp4',
    size: 75497472,
    duration: '00:40',
    owner: 'Keshav Bhaktha',
    date: 'Oct 25, 2026',
    thumbnail: '/assets/thumb3.png',
    status: 'Status',
  },
  {
    id: 'asset-4',
    name: '08_LuxuryOrVolume_v01.mp4',
    mimeType: 'video/mp4',
    size: 71722496,
    duration: '00:40',
    owner: 'Keshav Bhaktha',
    date: 'Oct 10, 2026',
    thumbnail: '/assets/thumb4.png',
    status: 'Status',
  },
  {
    id: 'asset-5',
    name: '12_Advice_4Sub.mp4',
    mimeType: 'video/mp4',
    size: 89128960,
    duration: '00:58',
    owner: 'Keshav Bhaktha',
    date: 'Oct 25, 2026',
    thumbnail: '/assets/thumb2.png',
    status: 'Status',
  },
  {
    id: 'asset-6',
    name: '12_Advice_4Sub.mp4',
    mimeType: 'video/mp4',
    size: 104857600,
    duration: '01:10',
    owner: 'Keshav Bhaktha',
    date: 'Oct 25, 2026',
    thumbnail: '/assets/thumb3.png',
    status: 'Status',
  },
  {
    id: 'asset-7',
    name: '',
    mimeType: 'video/mp4',
    size: 67108864,
    duration: '00:36',
    owner: '',
    date: '',
    thumbnail: '/assets/thumb7_aerial.png',
    status: 'Status',
  },
];

/**
 * Sets up the window popstate event listener for browser navigation (Back / Forward arrows).
 * Allows the browser Back and Forward buttons to navigate cleanly between:
 * - Creative Subfolder Deliverables View (#projects/[Client]/[Project])
 * - Client Workspace View (#projects/[Client])
 * - 4x2 Projects Grid View (#projects)
 * - Dashboard Main View (#dashboard)
 */
function setupPopStateHandler() {
  window.addEventListener('popstate', async (event) => {
    // If not authenticated or on hero view, do nothing
    if (el.heroView && el.heroView.style.display !== 'none') {
      return;
    }

    // Ensure default subfolders and mock projects are initialized
    if (state.clientProjectsMap.size === 0) {
      Object.entries(DEFAULT_CLIENT_PROJECTS).forEach(([clientId, projs]) => {
        state.clientProjectsMap.set(clientId, [...projs]);
      });
    }
    if (!state.subfolders || state.subfolders.length === 0) {
      state.subfolders = [...DEFAULT_PROJECTS];
    }

    const historyState = event.state;
    const hash = window.location.hash || '';

    // 1. If explicit state object exists
    if (historyState && historyState.view) {
      if (historyState.view === 'creative' || historyState.view === 'project') {
        let parentClient = null;
        if (historyState.parentClientId || historyState.parentClientName) {
          parentClient = state.subfolders.find(
            (f) => f.id === historyState.parentClientId || f.name === historyState.parentClientName
          ) || {
            id: historyState.parentClientId || `mock-client-${historyState.parentClientName}`,
            name: historyState.parentClientName || 'Client',
            roleType: 'client',
          };
        }
        let folder = null;
        if (parentClient) {
          const clientProjs = state.clientProjectsMap.get(parentClient.id) || [];
          folder = clientProjs.find(
            (p) => p.id === historyState.folderId || p.name === historyState.folderName
          );
        }
        if (!folder) {
          folder = {
            id: historyState.folderId || `mock-proj-${historyState.folderName}`,
            name: historyState.folderName || 'Project',
            roleType: 'creative',
            description: historyState.folderDesc || 'Creative workspace deliverables',
          };
        }
        await openSubfolderView(folder, parentClient, false);
        return;
      }

      if (historyState.view === 'client') {
        let folder = state.subfolders.find(
          (f) => f.id === historyState.folderId || f.name === historyState.folderName
        );
        if (!folder) {
          folder = {
            id: historyState.folderId || `mock-client-${historyState.folderName}`,
            name: historyState.folderName || 'Client',
            roleType: 'client',
            description: historyState.folderDesc || 'Client workspace deliverables & creative projects',
          };
        }
        await openSubfolderView(folder, null, false);
        return;
      }

      if (historyState.view === 'projects') {
        switchToProjectsView(false);
        return;
      }

      if (historyState.view === 'dashboard') {
        switchToDashboardView(false);
        return;
      }
    }

    // 2. Fallback routing based on URL hash (if event.state was null)
    if (hash.startsWith('#projects')) {
      const pathPart = hash.replace(/^#projects\/?/, '');
      const parts = pathPart.split('/').filter(Boolean).map(decodeURIComponent);

      if (parts.length >= 2) {
        // #projects/:clientName/:projectName
        const clientName = parts[0];
        const projectName = parts[1];
        const parentClient = state.subfolders.find((f) => f.name === clientName) || {
          id: `mock-client-${clientName}`,
          name: clientName,
          roleType: 'client',
        };
        const clientProjs = state.clientProjectsMap.get(parentClient.id) || [];
        const proj = clientProjs.find((p) => p.name === projectName) || {
          id: `mock-proj-${projectName}`,
          name: projectName,
          roleType: 'creative',
        };
        await openSubfolderView(proj, parentClient, false);
      } else if (parts.length === 1) {
        // #projects/:clientName
        const clientName = parts[0];
        const clientFolder = state.subfolders.find((f) => f.name === clientName) || {
          id: `mock-client-${clientName}`,
          name: clientName,
          roleType: 'client',
        };
        await openSubfolderView(clientFolder, null, false);
      } else {
        // #projects
        switchToProjectsView(false);
      }
    } else {
      // Default to Dashboard view
      switchToDashboardView(false);
    }
  });
}

/**
 * Switches the main content area to the Dashboard view
 */
function switchToDashboardView(pushHistory = true) {
  state.currentView = 'dashboard';
  if (el.projectsMainView) el.projectsMainView.style.display = 'none';
  if (el.dashboardMainView) el.dashboardMainView.style.display = 'flex';
  if (el.sidebarNavProjects) el.sidebarNavProjects.classList.remove('active');
  if (el.sidebarNavDashboard) el.sidebarNavDashboard.classList.add('active');
  if (el.topbarNavProjects) el.topbarNavProjects.classList.remove('active');
  if (el.topbarNavDashboard) el.topbarNavDashboard.classList.add('active');
  updateDashboardSummary();
  if (pushHistory && window.location.hash !== '#dashboard') {
    history.pushState({ view: 'dashboard' }, '', '#dashboard');
  }
}

/**
 * Switches the main content area to the Projects view
 */
function switchToProjectsView(pushHistory = true) {
  state.currentView = 'projects';
  if (el.dashboardMainView) el.dashboardMainView.style.display = 'none';
  if (el.projectsMainView) el.projectsMainView.style.display = 'flex';
  if (el.sidebarNavDashboard) el.sidebarNavDashboard.classList.remove('active');
  if (el.sidebarNavProjects) el.sidebarNavProjects.classList.add('active');
  if (el.topbarNavDashboard) el.topbarNavDashboard.classList.remove('active');
  if (el.topbarNavProjects) el.topbarNavProjects.classList.add('active');
  closeSubfolderView(false);
  loadProjectsView();
  if (pushHistory && window.location.hash !== '#projects') {
    history.pushState({ view: 'projects' }, '', '#projects');
  }
}

/**
 * Generates clean monochrome outline/charcoal SVG icons for Client & Project cards
 */
function renderFolderSvg(roleType, uniqueId = '') {
  const isClient = roleType === 'client';

  if (isClient) {
    return `
      <svg class="client-avatar-svg" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <rect x="6" y="6" width="52" height="52" rx="12" fill="#161618" stroke="#2e2e32" stroke-width="1.5" />
        <circle cx="32" cy="25" r="7.5" stroke="#e4e4e7" stroke-width="1.8" />
        <path d="M18 46C19.8 39.5 25.3 36.5 32 36.5C38.7 36.5 44.2 39.5 46 46" stroke="#e4e4e7" stroke-width="1.8" stroke-linecap="round" />
      </svg>
    `;
  }

  return `
    <svg class="project-folder-svg" viewBox="0 0 64 56" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M8 14C8 11.79 9.79 10 12 10H24.5C26.1 10 27.5 10.9 28.2 12.3L30 15.5H52C54.21 15.5 56 17.29 56 19.5V44C56 46.21 54.21 48 52 48H12C9.79 48 8 46.21 8 44V14Z"
            fill="#161618" stroke="#3f3f46" stroke-width="1.5" stroke-linejoin="round" />
      <path d="M8 22H56" stroke="#2e2e32" stroke-width="1.5" />
    </svg>
  `;
}

/**
 * Updates deliverable count badges in the UI for a specific project
 */
function updateDeliverablesBadge(projectId, count) {
  const label = `${count} deliverable${count === 1 ? '' : 's'}`;
  document.querySelectorAll(`[data-project-id="${projectId}"] .folder-projects-count`).forEach((badge) => {
    badge.textContent = label;
  });
}

/**
 * Returns the best known deliverables count for a project
 */
function getProjectDeliverablesCount(proj) {
  if (!proj) return 0;
  if (state.projectAssetsMap.has(proj.id)) {
    return state.projectAssetsMap.get(proj.id).length;
  }
  if (proj.projectCount !== undefined && proj.projectCount !== null && proj.projectCount > 0) {
    return proj.projectCount;
  }
  for (const projs of state.clientProjectsMap.values()) {
    const found = projs.find((p) => p.id === proj.id);
    if (found && found.projectCount) return found.projectCount;
  }
  return proj.projectCount || 0;
}

/**
 * Handles multi-select selection state changes
 */
function handleItemSelection(item, isChecked) {
  const key = `${item.type}:${item.id}`;
  if (isChecked) {
    state.selectedItems.set(key, item);
  } else {
    state.selectedItems.delete(key);
  }
  updateMultiselectBar();
}

/**
 * Updates the floating multi-select action bar UI
 */
function updateMultiselectBar() {
  if (!el.multiselectBar) return;
  const count = state.selectedItems.size;
  if (el.multiselectCount) el.multiselectCount.textContent = count;
  if (count > 0) {
    el.multiselectBar.style.display = 'flex';
  } else {
    el.multiselectBar.style.display = 'none';
  }
}

/**
 * Clears all active item selections
 */
function clearSelection() {
  state.selectedItems.clear();
  document.querySelectorAll('.card-item-cb, .asset-item-cb').forEach((cb) => {
    cb.checked = false;
    const card = cb.closest('.project-folder-card, .client-project-subcard, .asset-card');
    if (card) card.classList.remove('selected');
  });
  updateMultiselectBar();
}

/**
 * Selects all items currently visible in the active container
 */
function selectAllVisible() {
  const visibleCbs = document.querySelectorAll(
    '#projects-folder-grid .card-item-cb, #client-projects-grid .card-item-cb, #assets-cards-grid .asset-item-cb'
  );
  visibleCbs.forEach((cb) => {
    cb.checked = true;
    const card = cb.closest('.project-folder-card, .client-project-subcard, .asset-card');
    if (card) card.classList.add('selected');
    const type = cb.getAttribute('data-item-type') || (cb.classList.contains('asset-item-cb') ? 'asset' : 'project');
    const id = cb.getAttribute('data-item-id') || cb.getAttribute('data-asset-id');
    const name = cb.getAttribute('data-item-name') || cb.closest('[data-project-name], [data-folder-name]')?.getAttribute('data-project-name') || 'Item';
    const clientId = cb.getAttribute('data-client-id') || state.activeClientFolder?.id;
    if (id) {
      state.selectedItems.set(`${type}:${id}`, { id, name, type, clientId });
    }
  });
  updateMultiselectBar();
}

/**
 * Opens delete confirmation modal
 */
function openDeleteConfirmModal(items) {
  if (!items || items.length === 0) return;
  state.pendingDelete = items;
  if (items.length === 1) {
    const item = items[0];
    const typeLabel = item.type === 'client' ? 'Client folder' : item.type === 'project' ? 'Project folder' : 'file';
    if (el.deleteModalTitle) el.deleteModalTitle.textContent = `Move to Drive Trash?`;
    if (el.deleteModalSubtitle) el.deleteModalSubtitle.textContent = `Delete ${typeLabel}`;
    if (el.deleteModalMessage) {
      el.deleteModalMessage.innerHTML = `Are you sure you want to delete <strong>"${escapeHtml(item.name || 'this item')}"</strong>?`;
    }
  } else {
    if (el.deleteModalTitle) el.deleteModalTitle.textContent = `Move ${items.length} items to Drive Trash?`;
    if (el.deleteModalSubtitle) el.deleteModalSubtitle.textContent = `Delete multiple items`;
    if (el.deleteModalMessage) {
      el.deleteModalMessage.innerHTML = `Are you sure you want to delete the <strong>${items.length} selected items</strong>?`;
    }
  }
  if (el.deleteConfirmModal) el.deleteConfirmModal.classList.add('active');
}

/**
 * Closes delete confirmation modal
 */
function closeDeleteConfirmModal() {
  state.pendingDelete = [];
  if (el.deleteConfirmModal) el.deleteConfirmModal.classList.remove('active');
  if (el.confirmDeleteBtn) {
    el.confirmDeleteBtn.disabled = false;
    el.confirmDeleteBtn.innerHTML = '<i class="fa-solid fa-trash-can"></i> Move to Trash';
  }
}

/**
 * Executes deletion (moves items to Google Drive Trash and updates state)
 */
async function executeDelete() {
  if (!state.pendingDelete || state.pendingDelete.length === 0) return;
  const items = [...state.pendingDelete];
  if (el.confirmDeleteBtn) {
    el.confirmDeleteBtn.disabled = true;
    el.confirmDeleteBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Moving to Trash...';
  }

  let errorCount = 0;
  for (const item of items) {
    try {
      if (state.accessToken && isDriveFolderId(item.id)) {
        await trashDriveItem(state.accessToken, item.id);
      }

      if (item.type === 'client') {
        state.subfolders = state.subfolders.filter((f) => f.id !== item.id);
        state.clientProjectsMap.delete(item.id);
      } else if (item.type === 'project') {
        const cId = item.clientId || state.activeClientFolder?.id;
        if (cId && state.clientProjectsMap.has(cId)) {
          const projs = state.clientProjectsMap.get(cId).filter((p) => p.id !== item.id);
          state.clientProjectsMap.set(cId, projs);
        } else {
          for (const [clientId, projs] of state.clientProjectsMap.entries()) {
            state.clientProjectsMap.set(clientId, projs.filter((p) => p.id !== item.id));
          }
        }
        state.projectAssetsMap.delete(item.id);
      } else if (item.type === 'asset') {
        const pId = state.activeSubfolder?.id;
        if (pId && state.projectAssetsMap.has(pId)) {
          const assets = state.projectAssetsMap.get(pId).filter((a) => a.id !== item.id);
          state.projectAssetsMap.set(pId, assets);
          if (state.activeSubfolder) {
            state.activeSubfolder.projectCount = assets.length;
          }
          for (const projs of state.clientProjectsMap.values()) {
            const found = projs.find((p) => p.id === pId);
            if (found) found.projectCount = assets.length;
          }
          updateDeliverablesBadge(pId, assets.length);
        }
        state.files = (state.files || []).filter((f) => f.id !== item.id);
      }
    } catch (err) {
      console.error(`Failed to trash item ${item.name}:`, err);
      errorCount++;
    }
  }

  clearSelection();
  closeDeleteConfirmModal();

  if (items.some((i) => i.id === state.activeSubfolder?.id || (state.activeClientFolder && i.id === state.activeClientFolder.id))) {
    closeSubfolderView();
  } else if (state.activeSubfolder) {
    if (state.activeSubfolder.roleType === 'client') {
      await renderClientProjects(state.activeSubfolder);
    } else {
      await loadSubfolderFiles(state.activeSubfolder.id);
    }
  } else {
    if (state.projectSectionMode === 'project') {
      await switchToProjectMode();
    } else {
      renderFolderCards(state.subfolders);
    }
  }

  updateStorageQuotaDisplay().catch(() => {});

  if (errorCount === 0) {
    showToast(`Moved ${items.length === 1 ? `"${items[0].name}"` : `${items.length} items`} to Google Drive Trash.`, 'success');
  } else {
    showToast(`Removed items with ${errorCount} warning(s).`, 'warning');
  }
}

/**
 * Wires 3-dot dropdown menus for any card container
 */
function wireDropdownMenus(container) {
  if (!container) return;
  container.querySelectorAll('.card-menu-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const menuId = btn.getAttribute('data-menu-id');
      const menu = document.getElementById(menuId);
      const isAlreadyOpen = menu && menu.style.display !== 'none';
      closeAllCardDropdownMenus();
      if (menu && !isAlreadyOpen) {
        menu.style.display = 'block';
        btn.closest('.card-menu-wrapper')?.classList.add('open');
      }
    });
  });

  container.querySelectorAll('.card-open-drive-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllCardDropdownMenus();
      const url = btn.getAttribute('data-drive-url');
      if (url && url !== '#') window.open(url, '_blank');
      else window.open('https://drive.google.com', '_blank');
    });
  });

  container.querySelectorAll('.card-delete-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllCardDropdownMenus();
      const type = btn.getAttribute('data-delete-type');
      const id = btn.getAttribute('data-delete-id');
      const name = btn.getAttribute('data-delete-name');
      const clientId = btn.getAttribute('data-client-id') || state.activeClientFolder?.id;
      openDeleteConfirmModal([{ id, name, type, clientId }]);
    });
  });
}

/**
 * Closes all active 3-dot dropdown menus
 */
function closeAllCardDropdownMenus() {
  document.querySelectorAll('.card-dropdown-menu').forEach((menu) => {
    menu.style.display = 'none';
  });
  document.querySelectorAll('.card-menu-wrapper').forEach((w) => {
    w.classList.remove('open');
  });
}

/**
 * Renders the Client folder grid inside the Projects container (Mode: Client)
 */
function renderFolderCards(folders) {
  if (!el.projectsFolderGrid) return;

  const q = state.projectSearchQuery || '';
  const visibleFolders = q
    ? (folders || []).filter((f) => (f.name || '').toLowerCase().includes(q) || (f.description || '').toLowerCase().includes(q))
    : (folders || []);

  if (!visibleFolders || visibleFolders.length === 0) {
    el.projectsFolderGrid.innerHTML = `
      <div class="empty-state-box">
        <i class="fa-regular fa-user"></i>
        <h3>${q ? 'No matching clients' : 'No clients created yet'}</h3>
        <p>${q ? 'Try a different filter query.' : 'Create a client folder to organize project workspaces and deliverables.'}</p>
        ${q ? '' : `
          <button class="btn btn-primary" type="button" onclick="document.getElementById('btn-new-client')?.click()">
            + Create First Client
          </button>
        `}
      </div>
    `;
    return;
  }

  el.projectsFolderGrid.innerHTML = visibleFolders.map((folder, idx) => {
    const displayName = folder.name || 'Untitled Client';
    let count = folder.projectCount !== undefined ? folder.projectCount : 0;
    if (state.clientProjectsMap.has(folder.id)) {
      count = state.clientProjectsMap.get(folder.id).length;
    }
    const driveUrl = folder.webViewLink || (isDriveFolderId(folder.id) ? `https://drive.google.com/drive/folders/${folder.id}` : 'https://drive.google.com');

    return `
      <div class="project-folder-card" data-folder-id="${folder.id}" data-role-type="client" data-folder-name="${escapeHtml(displayName)}">
        <!-- Top-left select checkbox -->
        <label class="card-select-cb" onclick="event.stopPropagation()">
          <input type="checkbox" class="card-item-cb" data-item-type="client" data-item-id="${folder.id}" data-item-name="${escapeHtml(displayName)}">
          <span class="card-checkbox-custom"></span>
        </label>

        <!-- Top-right 3-dot menu -->
        <div class="card-menu-wrapper" onclick="event.stopPropagation()">
          <button class="card-menu-btn" type="button" title="Client options" data-menu-id="menu-client-${folder.id}">
            <i class="fa-solid fa-ellipsis-vertical"></i>
          </button>
          <div class="card-dropdown-menu" id="menu-client-${folder.id}" style="display: none;">
            <button class="dropdown-item card-open-drive-btn" type="button" data-drive-url="${driveUrl}">
              <i class="fa-solid fa-arrow-up-right-from-square"></i> Open in Drive
            </button>
            <div class="dropdown-divider"></div>
            <button class="dropdown-item dropdown-item-danger card-delete-btn" type="button" data-delete-type="client" data-delete-id="${folder.id}" data-delete-name="${escapeHtml(displayName)}">
              <i class="fa-solid fa-trash-can"></i> Delete Client
            </button>
          </div>
        </div>

        <div class="folder-icon-wrapper">
          ${renderFolderSvg('client', `${folder.id}_${idx}`)}
        </div>
        <div class="folder-name-title" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</div>
        <div class="folder-card-divider"></div>
        <div class="folder-card-footer">
          <i class="fa-solid fa-paperclip folder-clip-icon"></i>
          <span class="folder-projects-count">${count} project${count === 1 ? '' : 's'}</span>
        </div>
      </div>
    `;
  }).join('');

  // Wire checkbox events
  el.projectsFolderGrid.querySelectorAll('.card-item-cb').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const card = e.target.closest('.project-folder-card');
      if (card) {
        if (e.target.checked) card.classList.add('selected');
        else card.classList.remove('selected');
      }
      const id = cb.getAttribute('data-item-id');
      const name = cb.getAttribute('data-item-name');
      handleItemSelection({ id, name, type: 'client' }, e.target.checked);
    });
  });

  // Wire folder card click events to open Subfolder Explorer View (Client)
  el.projectsFolderGrid.querySelectorAll('.project-folder-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.card-select-cb') || e.target.closest('.card-menu-wrapper')) return;
      const folderId = card.getAttribute('data-folder-id');
      const folderName = card.getAttribute('data-folder-name') || 'Folder';
      const foundFolder = state.subfolders.find((f) => f.id === folderId);
      const folderObj = foundFolder || {
        id: folderId,
        name: folderName,
        roleType: 'client',
        webViewLink: state.folderId ? `https://drive.google.com/drive/folders/${folderId}` : 'https://drive.google.com',
      };
      folderObj.roleType = 'client';
      openSubfolderView(folderObj);
    });
  });

  wireDropdownMenus(el.projectsFolderGrid);
}

/**
 * Renders all projects flat across all clients (Mode: Project)
 */
function renderAllProjectCards(projects) {
  if (!el.projectsFolderGrid) return;

  const q = state.projectSearchQuery || '';
  const visibleProjects = q
    ? (projects || []).filter((p) => (p.name || '').toLowerCase().includes(q) || (p.clientName || '').toLowerCase().includes(q))
    : (projects || []);

  if (!visibleProjects || visibleProjects.length === 0) {
    el.projectsFolderGrid.innerHTML = `
      <div class="empty-state-box">
        <i class="fa-regular fa-folder-open"></i>
        <h3>${q ? 'No matching projects' : 'No projects found'}</h3>
        <p>${q ? 'Try a different filter query.' : 'Create a project to start managing deliverables directly inside client folders.'}</p>
        ${q ? '' : `
          <button class="btn btn-primary" type="button" onclick="document.getElementById('btn-root-new-project')?.click()">
            + Create First Project
          </button>
        `}
      </div>
    `;
    return;
  }

  el.projectsFolderGrid.innerHTML = visibleProjects.map((proj, idx) => {
    const displayName = proj.name || 'Untitled Project';
    const clientName = proj.clientName || 'Client';
    const count = getProjectDeliverablesCount(proj);
    const driveUrl = proj.webViewLink || (isDriveFolderId(proj.id) ? `https://drive.google.com/drive/folders/${proj.id}` : 'https://drive.google.com');

    return `
      <div class="project-folder-card" data-project-id="${proj.id}" data-client-id="${proj.clientId}" data-project-name="${escapeHtml(displayName)}" data-client-name="${escapeHtml(clientName)}">
        <!-- Top-left select checkbox -->
        <label class="card-select-cb" onclick="event.stopPropagation()">
          <input type="checkbox" class="card-item-cb" data-item-type="project" data-item-id="${proj.id}" data-item-name="${escapeHtml(displayName)}" data-client-id="${proj.clientId}">
          <span class="card-checkbox-custom"></span>
        </label>

        <!-- Top-right 3-dot menu -->
        <div class="card-menu-wrapper" onclick="event.stopPropagation()">
          <button class="card-menu-btn" type="button" title="Project options" data-menu-id="menu-allproj-${proj.id}">
            <i class="fa-solid fa-ellipsis-vertical"></i>
          </button>
          <div class="card-dropdown-menu" id="menu-allproj-${proj.id}" style="display: none;">
            <button class="dropdown-item card-open-drive-btn" type="button" data-drive-url="${driveUrl}">
              <i class="fa-solid fa-arrow-up-right-from-square"></i> Open in Drive
            </button>
            <div class="dropdown-divider"></div>
            <button class="dropdown-item dropdown-item-danger card-delete-btn" type="button" data-delete-type="project" data-delete-id="${proj.id}" data-delete-name="${escapeHtml(displayName)}" data-client-id="${proj.clientId}">
              <i class="fa-solid fa-trash-can"></i> Delete Project
            </button>
          </div>
        </div>

        <div class="folder-icon-wrapper">
          ${renderFolderSvg('project', `allproj_${proj.id}_${idx}`)}
        </div>
        <div class="folder-name-title" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</div>
        <div class="project-client-badge" title="Client: ${escapeHtml(clientName)}">
          <i class="fa-solid fa-briefcase"></i> ${escapeHtml(clientName)}
        </div>
        <div class="folder-card-divider"></div>
        <div class="folder-card-footer">
          <i class="fa-solid fa-paperclip folder-clip-icon"></i>
          <span class="folder-projects-count">${count} deliverable${count === 1 ? '' : 's'}</span>
        </div>
      </div>
    `;
  }).join('');

  // Wire checkbox events
  el.projectsFolderGrid.querySelectorAll('.card-item-cb').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const card = e.target.closest('.project-folder-card');
      if (card) {
        if (e.target.checked) card.classList.add('selected');
        else card.classList.remove('selected');
      }
      const id = cb.getAttribute('data-item-id');
      const name = cb.getAttribute('data-item-name');
      const clientId = cb.getAttribute('data-client-id');
      handleItemSelection({ id, name, type: 'project', clientId }, e.target.checked);
    });
  });

  // Wire clicking card to open Project deliverables
  el.projectsFolderGrid.querySelectorAll('.project-folder-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.card-select-cb') || e.target.closest('.card-menu-wrapper')) return;
      const projId = card.getAttribute('data-project-id');
      const clientId = card.getAttribute('data-client-id');
      const projName = card.getAttribute('data-project-name');
      const clientName = card.getAttribute('data-client-name');
      const foundClient = state.subfolders.find((c) => c.id === clientId) || { id: clientId, name: clientName, roleType: 'client' };
      const foundProj = projects.find((p) => p.id === projId) || { id: projId, name: projName, roleType: 'creative' };
      openSubfolderView(foundProj, foundClient);
    });
  });

  wireDropdownMenus(el.projectsFolderGrid);
}

/**
 * Switches Projects view to Client mode
 */
async function switchToClientMode() {
  state.projectSectionMode = 'client';
  clearSelection();
  if (el.toggleViewClient) el.toggleViewClient.classList.add('active');
  if (el.toggleViewProject) el.toggleViewProject.classList.remove('active');
  if (el.projectsStatsText) {
    el.projectsStatsText.textContent = `Showing ${state.subfolders.length} Clients`;
  }
  renderFolderCards(state.subfolders);
}

/**
 * Switches Projects view to Project mode (flat list of all projects)
 */
async function switchToProjectMode() {
  state.projectSectionMode = 'project';
  clearSelection();
  if (el.toggleViewProject) el.toggleViewProject.classList.add('active');
  if (el.toggleViewClient) el.toggleViewClient.classList.remove('active');

  // If connected to Drive, fetch any child projects for real client folders
  if (state.accessToken) {
    for (const client of state.subfolders) {
      if (!state.clientProjectsMap.has(client.id) && isDriveFolderId(client.id)) {
        try {
          const driveProjects = await fetchDriveSubfolders(state.accessToken, client.id);
          state.clientProjectsMap.set(client.id, driveProjects.map((p) => {
            const cachedCount = state.projectAssetsMap.get(p.id)?.length;
            return {
              ...p,
              roleType: 'creative',
              projectCount: cachedCount !== undefined ? cachedCount : 0,
            };
          }));
        } catch (e) {
          console.warn(`Could not fetch projects for client ${client.name}:`, e);
        }
      }
    }
  }

  // Aggregate all projects across all clients
  const allProjects = [];
  for (const client of state.subfolders) {
    const projs = state.clientProjectsMap.get(client.id) || [];
    for (const proj of projs) {
      allProjects.push({
        ...proj,
        clientId: client.id,
        clientName: client.name || 'Client',
        projectCount: getProjectDeliverablesCount(proj),
      });
    }
  }

  if (el.projectsStatsText) {
    el.projectsStatsText.textContent = `Showing ${allProjects.length} Projects Total`;
  }
  renderAllProjectCards(allProjects);

  // Asynchronously query Google Drive for real deliverable counts for each project
  if (state.accessToken) {
    allProjects.forEach(async (proj) => {
      if (state.projectAssetsMap.has(proj.id)) {
        const c = state.projectAssetsMap.get(proj.id).length;
        proj.projectCount = c;
        updateDeliverablesBadge(proj.id, c);
        return;
      }
      if (isDriveFolderId(proj.id)) {
        const count = await fetchFolderFilesCount(state.accessToken, proj.id);
        proj.projectCount = count;
        updateDeliverablesBadge(proj.id, count);
      }
    });
  }
}

/**
 * Loads and provisions the Projects view data
 */
async function loadProjectsView() {
  // Initialize default client mock projects if map is empty
  if (state.clientProjectsMap.size === 0) {
    Object.entries(DEFAULT_CLIENT_PROJECTS).forEach(([clientId, projs]) => {
      state.clientProjectsMap.set(clientId, [...projs]);
    });
  }

  if (state.accessToken && state.folderId) {
    try {
      const driveSubfolders = await fetchDriveSubfolders(state.accessToken, state.folderId);
      if (driveSubfolders && driveSubfolders.length > 0) {
        state.subfolders = driveSubfolders.map((f) => {
          const cachedProjs = state.clientProjectsMap.get(f.id);
          return {
            ...f,
            roleType: 'client',
            projectCount: cachedProjs ? cachedProjs.length : 0,
          };
        });
      } else {
        state.subfolders = [...DEFAULT_CLIENTS];
      }
    } catch (err) {
      console.warn('Could not fetch drive subfolders:', err);
      state.subfolders = [...DEFAULT_CLIENTS];
    }
  } else {
    if (state.subfolders.length === 0) {
      state.subfolders = [...DEFAULT_CLIENTS];
    }
  }

  if (state.projectSectionMode === 'project') {
    await switchToProjectMode();
  } else {
    await switchToClientMode();
  }

  // Asynchronously sync child project counts for real client folders
  if (state.accessToken && state.subfolders.length > 0) {
    state.subfolders.forEach(async (client) => {
      if (isDriveFolderId(client.id)) {
        try {
          const childProjects = await fetchDriveSubfolders(state.accessToken, client.id);
          client.projectCount = childProjects.length;
          const formattedProjs = childProjects.map((p) => {
            const cachedCount = state.projectAssetsMap.get(p.id)?.length;
            return {
              ...p,
              roleType: 'creative',
              projectCount: cachedCount !== undefined ? cachedCount : 0,
            };
          });
          state.clientProjectsMap.set(client.id, formattedProjs);
          document.querySelectorAll(`[data-folder-id="${client.id}"] .folder-projects-count`).forEach((el) => {
            el.textContent = `${childProjects.length} project${childProjects.length === 1 ? '' : 's'}`;
          });
        } catch (e) {
          console.warn(`Could not sync project count for client ${client.name}:`, e);
        }
      }
    });
  }
}

/**
 * Renders the projects grid inside a client folder view
 */
async function renderClientProjects(clientFolder) {
  if (!el.clientProjectsGrid) return;

  let projects = [];

  // If connected to Google Drive and client folder is a real Drive folder
  if (state.accessToken && isDriveFolderId(clientFolder.id)) {
    try {
      const driveProjects = await fetchDriveSubfolders(state.accessToken, clientFolder.id);
      projects = driveProjects.map((p) => {
        const cached = state.projectAssetsMap.get(p.id);
        const existing = (state.clientProjectsMap.get(clientFolder.id) || []).find((x) => x.id === p.id);
        const count = cached ? cached.length : (existing?.projectCount !== undefined ? existing.projectCount : 0);
        return {
          ...p,
          roleType: 'creative',
          projectCount: count,
        };
      });
      state.clientProjectsMap.set(clientFolder.id, projects);
    } catch (err) {
      console.warn('Could not fetch child projects from Drive:', err);
      projects = state.clientProjectsMap.get(clientFolder.id) || [];
    }
  } else {
    projects = state.clientProjectsMap.get(clientFolder.id) || [];
  }

  // Update client folder count
  clientFolder.projectCount = projects.length;
  const countEl = el.projectsFolderGrid?.querySelector(`[data-folder-id="${clientFolder.id}"] .folder-projects-count`);
  if (countEl) countEl.textContent = `${projects.length} project${projects.length === 1 ? '' : 's'}`;

  if (projects.length === 0) {
    el.clientProjectsGrid.innerHTML = `
      <div class="empty-state-box">
        <i class="fa-regular fa-folder-open"></i>
        <h3>No projects inside this client folder yet</h3>
        <p>Click <strong>+ New Project</strong> above to create a project inside this client.</p>
      </div>
    `;
    return;
  }

  el.clientProjectsGrid.innerHTML = projects.map((proj, idx) => {
    const projName = proj.name || 'Untitled Project';
    const deliverables = getProjectDeliverablesCount(proj);
    const driveUrl = proj.webViewLink || (isDriveFolderId(proj.id) ? `https://drive.google.com/drive/folders/${proj.id}` : 'https://drive.google.com');

    return `
      <div class="client-project-subcard" data-project-id="${proj.id}" data-client-id="${clientFolder.id}" data-project-name="${escapeHtml(projName)}">
        <!-- Top-left select checkbox -->
        <label class="card-select-cb" onclick="event.stopPropagation()">
          <input type="checkbox" class="card-item-cb" data-item-type="project" data-item-id="${proj.id}" data-item-name="${escapeHtml(projName)}" data-client-id="${clientFolder.id}">
          <span class="card-checkbox-custom"></span>
        </label>

        <!-- Top-right 3-dot menu -->
        <div class="card-menu-wrapper" onclick="event.stopPropagation()">
          <button class="card-menu-btn" type="button" title="Project options" data-menu-id="menu-clientproj-${proj.id}">
            <i class="fa-solid fa-ellipsis-vertical"></i>
          </button>
          <div class="card-dropdown-menu" id="menu-clientproj-${proj.id}" style="display: none;">
            <button class="dropdown-item card-open-drive-btn" type="button" data-drive-url="${driveUrl}">
              <i class="fa-solid fa-arrow-up-right-from-square"></i> Open in Drive
            </button>
            <div class="dropdown-divider"></div>
            <button class="dropdown-item dropdown-item-danger card-delete-btn" type="button" data-delete-type="project" data-delete-id="${proj.id}" data-delete-name="${escapeHtml(projName)}" data-client-id="${clientFolder.id}">
              <i class="fa-solid fa-trash-can"></i> Delete Project
            </button>
          </div>
        </div>

        <div class="folder-icon-wrapper">
          ${renderFolderSvg('project', `clientproj_${proj.id}_${idx}`)}
        </div>
        <div class="folder-name-title" title="${escapeHtml(projName)}">${escapeHtml(projName)}</div>
        <div class="folder-card-divider"></div>
        <div class="folder-card-footer">
          <i class="fa-solid fa-paperclip folder-clip-icon"></i>
          <span class="folder-projects-count">${deliverables} deliverable${deliverables === 1 ? '' : 's'}</span>
        </div>
      </div>
    `;
  }).join('');

  // Wire checkbox events
  el.clientProjectsGrid.querySelectorAll('.card-item-cb').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const card = e.target.closest('.client-project-subcard');
      if (card) {
        if (e.target.checked) card.classList.add('selected');
        else card.classList.remove('selected');
      }
      const id = cb.getAttribute('data-item-id');
      const name = cb.getAttribute('data-item-name');
      const clientId = cb.getAttribute('data-client-id');
      handleItemSelection({ id, name, type: 'project', clientId }, e.target.checked);
    });
  });

  // Wire click to navigate into project folder
  el.clientProjectsGrid.querySelectorAll('.client-project-subcard').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.card-select-cb') || e.target.closest('.card-menu-wrapper')) return;
      const projId = card.getAttribute('data-project-id');
      const proj = projects.find((p) => p.id === projId) || {
        id: projId,
        name: card.getAttribute('data-project-name') || 'Project',
        roleType: 'creative',
      };
      openSubfolderView(proj, clientFolder);
    });
  });

  wireDropdownMenus(el.clientProjectsGrid);

  // Asynchronously query Google Drive for real deliverable counts for each child project
  if (state.accessToken) {
    projects.forEach(async (proj) => {
      if (state.projectAssetsMap.has(proj.id)) {
        const c = state.projectAssetsMap.get(proj.id).length;
        proj.projectCount = c;
        updateDeliverablesBadge(proj.id, c);
        return;
      }
      if (isDriveFolderId(proj.id)) {
        const count = await fetchFolderFilesCount(state.accessToken, proj.id);
        proj.projectCount = count;
        updateDeliverablesBadge(proj.id, count);
      }
    });
  }
}

/**
 * =========================================================================
 * Module 2: Project Initialization & Requirements Builder (State & Logic)
 * =========================================================================
 */

/**
 * Renders the interactive subfolders chip list and updates counts & scope selector
 */
function renderInitSubfolders() {
  if (!el.initSubfoldersList) return;

  const count = state.initSubfolders.length;
  if (el.initSubfoldersBadge) {
    el.initSubfoldersBadge.textContent = `${count} Folder${count === 1 ? '' : 's'} Added`;
  }
  if (el.initStatSubfoldersCount) {
    el.initStatSubfoldersCount.textContent = count;
  }
  if (el.initFooterSubfoldersSummary) {
    el.initFooterSubfoldersSummary.textContent = `${count} Subfolder${count === 1 ? '' : 's'}`;
  }

  // Update scope dropdown
  if (el.initRequirementScope) {
    const currentVal = el.initRequirementScope.value;
    el.initRequirementScope.innerHTML = '<option value="">Global (Main Project)</option>';
    state.initSubfolders.forEach((sub) => {
      const opt = document.createElement('option');
      opt.value = sub.id || sub.title;
      opt.textContent = `Subfolder: ${sub.title}`;
      el.initRequirementScope.appendChild(opt);
    });
    if (currentVal) el.initRequirementScope.value = currentVal;
  }

  if (count === 0) {
    el.initSubfoldersList.innerHTML = `
      <div class="init-empty-inline-hint" id="init-subfolders-empty-hint">
        <i class="fa-regular fa-folder-open"></i>
        <span>No subfolders added yet. Type a title above or click a quick scaffolding preset.</span>
      </div>
    `;
    return;
  }

  el.initSubfoldersList.innerHTML = '';
  state.initSubfolders.forEach((sub, idx) => {
    const chip = document.createElement('div');
    chip.className = 'init-subfolder-chip';
    chip.innerHTML = `
      <i class="fa-solid fa-folder init-chip-icon"></i>
      <span class="init-chip-title">${escapeHtml(sub.title)}</span>
      <button class="init-chip-remove" type="button" data-index="${idx}" title="Remove subfolder">
        <i class="fa-solid fa-xmark"></i>
      </button>
    `;

    chip.querySelector('.init-chip-remove')?.addEventListener('click', (e) => {
      e.stopPropagation();
      state.initSubfolders.splice(idx, 1);
      renderInitSubfolders();
    });

    el.initSubfoldersList.appendChild(chip);
  });
}

function addInitSubfolder(title) {
  const clean = title?.trim();
  if (!clean) return;
  // Prevent duplicate titles
  if (state.initSubfolders.some((s) => s.title.toLowerCase() === clean.toLowerCase())) {
    showToast(`"${clean}" has already been added.`, 'info');
    return;
  }
  state.initSubfolders.push({ title: clean });
  renderInitSubfolders();
}

/**
 * Renders the dynamic resource request rows
 */
function renderInitResources() {
  if (!el.initResourcesList) return;

  const count = state.initResources.length;
  if (el.initStatResourcesCount) {
    el.initStatResourcesCount.textContent = count;
  }
  if (el.initFooterResourcesSummary) {
    const fileCount = state.initResources.filter((r) => r.type !== 'link').length;
    el.initFooterResourcesSummary.textContent = `${fileCount} Drive Folders`;
  }

  el.initResourcesList.innerHTML = '';

  state.initResources.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'init-resource-row';

    const isLink = item.type === 'link';
    const driveTagText = isLink
      ? '<i class="fa-solid fa-link"></i> Web Link (No Drive Folder)'
      : `<i class="fa-solid fa-folder"></i> /Resource Pack/${escapeHtml(item.name || 'Folder')}`;

    row.innerHTML = `
      <div class="init-row-num">${idx + 1}</div>
      <input type="text" class="init-row-input" placeholder="e.g. Logo Vector, Raw Footage..." value="${escapeHtml(item.name)}" data-index="${idx}">
      <select class="init-row-select" data-index="${idx}">
        <option value="file_image" ${item.type === 'file_image' ? 'selected' : ''}>Image (PNG, JPG, SVG)</option>
        <option value="file_video" ${item.type === 'file_video' ? 'selected' : ''}>Video (MP4, MOV, Raw)</option>
        <option value="file_audio" ${item.type === 'file_audio' ? 'selected' : ''}>Audio (Music, VO, SFX)</option>
        <option value="file_any" ${item.type === 'file_any' ? 'selected' : ''}>Any File / Document</option>
        <option value="link" ${item.type === 'link' ? 'selected' : ''}>Web Link (Figma, Reference)</option>
      </select>
      <div class="init-drive-target-tag ${isLink ? 'link-type' : ''}">
        ${driveTagText}
      </div>
      <button class="btn-row-delete" type="button" data-index="${idx}" title="Delete requirement">
        <i class="fa-solid fa-trash-can"></i>
      </button>
    `;

    // Input listener
    const input = row.querySelector('.init-row-input');
    input?.addEventListener('input', (e) => {
      item.name = e.target.value;
      const tag = row.querySelector('.init-drive-target-tag');
      if (tag && item.type !== 'link') {
        tag.innerHTML = `<i class="fa-solid fa-folder"></i> /Resource Pack/${escapeHtml(item.name || 'Folder')}`;
      }
    });

    // Select listener
    const select = row.querySelector('.init-row-select');
    select?.addEventListener('change', (e) => {
      item.type = e.target.value;
      renderInitResources();
    });

    // Delete listener
    const delBtn = row.querySelector('.btn-row-delete');
    delBtn?.addEventListener('click', () => {
      state.initResources.splice(idx, 1);
      renderInitResources();
    });

    el.initResourcesList.appendChild(row);
  });
}

function addInitResource(name, type = 'file_any') {
  state.initResources.push({
    id: `req-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    name: name || '',
    type,
  });
  renderInitResources();
}

/**
 * Switches project view mode between 'workspace' and 'deliverables'
 */
function switchProjectTab(tab) {
  state.currentProjectTab = tab;

  if (tab === 'workspace' || tab === 'init') {
    el.tabProjectWorkspace?.classList.add('active');
    el.tabProjectInit?.classList.add('active');
    el.tabProjectDeliverables?.classList.remove('active');
    if (el.projectWorkspaceSection) el.projectWorkspaceSection.style.display = 'flex';
    if (el.projectDeliverablesSection) el.projectDeliverablesSection.style.display = 'none';
    if (el.projectInitializationSection) el.projectInitializationSection.style.display = 'none';
  } else {
    el.tabProjectDeliverables?.classList.add('active');
    el.tabProjectWorkspace?.classList.remove('active');
    el.tabProjectInit?.classList.remove('active');
    if (el.projectDeliverablesSection) el.projectDeliverablesSection.style.display = 'flex';
    if (el.projectWorkspaceSection) el.projectWorkspaceSection.style.display = 'none';
    if (el.projectInitializationSection) el.projectInitializationSection.style.display = 'none';
    if (state.activeSubfolder) {
      loadSubfolderFiles(state.activeSubfolder.id);
    }
  }
}

/**
 * Renders the clean, scannable Workspace Dashboard inside an opened project folder
 */
function renderWorkspaceDashboard(project) {
  if (!project) return;

  // 1. Render Subprojects Hierarchy
  renderSubprojectsHierarchy(project.subprojects || []);

  // 2. Render Brief Summary
  renderWorkspaceBriefSummary(project.brief_config);

  // 3. Render Resources Summary
  renderWorkspaceResourcesSummary(project.resources_config);
}

/**
 * Renders Subprojects Hierarchical Tree / Grid
 */
function renderSubprojectsHierarchy(subprojects) {
  if (!el.subprojectsHierarchyContainer) return;
  el.subprojectsHierarchyContainer.innerHTML = '';

  const count = Array.isArray(subprojects) ? subprojects.length : 0;

  if (count === 0) {
    el.subprojectsHierarchyContainer.style.display = 'none';
    el.projectWorkspaceSection?.classList.add('is-empty');
    return;
  }

  el.subprojectsHierarchyContainer.style.display = 'grid';
  el.projectWorkspaceSection?.classList.remove('is-empty');

  subprojects.forEach((sub) => {
    const card = document.createElement('div');
    card.className = 'subproject-card-item';
    card.innerHTML = `
      <div class="subproject-card-meta">
        <div class="subproject-card-icon">
          <i class="fa-solid fa-folder-tree"></i>
        </div>
        <div>
          <div class="subproject-card-name">${escapeHtml(sub.title)}</div>
          <div class="subproject-card-sub">${escapeHtml(sub.description || 'Deliverable subproject branch')}</div>
        </div>
      </div>
      <div class="subproject-card-right">
        <span class="workspace-status-badge ${sub.status === 'active' ? 'status-badge-active' : 'status-badge-setup'}">
          ${(sub.status || 'SETUP').toUpperCase()}
        </span>
        <i class="fa-solid fa-chevron-right"></i>
      </div>
    `;
    card.addEventListener('click', () => {
      openSubfolderView({
        id: sub.id,
        dbId: sub.id,
        name: sub.title,
        title: sub.title,
        description: sub.description,
        clientId: sub.client_id,
        parentId: sub.parent_id,
        parent_id: sub.parent_id,
        status: sub.status,
        roleType: 'creative',
      }, state.activeClientFolder);
    });
    el.subprojectsHierarchyContainer.appendChild(card);
  });
}

/**
 * Renders the Brief Summary card
 */
function renderWorkspaceBriefSummary(briefConfig) {
  const cfg = briefConfig || {};
  let activeCount = 0;

  if (cfg.overview?.enabled) activeCount++;
  if (cfg.scope?.enabled) activeCount++;
  if (cfg.reviews?.enabled) activeCount++;
  if (cfg.payment?.enabled) activeCount++;
  if (cfg.ownership?.enabled) activeCount++;
  if (cfg.license_liability?.enabled) activeCount++;
  if (cfg.confidentiality?.enabled) activeCount++;
  if (cfg.cancellation?.enabled) activeCount++;
  if (cfg.changes?.enabled) activeCount++;

  if (el.badgeBriefStatus) {
    el.badgeBriefStatus.textContent = activeCount > 0 ? `${activeCount} Active` : 'Opt-In';
  }
}

/**
 * Updates the Resources action trigger status badge
 */
function renderWorkspaceResourcesSummary(resourcesConfig) {
  const cfg = resourcesConfig || {};
  const reqs = Array.isArray(cfg.client_requirements) ? cfg.client_requirements : [];

  if (el.badgeResourcesStatus) {
    el.badgeResourcesStatus.textContent = reqs.length > 0 ? `${reqs.length} Assets` : 'Assets';
  }
}

/* --- Subproject Drawer --- */
function openSubprojectDrawer() {
  if (!state.activeSubfolder) return;
  if (el.subprojectParentDisplayName) {
    el.subprojectParentDisplayName.textContent = state.activeSubfolder.name || 'Main Project';
  }
  if (el.inputSubprojectTitle) el.inputSubprojectTitle.value = '';
  if (el.inputSubprojectDesc) el.inputSubprojectDesc.value = '';
  el.drawerSubprojectOverlay?.classList.add('open');
  if (el.drawerSubprojectOverlay) el.drawerSubprojectOverlay.style.display = 'flex';
  el.inputSubprojectTitle?.focus();
}

function closeSubprojectDrawer() {
  el.drawerSubprojectOverlay?.classList.remove('open');
  setTimeout(() => {
    if (el.drawerSubprojectOverlay && !el.drawerSubprojectOverlay.classList.contains('open')) {
      el.drawerSubprojectOverlay.style.display = 'none';
    }
  }, 250);
}

async function submitCreateSubproject() {
  const title = el.inputSubprojectTitle?.value?.trim();
  const desc = el.inputSubprojectDesc?.value?.trim() || '';
  if (!title) {
    showToast('Subproject title is required.', 'error');
    return;
  }

  const btn = el.btnSubmitSubproject;
  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Creating...';
  }

  try {
    const parentId = await ensureActiveProjectDbId();
    if (!isUuid(parentId)) {
      throw new Error('Could not resolve a valid parent project UUID.');
    }

    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        title,
        parentId,
        description: desc,
      }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.message || `HTTP ${res.status}`);
    }

    const data = await res.json();
    showToast(`Subproject "${title}" created and mirrored in Google Drive!`, 'success');
    closeSubprojectDrawer();

    // Reload active project hierarchy
    if (state.activeSubfolder) {
      await loadProjectInitialization(state.activeSubfolder);
    }
  } catch (err) {
    console.error('[Create Subproject Error]', err);
    showToast(`Failed to create subproject: ${err.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
  }
}

/* --- Brief Drawer --- */
const briefClauseKeys = [
  'overview', 'scope', 'reviews', 'payment', 'ownership',
  'license', 'confidentiality', 'cancellation', 'changes'
];

function openBriefDrawer() {
  const config = state.activeProjectData?.brief_config || {};
  populateBriefDrawer(config);
  el.drawerBriefOverlay?.classList.add('open');
  if (el.drawerBriefOverlay) el.drawerBriefOverlay.style.display = 'flex';
}

function closeBriefDrawer() {
  el.drawerBriefOverlay?.classList.remove('open');
  setTimeout(() => {
    if (el.drawerBriefOverlay && !el.drawerBriefOverlay.classList.contains('open')) {
      el.drawerBriefOverlay.style.display = 'none';
    }
  }, 250);
}

function populateBriefDrawer(config) {
  const cfg = config || {};

  // Overview
  const over = cfg.overview || { enabled: true };
  const toggleOver = document.getElementById('toggle-clause-overview');
  if (toggleOver) toggleOver.checked = !!over.enabled;
  const ovSum = document.getElementById('brief-overview-summary');
  if (ovSum) ovSum.value = over.summary || '';
  const ovDir = document.getElementById('brief-overview-direction');
  if (ovDir) ovDir.value = over.creative_direction || '';
  const ovObj = document.getElementById('brief-overview-objectives');
  if (ovObj) ovObj.value = over.core_objectives || '';

  // Scope
  const scope = cfg.scope || { enabled: true };
  const toggleScope = document.getElementById('toggle-clause-scope');
  if (toggleScope) toggleScope.checked = !!scope.enabled;
  const scCount = document.getElementById('brief-scope-count');
  if (scCount) scCount.value = scope.deliverables_count || '';
  const scRun = document.getElementById('brief-scope-runtime');
  if (scRun) scRun.value = scope.runtime_duration || '';
  const scSize = document.getElementById('brief-scope-size');
  if (scSize) scSize.value = scope.target_file_size || '';
  state.selectedAspectRatio = scope.aspect_ratio || '16:9';
  updateAspectRatioUI(state.selectedAspectRatio, scope.aspect_ratio_custom);
  const scProj = document.getElementById('brief-scope-project-files');
  if (scProj) scProj.checked = !!scope.include_project_files;
  const scNotes = document.getElementById('brief-scope-project-files-notes');
  if (scNotes) scNotes.value = scope.project_files_notes || '';

  // Reviews
  const reviews = cfg.reviews || { enabled: true };
  const toggleRev = document.getElementById('toggle-clause-reviews');
  if (toggleRev) toggleRev.checked = !!reviews.enabled;
  const revCount = document.getElementById('brief-reviews-count');
  if (revCount) revCount.value = reviews.included_rounds || '';
  const revNotes = document.getElementById('brief-reviews-notes');
  if (revNotes) revNotes.value = reviews.additional_round_terms || '';

  // Payment
  const pay = cfg.payment || { enabled: true };
  const togglePay = document.getElementById('toggle-clause-payment');
  if (togglePay) togglePay.checked = !!pay.enabled;
  const payPrice = document.getElementById('brief-payment-pricing');
  if (payPrice) payPrice.value = pay.total_pricing || '';
  const payAdv = document.getElementById('brief-payment-advance');
  if (payAdv) payAdv.value = pay.advance_structure || '';
  const payDue = document.getElementById('brief-payment-due');
  if (payDue) payDue.value = pay.due_dates || '';
  const payInst = document.getElementById('brief-payment-instructions');
  if (payInst) payInst.value = pay.payment_instructions || '';

  // Ownership
  const own = cfg.ownership || { enabled: false };
  const toggleOwn = document.getElementById('toggle-clause-ownership');
  if (toggleOwn) toggleOwn.checked = !!own.enabled;
  const ownTrans = document.getElementById('brief-ownership-transfer');
  if (ownTrans) ownTrans.value = own.ip_transfer_terms || '';
  const ownRight = document.getElementById('brief-ownership-rights');
  if (ownRight) ownRight.value = own.final_asset_rights || '';

  // License & Liability
  const lic = cfg.license_liability || { enabled: false };
  const toggleLic = document.getElementById('toggle-clause-license');
  if (toggleLic) toggleLic.checked = !!lic.enabled;
  const licScope = document.getElementById('brief-license-scope');
  if (licScope) licScope.value = lic.usage_scope || '';
  const licChan = document.getElementById('brief-license-channels');
  if (licChan) licChan.value = lic.distribution_channels || '';
  const licLiab = document.getElementById('brief-license-liability');
  if (licLiab) licLiab.value = lic.liability_limitations || '';

  // Confidentiality
  const conf = cfg.confidentiality || { enabled: false };
  const toggleConf = document.getElementById('toggle-clause-confidentiality');
  if (toggleConf) toggleConf.checked = !!conf.enabled;
  const confTerms = document.getElementById('brief-confidentiality-terms');
  if (confTerms) confTerms.value = conf.nda_terms || '';
  const confEmb = document.getElementById('brief-confidentiality-embargo');
  if (confEmb) confEmb.value = conf.embargo_date || '';

  // Cancellation
  const canc = cfg.cancellation || { enabled: false };
  const toggleCanc = document.getElementById('toggle-clause-cancellation');
  if (toggleCanc) toggleCanc.checked = !!canc.enabled;
  const cancNot = document.getElementById('brief-cancellation-notice');
  if (cancNot) cancNot.value = canc.notice_period || '';
  const cancKill = document.getElementById('brief-cancellation-killfee');
  if (cancKill) cancKill.value = canc.kill_fee_terms || '';

  // Changes
  const chg = cfg.changes || { enabled: false };
  const toggleChg = document.getElementById('toggle-clause-changes');
  if (toggleChg) toggleChg.checked = !!chg.enabled;
  const chgRates = document.getElementById('brief-changes-rates');
  if (chgRates) chgRates.value = chg.out_of_scope_rates || '';
  const chgRest = document.getElementById('brief-changes-restarts');
  if (chgRest) chgRest.value = chg.restart_terms || '';

  // Synchronize all cards display and chip active classes
  syncAllClauseToggles();
}

function syncAllClauseToggles() {
  let activeCount = 0;
  briefClauseKeys.forEach((key) => {
    const checkbox = document.getElementById(`toggle-clause-${key}`);
    const card = document.getElementById(`clause-card-${key}`);
    const body = document.getElementById(`clause-body-${key}`);
    const chip = document.querySelector(`.clause-chip[data-clause="${key}"]`);

    const isEnabled = checkbox ? checkbox.checked : false;
    if (isEnabled) activeCount++;

    if (card) {
      if (isEnabled) card.classList.add('active');
      else card.classList.remove('active');
    }
    if (body) {
      body.style.display = isEnabled ? 'flex' : 'none';
    }
    if (chip) {
      if (isEnabled) chip.classList.add('active');
      else chip.classList.remove('active');
    }
  });

  if (el.briefFooterActiveCount) {
    el.briefFooterActiveCount.textContent = `${activeCount} ${activeCount === 1 ? 'Clause' : 'Clauses'} Active`;
  }
}

function updateAspectRatioUI(selectedRatio, customValue = '') {
  document.querySelectorAll('.aspect-btn').forEach((btn) => {
    if (btn.dataset.ratio === selectedRatio) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }
  });
  const customInput = document.getElementById('brief-scope-aspect-custom');
  if (customInput) {
    if (selectedRatio === 'custom') {
      customInput.style.display = 'block';
      if (customValue) customInput.value = customValue;
    } else {
      customInput.style.display = 'none';
    }
  }
}

function readBriefConfigFromForm() {
  const customAspect = document.getElementById('brief-scope-aspect-custom')?.value?.trim();
  return {
    overview: {
      enabled: document.getElementById('toggle-clause-overview')?.checked || false,
      summary: document.getElementById('brief-overview-summary')?.value?.trim() || '',
      creative_direction: document.getElementById('brief-overview-direction')?.value?.trim() || '',
      core_objectives: document.getElementById('brief-overview-objectives')?.value?.trim() || '',
    },
    scope: {
      enabled: document.getElementById('toggle-clause-scope')?.checked || false,
      deliverables_count: document.getElementById('brief-scope-count')?.value || '',
      runtime_duration: document.getElementById('brief-scope-runtime')?.value?.trim() || '',
      target_file_size: document.getElementById('brief-scope-size')?.value?.trim() || '',
      aspect_ratio: state.selectedAspectRatio || '16:9',
      aspect_ratio_custom: customAspect || '',
      include_project_files: document.getElementById('brief-scope-project-files')?.checked || false,
      project_files_notes: document.getElementById('brief-scope-project-files-notes')?.value?.trim() || '',
    },
    reviews: {
      enabled: document.getElementById('toggle-clause-reviews')?.checked || false,
      included_rounds: document.getElementById('brief-reviews-count')?.value || '',
      additional_round_terms: document.getElementById('brief-reviews-notes')?.value?.trim() || '',
    },
    payment: {
      enabled: document.getElementById('toggle-clause-payment')?.checked || false,
      total_pricing: document.getElementById('brief-payment-pricing')?.value?.trim() || '',
      advance_structure: document.getElementById('brief-payment-advance')?.value?.trim() || '',
      due_dates: document.getElementById('brief-payment-due')?.value?.trim() || '',
      payment_instructions: document.getElementById('brief-payment-instructions')?.value?.trim() || '',
    },
    ownership: {
      enabled: document.getElementById('toggle-clause-ownership')?.checked || false,
      ip_transfer_terms: document.getElementById('brief-ownership-transfer')?.value?.trim() || '',
      final_asset_rights: document.getElementById('brief-ownership-rights')?.value?.trim() || '',
    },
    license_liability: {
      enabled: document.getElementById('toggle-clause-license')?.checked || false,
      usage_scope: document.getElementById('brief-license-scope')?.value?.trim() || '',
      distribution_channels: document.getElementById('brief-license-channels')?.value?.trim() || '',
      liability_limitations: document.getElementById('brief-license-liability')?.value?.trim() || '',
    },
    confidentiality: {
      enabled: document.getElementById('toggle-clause-confidentiality')?.checked || false,
      nda_terms: document.getElementById('brief-confidentiality-terms')?.value?.trim() || '',
      embargo_date: document.getElementById('brief-confidentiality-embargo')?.value?.trim() || '',
    },
    cancellation: {
      enabled: document.getElementById('toggle-clause-cancellation')?.checked || false,
      notice_period: document.getElementById('brief-cancellation-notice')?.value?.trim() || '',
      kill_fee_terms: document.getElementById('brief-cancellation-killfee')?.value?.trim() || '',
    },
    changes: {
      enabled: document.getElementById('toggle-clause-changes')?.checked || false,
      out_of_scope_rates: document.getElementById('brief-changes-rates')?.value?.trim() || '',
      restart_terms: document.getElementById('brief-changes-restarts')?.value?.trim() || '',
    },
  };
}

async function saveBriefConfig() {
  if (!state.activeSubfolder) return;
  const config = readBriefConfigFromForm();

  const btn = el.btnSaveBrief;
  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
  }

  try {
    const projectId = await ensureActiveProjectDbId();
    if (!isUuid(projectId)) {
      throw new Error('Could not resolve a valid project UUID.');
    }

    const res = await fetch(`/api/projects/${projectId}/brief`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ brief_config: config }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.message || `HTTP ${res.status}`);
    }

    const data = await res.json();
    if (!state.activeProjectData) {
      state.activeProjectData = { ...state.activeSubfolder, id: projectId };
    }
    state.activeProjectData.brief_config = config;
    renderWorkspaceBriefSummary(config);
    showToast('Brief configuration saved and synced to Google Drive!', 'success');
    closeBriefDrawer();
  } catch (err) {
    console.error('[Save Brief Error]', err);
    showToast(`Failed to save brief: ${err.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
  }
}

/* --- Contract Printing Feature --- */
function openContractPrintModal() {
  const config = el.drawerBriefOverlay?.classList.contains('open')
    ? readBriefConfigFromForm()
    : (state.activeProjectData?.brief_config || {});

  const project = state.activeProjectData || state.activeSubfolder || {
    title: 'Project',
  };

  const parent = project.parent || null;
  const client = project.client || {
    name: state.activeClientFolder?.name || 'Client',
    company: state.activeClientFolder?.name || 'Client Organization',
  };
  const creative = project.creative || {
    name: state.user?.displayName || state.user?.display_name || state.user?.name || 'Creative Studio Lead',
    email: state.user?.email || 'creative@cit.local',
  };

  const html = compileContractDocument(project, parent, client, creative, config);
  if (el.contractPaper) {
    el.contractPaper.innerHTML = html;
  }

  el.contractPrintModal?.classList.add('active');
  if (el.contractPrintModal) el.contractPrintModal.style.display = '';
}

function closeContractPrintModal() {
  el.contractPrintModal?.classList.remove('active');
  if (el.contractPrintModal) el.contractPrintModal.style.display = '';
}

function compileContractDocument(project, parent, client, creative, config) {
  const dateStr = new Date().toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const projectTitle = project?.title || project?.name || state.activeSubfolder?.title || state.activeSubfolder?.name || 'Untitled Project';
  const parentTitle = parent ? (parent.title || parent.name || 'Parent Project') : '';
  const projectHierarchy = parent
    ? `${escapeHtml(parentTitle)} / ${escapeHtml(projectTitle)}`
    : escapeHtml(projectTitle);

  let sectionsHtml = '';
  let sectionIndex = 1;

  // Clause 1: Brief Overview
  if (config.overview?.enabled) {
    const o = config.overview;
    sectionsHtml += `
      <section class="contract-section">
        <h4 class="contract-section-heading">${sectionIndex++}.0 Project Overview & Objectives</h4>
        ${o.summary ? `<p class="contract-clause-text"><strong>Project Summary:</strong> ${escapeHtml(o.summary)}</p>` : ''}
        ${o.creative_direction ? `<p class="contract-clause-text"><strong>Creative Direction:</strong> ${escapeHtml(o.creative_direction)}</p>` : ''}
        ${o.core_objectives ? `<p class="contract-clause-text"><strong>Key Deliverable Objectives:</strong> ${escapeHtml(o.core_objectives)}</p>` : ''}
      </section>
    `;
  }

  // Clause 2: Scope of Work
  if (config.scope?.enabled) {
    const s = config.scope;
    const aspect = s.aspect_ratio === 'custom' ? s.aspect_ratio_custom : s.aspect_ratio;
    sectionsHtml += `
      <section class="contract-section">
        <h4 class="contract-section-heading">${sectionIndex++}.0 Scope of Work & Deliverable Specifications</h4>
        <ul class="contract-clause-bullets">
          ${s.deliverables_count ? `<li><strong>Total Deliverables:</strong> ${escapeHtml(s.deliverables_count)} completed cuts/assets</li>` : ''}
          ${s.runtime_duration ? `<li><strong>Target Runtime / Duration:</strong> ${escapeHtml(s.runtime_duration)}</li>` : ''}
          ${s.target_file_size ? `<li><strong>Target File Size:</strong> ${escapeHtml(s.target_file_size)}</li>` : ''}
          ${aspect ? `<li><strong>Framing & Dimensions:</strong> ${escapeHtml(aspect)} aspect ratio</li>` : ''}
          <li><strong>Source Project Files (.aep / .drp):</strong> ${s.include_project_files ? 'Included upon final delivery and invoice settlement.' : 'Not included. Final delivery comprises high-resolution rendered master deliverables only.'}</li>
          ${s.project_files_notes ? `<li><strong>Source File Conditions:</strong> ${escapeHtml(s.project_files_notes)}</li>` : ''}
        </ul>
      </section>
    `;
  }

  // Clause 3: Review Rounds
  if (config.reviews?.enabled) {
    const r = config.reviews;
    sectionsHtml += `
      <section class="contract-section">
        <h4 class="contract-section-heading">${sectionIndex++}.0 Revision & Review Protocol</h4>
        <p class="contract-clause-text">
          Creative provides <strong>${escapeHtml(r.included_rounds || '2')} included round(s) of consolidated client feedback</strong>. All revision requests must be submitted through the designated iteration portal within five (5) business days of cut delivery.
        </p>
        ${r.additional_round_terms ? `<p class="contract-clause-text"><strong>Additional Revisions:</strong> ${escapeHtml(r.additional_round_terms)}</p>` : ''}
      </section>
    `;
  }

  // Clause 4: Payment Terms
  if (config.payment?.enabled) {
    const p = config.payment;
    sectionsHtml += `
      <section class="contract-section">
        <h4 class="contract-section-heading">${sectionIndex++}.0 Compensation & Payment Milestones</h4>
        <ul class="contract-clause-bullets">
          ${p.total_pricing ? `<li><strong>Contract Fee:</strong> ${escapeHtml(p.total_pricing)}</li>` : ''}
          ${p.advance_structure ? `<li><strong>Payment Schedule:</strong> ${escapeHtml(p.advance_structure)}</li>` : ''}
          ${p.due_dates ? `<li><strong>Invoice Due Date:</strong> ${escapeHtml(p.due_dates)}</li>` : ''}
          ${p.payment_instructions ? `<li><strong>Payment Instructions:</strong> ${escapeHtml(p.payment_instructions)}</li>` : ''}
        </ul>
      </section>
    `;
  }

  // Clause 5: Ownership
  if (config.ownership?.enabled) {
    const o = config.ownership;
    sectionsHtml += `
      <section class="contract-section">
        <h4 class="contract-section-heading">${sectionIndex++}.0 Intellectual Property & Asset Ownership</h4>
        <p class="contract-clause-text">
          ${escapeHtml(o.ip_transfer_terms || 'Upon full and final payment of all fees due hereunder, Creative assigns to Client all right, title, and interest in and to the final rendered deliverables.')}
        </p>
        ${o.final_asset_rights ? `<p class="contract-clause-text"><strong>Reservation of Rights:</strong> ${escapeHtml(o.final_asset_rights)}</p>` : ''}
      </section>
    `;
  }

  // Clause 6: License & Liability
  if (config.license_liability?.enabled) {
    const l = config.license_liability;
    sectionsHtml += `
      <section class="contract-section">
        <h4 class="contract-section-heading">${sectionIndex++}.0 License Scope & Limitation of Liability</h4>
        ${l.usage_scope ? `<p class="contract-clause-text"><strong>Grant of License / Usage Scope:</strong> ${escapeHtml(l.usage_scope)}</p>` : ''}
        ${l.distribution_channels ? `<p class="contract-clause-text"><strong>Authorized Channels:</strong> ${escapeHtml(l.distribution_channels)}</p>` : ''}
        ${l.liability_limitations ? `<p class="contract-clause-text"><strong>Liability Limitation:</strong> ${escapeHtml(l.liability_limitations)}</p>` : ''}
      </section>
    `;
  }

  // Clause 7: Confidentiality
  if (config.confidentiality?.enabled) {
    const c = config.confidentiality;
    sectionsHtml += `
      <section class="contract-section">
        <h4 class="contract-section-heading">${sectionIndex++}.0 Confidentiality & Non-Disclosure</h4>
        <p class="contract-clause-text">
          ${escapeHtml(c.nda_terms || 'Each party agrees to hold all proprietary materials, footage, assets, and unreleased creative works in strict confidence.')}
        </p>
        ${c.embargo_date ? `<p class="contract-clause-text"><strong>Public Release / Embargo Date:</strong> ${escapeHtml(c.embargo_date)}</p>` : ''}
      </section>
    `;
  }

  // Clause 8: Cancellation
  if (config.cancellation?.enabled) {
    const c = config.cancellation;
    sectionsHtml += `
      <section class="contract-section">
        <h4 class="contract-section-heading">${sectionIndex++}.0 Cancellation & Kill-Fee Terms</h4>
        ${c.notice_period ? `<p class="contract-clause-text"><strong>Termination Notice:</strong> ${escapeHtml(c.notice_period)}</p>` : ''}
        ${c.kill_fee_terms ? `<p class="contract-clause-text"><strong>Kill-Fee Provisions:</strong> ${escapeHtml(c.kill_fee_terms)}</p>` : ''}
      </section>
    `;
  }

  // Clause 9: Changes
  if (config.changes?.enabled) {
    const ch = config.changes;
    sectionsHtml += `
      <section class="contract-section">
        <h4 class="contract-section-heading">${sectionIndex++}.0 Change Orders & Direction Restarts</h4>
        ${ch.out_of_scope_rates ? `<p class="contract-clause-text"><strong>Out-of-Scope Modifications:</strong> ${escapeHtml(ch.out_of_scope_rates)}</p>` : ''}
        ${ch.restart_terms ? `<p class="contract-clause-text"><strong>Direction Restarts:</strong> ${escapeHtml(ch.restart_terms)}</p>` : ''}
      </section>
    `;
  }

  if (!sectionsHtml) {
    sectionsHtml = `
      <p style="color: #64748b; font-style: italic; padding: 2rem 0; text-align: center;">
        No specific brief clauses were toggled on. Default statutory commercial terms apply.
      </p>
    `;
  }

  return `
    <header class="contract-doc-header">
      <div class="contract-doc-kicker">Client Iteration Tracker (CIT) • Creative Services</div>
      <h1 class="contract-doc-title">Creative Services & Deliverables Agreement</h1>
    </header>

    <table class="contract-meta-table">
      <tbody>
        <tr>
          <td class="contract-meta-label">Project Title:</td>
          <td class="contract-meta-val">${projectHierarchy}</td>
        </tr>
        <tr>
          <td class="contract-meta-label">Execution Date:</td>
          <td class="contract-meta-val">${dateStr}</td>
        </tr>
        <tr>
          <td class="contract-meta-label">Creative Provider:</td>
          <td class="contract-meta-val">${escapeHtml(creative.name || 'Creative Studio')} &lt;${escapeHtml(creative.email || '')}&gt;</td>
        </tr>
        <tr>
          <td class="contract-meta-label">Client / Organization:</td>
          <td class="contract-meta-val">${escapeHtml(client.company || client.name || 'Client')}</td>
        </tr>
      </tbody>
    </table>

    <div class="contract-body">
      ${sectionsHtml}
    </div>

    <div class="contract-signature-block">
      <div class="signature-col">
        <div class="signature-role-title">For Creative Studio:</div>
        <div class="signature-line"></div>
        <div class="signature-name">${escapeHtml(creative.name || 'Creative Lead')}</div>
        <div class="signature-date">Date: ________________________</div>
      </div>
      <div class="signature-col">
        <div class="signature-role-title">For Client:</div>
        <div class="signature-line"></div>
        <div class="signature-name">${escapeHtml(client.name || 'Authorized Client Representative')}</div>
        <div class="signature-date">Date: ________________________</div>
      </div>
    </div>
  `;
}

/* --- Resources Drawer --- */
function openResourcesDrawer() {
  const config = state.activeProjectData?.resources_config || {};
  populateResourcesDrawer(config);
  el.drawerResourcesOverlay?.classList.add('open');
  if (el.drawerResourcesOverlay) el.drawerResourcesOverlay.style.display = 'flex';
}

function closeResourcesDrawer() {
  el.drawerResourcesOverlay?.classList.remove('open');
  setTimeout(() => {
    if (el.drawerResourcesOverlay && !el.drawerResourcesOverlay.classList.contains('open')) {
      el.drawerResourcesOverlay.style.display = 'none';
    }
  }, 250);
}

function populateResourcesDrawer(config) {
  const cfg = config || {};

  // 1. References
  const ref = cfg.references || {};
  const fmt = ref.format || {};
  const resFmt = document.getElementById('res-format-res');
  if (resFmt) resFmt.value = fmt.resolution || '';
  const fpsFmt = document.getElementById('res-format-fps');
  if (fpsFmt) fpsFmt.value = fmt.frame_rate || '';
  const codecFmt = document.getElementById('res-format-codec');
  if (codecFmt) codecFmt.value = fmt.codec || '';
  const nameFmt = document.getElementById('res-format-naming');
  if (nameFmt) nameFmt.value = fmt.naming_convention || '';

  state.referenceLinks = Array.isArray(ref.links) ? [...ref.links] : [
    { title: 'Project Moodboard', url: '' }
  ];
  renderReferenceLinks();

  // 2. Client Requirements
  state.clientRequirements = Array.isArray(cfg.client_requirements) ? [...cfg.client_requirements] : [
    { id: 'req-1', title: 'Brand Logo Vector', category: 'files', is_mandatory: true },
    { id: 'req-2', title: 'Brand Fonts', category: 'typography', typography_mode: 'name', font_names: '', is_mandatory: false },
    { id: 'req-3', title: 'Brand Guidelines', category: 'guidelines', guidelines_text: '', is_mandatory: false },
  ];
  renderClientRequirements();

  // 3. Raw Content
  const raw = cfg.raw_content || { mode: 'external' };
  setRawContentMode(raw.mode || 'external', raw.external_url || '');

  // Default to Tab A
  switchResourcesTab('references');
}

function switchResourcesTab(tab) {
  const tabs = ['references', 'requirements', 'raw'];
  tabs.forEach((t) => {
    const btn = document.getElementById(`tab-res-${t}`);
    const pane = document.getElementById(`pane-res-${t}`);
    if (t === tab) {
      btn?.classList.add('active');
      if (pane) pane.style.display = 'flex';
    } else {
      btn?.classList.remove('active');
      if (pane) pane.style.display = 'none';
    }
  });
}

function renderReferenceLinks() {
  const list = document.getElementById('res-links-list');
  if (!list) return;
  list.innerHTML = '';

  state.referenceLinks.forEach((link, idx) => {
    const row = document.createElement('div');
    row.className = 'drawer-field-row ref-link-row';
    row.innerHTML = `
      <input type="text" class="drawer-input ref-link-title" value="${escapeHtml(link.title || '')}" placeholder="Title (e.g. Moodboard)" style="flex: 1;">
      <input type="url" class="drawer-input ref-link-url" value="${escapeHtml(link.url || '')}" placeholder="https://..." style="flex: 2;">
      <button class="btn-row-delete btn-delete-ref-link" type="button" data-index="${idx}" title="Delete link">
        <i class="fa-solid fa-trash-can"></i>
      </button>
    `;

    row.querySelector('.ref-link-title')?.addEventListener('input', (e) => {
      link.title = e.target.value;
    });
    row.querySelector('.ref-link-url')?.addEventListener('input', (e) => {
      link.url = e.target.value;
    });
    row.querySelector('.btn-delete-ref-link')?.addEventListener('click', () => {
      state.referenceLinks.splice(idx, 1);
      renderReferenceLinks();
    });

    list.appendChild(row);
  });
}

function renderClientRequirements() {
  const stack = document.getElementById('client-reqs-stack');
  if (!stack) return;
  stack.innerHTML = '';

  state.clientRequirements.forEach((req, idx) => {
    const card = document.createElement('div');
    card.className = 'client-req-card';

    const isMandatory = !!req.is_mandatory;
    const badgeClass = isMandatory ? 'req-badge-mandatory' : 'req-badge-optional';
    const badgeText = isMandatory ? 'Mandatory' : 'Optional';

    let categoryFields = '';
    if (req.category === 'typography') {
      const mode = req.typography_mode || 'name';
      categoryFields = `
        <div class="typo-mode-wrap">
          <div class="typo-mode-btns">
            <button type="button" class="aspect-btn typo-mode-btn ${mode === 'name' ? 'active' : ''}" data-mode="name">Mention Font Name(s)</button>
            <button type="button" class="aspect-btn typo-mode-btn ${mode === 'files' ? 'active' : ''}" data-mode="files">Upload Font Files (.ttf, .otf)</button>
          </div>
          ${mode === 'name' ? `
            <input type="text" class="drawer-input req-typo-names" value="${escapeHtml(req.font_names || '')}" placeholder="e.g. Neue Haas Grotesk, Monument Extended">
          ` : `
            <div class="typo-upload-hint">
              <i class="fa-solid fa-file-arrow-up"></i> Client attaches font files (.ttf, .otf, .woff2) via upload portal
            </div>
          `}
        </div>
      `;
    } else if (req.category === 'guidelines') {
      categoryFields = `
        <div class="req-field-stack">
          <input type="text" class="drawer-input req-guide-colors" value="${escapeHtml(req.color_codes || '')}" placeholder="Color Codes (e.g. #0b0b0b, #ffffff)">
          <textarea class="drawer-textarea req-guide-text" rows="2" placeholder="Brand style guidelines or caption rules...">${escapeHtml(req.guidelines_text || '')}</textarea>
        </div>
      `;
    } else if (req.category === 'links') {
      categoryFields = `
        <input type="url" class="drawer-input req-link-url" value="${escapeHtml(req.external_url || '')}" placeholder="Shared asset folder URL (e.g. Figma or Google Drive link)">
      `;
    } else {
      categoryFields = `
        <div class="req-auto-note">
          <i class="fa-solid fa-cloud-arrow-up"></i>
          <span>Auto-provisions Drive upload folder in project Resource Pack</span>
        </div>
      `;
    }

    card.innerHTML = `
      <div class="client-req-header-row">
        <div class="client-req-left">
          <select class="drawer-select req-category-select">
            <option value="files" ${req.category === 'files' ? 'selected' : ''}>Files (Logo/Asset)</option>
            <option value="typography" ${req.category === 'typography' ? 'selected' : ''}>Typography</option>
            <option value="guidelines" ${req.category === 'guidelines' ? 'selected' : ''}>Guidelines</option>
            <option value="links" ${req.category === 'links' ? 'selected' : ''}>Shared Link</option>
          </select>
          <input type="text" class="drawer-input req-title-input" value="${escapeHtml(req.title || '')}" placeholder="Requirement name...">
        </div>
        <div class="client-req-right">
          <span class="req-badge-toggle ${badgeClass}" title="Click to toggle Mandatory vs Optional">
            ${badgeText}
          </span>
          <button class="btn-row-delete btn-delete-client-req" type="button" title="Delete requirement">
            <i class="fa-solid fa-trash-can"></i>
          </button>
        </div>
      </div>
      ${categoryFields}
    `;

    // Listeners
    card.querySelector('.req-title-input')?.addEventListener('input', (e) => {
      req.title = e.target.value;
    });

    card.querySelector('.req-category-select')?.addEventListener('change', (e) => {
      req.category = e.target.value;
      renderClientRequirements();
    });

    card.querySelector('.req-badge-toggle')?.addEventListener('click', () => {
      req.is_mandatory = !req.is_mandatory;
      renderClientRequirements();
    });

    card.querySelectorAll('.typo-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        req.typography_mode = btn.dataset.mode;
        renderClientRequirements();
      });
    });

    card.querySelector('.req-typo-names')?.addEventListener('input', (e) => {
      req.font_names = e.target.value;
    });

    card.querySelector('.req-guide-colors')?.addEventListener('input', (e) => {
      req.color_codes = e.target.value;
    });

    card.querySelector('.req-guide-text')?.addEventListener('input', (e) => {
      req.guidelines_text = e.target.value;
    });

    card.querySelector('.req-link-url')?.addEventListener('input', (e) => {
      req.external_url = e.target.value;
    });

    card.querySelector('.btn-delete-client-req')?.addEventListener('click', () => {
      state.clientRequirements.splice(idx, 1);
      renderClientRequirements();
    });

    stack.appendChild(card);
  });
}

function setRawContentMode(mode, url = '') {
  state.rawContentMode = mode;
  const cardExternal = document.getElementById('mode-card-external');
  const cardStorage = document.getElementById('mode-card-storage');
  const radioExternal = document.getElementById('raw-mode-external');
  const radioStorage = document.getElementById('raw-mode-storage');
  const groupExternal = document.getElementById('group-raw-external');
  const groupStorage = document.getElementById('group-raw-storage');
  const urlInput = document.getElementById('res-raw-external-url');

  if (urlInput && url) urlInput.value = url;

  if (mode === 'external') {
    cardExternal?.classList.add('active');
    cardStorage?.classList.remove('active');
    if (radioExternal) radioExternal.checked = true;
    if (groupExternal) groupExternal.style.display = 'flex';
    if (groupStorage) groupStorage.style.display = 'none';
  } else {
    cardStorage?.classList.add('active');
    cardExternal?.classList.remove('active');
    if (radioStorage) radioStorage.checked = true;
    if (groupExternal) groupExternal.style.display = 'none';
    if (groupStorage) groupStorage.style.display = 'flex';
  }
}

function readResourcesConfigFromForm() {
  const externalUrl = document.getElementById('res-raw-external-url')?.value?.trim() || '';
  return {
    references: {
      brief_anchor: 'brief-section',
      format: {
        resolution: document.getElementById('res-format-res')?.value?.trim() || '',
        frame_rate: document.getElementById('res-format-fps')?.value?.trim() || '',
        codec: document.getElementById('res-format-codec')?.value?.trim() || '',
        naming_convention: document.getElementById('res-format-naming')?.value?.trim() || '',
      },
      links: state.referenceLinks.filter((l) => l.title || l.url),
    },
    client_requirements: state.clientRequirements.filter((r) => r.title && r.title.trim().length > 0),
    raw_content: {
      mode: state.rawContentMode || 'external',
      external_url: externalUrl,
    },
  };
}

async function saveResourcesConfig() {
  if (!state.activeSubfolder) return;
  const config = readResourcesConfigFromForm();

  const btn = el.btnSaveResources;
  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
  }

  try {
    const projectId = await ensureActiveProjectDbId();
    if (!isUuid(projectId)) {
      throw new Error('Could not resolve a valid project UUID.');
    }

    const res = await fetch(`/api/projects/${projectId}/resources`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ resources_config: config }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.message || `HTTP ${res.status}`);
    }

    const data = await res.json();
    if (!state.activeProjectData) {
      state.activeProjectData = { ...state.activeSubfolder, id: projectId };
    }
    state.activeProjectData.resources_config = config;
    renderWorkspaceResourcesSummary(config);
    showToast('Resources configuration saved and Drive folders synchronized!', 'success');
    closeResourcesDrawer();
  } catch (err) {
    console.error('[Save Resources Error]', err);
    showToast(`Failed to save resources: ${err.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
  }
}

/**
 * Initializes the Project Initialization view & Workspace Dashboard for the given project folder
 */
async function loadProjectInitialization(folder) {
  if (!folder) return;

  // Show tabs in header
  if (el.projectViewModeTabs) {
    el.projectViewModeTabs.style.display = 'inline-flex';
  }

  // Update status badge if present
  if (el.initStatStatusBadge) {
    el.initStatStatusBadge.textContent = (folder.status || 'SETUP').toUpperCase();
  }

  // Fetch project from DB if ID is a UUID
  let dbProject = null;
  const projId = getProjectDbId(folder);
  if (projId) {
    try {
      const res = await fetch(`/api/projects/${projId}`, { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        dbProject = data.project;
      }
    } catch (e) {
      // Offline or error
    }
  }

  // Cache full project data in state
  state.activeProjectData = dbProject || folder;

  // Handle parent project breadcrumb if this is a nested subproject
  if (dbProject && dbProject.parent) {
    if (el.breadcrumbParentBtn) {
      el.breadcrumbParentBtn.style.display = 'inline-flex';
      if (el.breadcrumbParentName) {
        el.breadcrumbParentName.textContent = dbProject.parent.title;
      }
      el.breadcrumbParentBtn.onclick = () => {
        openSubfolderView({
          id: dbProject.parent.id,
          dbId: dbProject.parent.id,
          name: dbProject.parent.title,
          roleType: 'creative',
          clientId: dbProject.client_id,
        }, state.activeClientFolder);
      };
    }
    if (el.breadcrumbSep3) el.breadcrumbSep3.style.display = 'inline-flex';
    if (el.subfolderPath) {
      const clientName = state.activeClientFolder?.name || 'Client';
      el.subfolderPath.textContent = `Smart File Portal / ${clientName} / ${dbProject.parent.title} / ${folder.name || folder.title}`;
    }
  } else {
    if (el.breadcrumbParentBtn) el.breadcrumbParentBtn.style.display = 'none';
    if (el.breadcrumbSep3) el.breadcrumbSep3.style.display = 'none';
  }

  // Show primary action bar inside project folder
  if (el.projectPrimaryActionBar) {
    el.projectPrimaryActionBar.style.display = 'flex';
  }

  // Render the modular workspace dashboard
  renderWorkspaceDashboard(dbProject || folder);

  // Load existing subfolders for backward compatibility with legacy requirements builder
  if (dbProject && Array.isArray(dbProject.subfolders) && dbProject.subfolders.length > 0) {
    state.initSubfolders = dbProject.subfolders.map((s) => ({ id: s.id, title: s.title }));
  } else if (!state.initSubfolders || state.initSubfolders.length === 0) {
    state.initSubfolders = [];
  }
  renderInitSubfolders();

  // Load existing legacy requirements if any
  if (dbProject && Array.isArray(dbProject.requirements) && dbProject.requirements.length > 0) {
    const firstReq = dbProject.requirements[0];
    if (el.initBriefText) el.initBriefText.value = firstReq.brief_text || '';
    if (el.initContractTerms) el.initContractTerms.value = firstReq.contract_terms || '';
    if (Array.isArray(firstReq.resources) && firstReq.resources.length > 0) {
      state.initResources = firstReq.resources.map((r) => ({
        id: r.id,
        name: r.item_name,
        type: r.expected_type,
      }));
    }
  } else {
    if (state.initResources.length === 0) {
      state.initResources = [
        { id: 'req-1', name: 'Brand Logo Vector', type: 'file_image' },
        { id: 'req-2', name: 'Raw Footage & B-Roll', type: 'file_video' },
        { id: 'req-3', name: 'Background Music & VO', type: 'file_audio' },
      ];
    }
  }
  renderInitResources();

  // Switch to workspace view mode by default
  switchProjectTab('workspace');
}

/**
 * Submits the Project Initialization Setup to backend POST /api/projects/:id/requirements
 */
async function submitProjectSetup() {
  if (!state.activeSubfolder) {
    showToast('No active project found.', 'error');
    return;
  }

  const briefText = el.initBriefText?.value?.trim() || '';
  const contractTerms = el.initContractTerms?.value?.trim() || '';
  const subfolderScope = el.initRequirementScope?.value || null;

  // Filter valid resources
  const validResources = state.initResources
    .filter((r) => r.name && r.name.trim().length > 0)
    .map((r) => ({
      item_name: r.name.trim(),
      expected_type: r.type || 'file_any',
    }));

  if (!briefText && validResources.length === 0) {
    showToast('Please enter a brief or at least one resource requirement.', 'error');
    return;
  }

  const btn = el.btnSubmitSetup;
  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span>Scaffolding Drive Folders...</span>';
  }

  try {
    const projectId = await ensureActiveProjectDbId();
    if (!isUuid(projectId)) {
      throw new Error('Could not resolve a valid project UUID.');
    }

    // 1. First scaffold any subfolders that haven't been created in DB/Drive yet
    for (const sub of state.initSubfolders) {
      if (!sub.id) {
        try {
          const subRes = await fetch(`/api/projects/${projectId}/subfolders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ title: sub.title }),
          });
          if (subRes.ok) {
            const subData = await subRes.json();
            sub.id = subData.subfolder.id;
          }
        } catch (subErr) {
          console.warn('[Subfolder Scaffolding Notice]', subErr);
        }
      }
    }

    // 2. Submit requirements & generate Drive Resource Pack folders
    const reqRes = await fetch(`/api/projects/${projectId}/requirements`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        brief_text: briefText,
        contract_terms: contractTerms,
        subfolder_id: isUuid(subfolderScope) ? subfolderScope : null,
        resources: validResources,
      }),
    });

    if (!reqRes.ok) {
      const errData = await reqRes.json().catch(() => ({}));
      throw new Error(errData.message || `HTTP ${reqRes.status}`);
    }

    // 3. Update project status in state
    state.activeSubfolder.status = 'active';
    if (el.initStatStatusBadge) {
      el.initStatStatusBadge.textContent = 'ACTIVE';
      el.initStatStatusBadge.style.color = '#4ade80';
    }

    showToast('Project initialized! Google Drive Resource Pack folders generated.', 'success');

    // 4. Switch to deliverables tab
    switchProjectTab('deliverables');

    // 5. Load project files
    await loadSubfolderFiles(state.activeSubfolder.id);
  } catch (err) {
    console.error('[Submit Setup Error]', err);
    showToast(`Failed to initialize project: ${err.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
  }
}

/**
 * Opens a subfolder as the whole main section with Windows File Explorer style breadcrumbs
 * @param {Object} folder - The folder to open (Client or Project)
 * @param {Object} [parentClientFolder=null] - The parent Client folder if opening a project inside a client
 * @param {boolean} [pushHistory=true] - Whether to push a browser history state
 */
async function openSubfolderView(folder, parentClientFolder = null, pushHistory = true) {
  state.activeSubfolder = folder;

  // 1. Swap main views: hide root grid and show full-section folder explorer
  if (el.projectsRootView) el.projectsRootView.style.display = 'none';
  if (el.projectsFolderView) el.projectsFolderView.style.display = 'flex';
  if (el.dashboardMainView) el.dashboardMainView.style.display = 'none';
  if (el.projectsMainView) el.projectsMainView.style.display = 'flex';
  if (el.sidebarNavDashboard) el.sidebarNavDashboard.classList.remove('active');
  if (el.sidebarNavProjects) el.sidebarNavProjects.classList.add('active');

  const isClient = folder.roleType === 'client' || (!parentClientFolder && !folder.clientId);
  const folderName = folder.name || 'Folder';

  // 2. Setup context & breadcrumbs
  if (isClient) {
    state.activeClientFolder = folder;
    folder.roleType = 'client';

    if (pushHistory) {
      history.pushState({
        view: 'client',
        folderId: folder.id,
        folderName: folder.name,
        roleType: 'client'
      }, '', `#projects/${encodeURIComponent(folder.name || folder.id)}`);
    }

    // Breadcrumb: Projects > [Client Name]
    if (el.breadcrumbClientBtn) el.breadcrumbClientBtn.style.display = 'none';
    if (el.breadcrumbSep2) el.breadcrumbSep2.style.display = 'none';
    if (el.breadcrumbFolderName) el.breadcrumbFolderName.textContent = folderName;
    if (el.breadcrumbRoleDot) {
      el.breadcrumbRoleDot.className = 'breadcrumb-dot legend-dot-client';
    }

    // Header metadata
    if (el.subfolderTitle) el.subfolderTitle.textContent = folderName;
    if (el.subfolderPath) el.subfolderPath.textContent = `Smart File Portal / ${folderName}`;
    if (el.subfolderUploadTargetName) el.subfolderUploadTargetName.textContent = folderName;
    if (el.subfolderDesc) {
      el.subfolderDesc.textContent = folder.description || 'Client workspace deliverables & project folders';
    }
    if (el.subfolderRoleTag) {
      el.subfolderRoleTag.className = 'subfolder-role-tag client-tag';
      el.subfolderRoleTag.textContent = 'Client';
    }

    // Show "+ New Project" action button in address bar
    if (el.btnFolderNewProject) el.btnFolderNewProject.style.display = 'inline-flex';

    // Hide Project Action Bar, Workspace, Initialization, and Deliverables tabs
    if (el.projectPrimaryActionBar) el.projectPrimaryActionBar.style.display = 'none';
    if (el.projectWorkspaceSection) el.projectWorkspaceSection.style.display = 'none';
    if (el.projectViewModeTabs) el.projectViewModeTabs.style.display = 'none';
    if (el.projectInitializationSection) el.projectInitializationSection.style.display = 'none';
    if (el.projectDeliverablesSection) el.projectDeliverablesSection.style.display = 'none';
    if (el.breadcrumbParentBtn) el.breadcrumbParentBtn.style.display = 'none';
    if (el.breadcrumbSep3) el.breadcrumbSep3.style.display = 'none';

    // Show Client Projects Section
    if (el.clientProjectsSection) el.clientProjectsSection.style.display = 'flex';

    // Render projects inside this client
    await renderClientProjects(folder);

  } else {
    // Project folder
    folder.roleType = 'creative';
    if (parentClientFolder) {
      state.activeClientFolder = parentClientFolder;
    } else if (folder.clientId) {
      state.activeClientFolder = state.subfolders.find((c) => c.id === folder.clientId) || { id: folder.clientId, name: folder.clientName || 'Client' };
    }

    if (pushHistory) {
      const parentName = state.activeClientFolder?.name || 'client';
      history.pushState({
        view: 'project',
        folderId: folder.id,
        folderName: folder.name,
        roleType: 'creative',
        parentClientId: state.activeClientFolder?.id,
        parentClientName: state.activeClientFolder?.name
      }, '', `#projects/${encodeURIComponent(parentName)}/${encodeURIComponent(folder.name || folder.id)}`);
    }

    // If this project is inside a client folder:
    if (state.activeClientFolder) {
      // Breadcrumb: Projects > [Client Name] > [Project Name]
      if (el.breadcrumbClientBtn) {
        el.breadcrumbClientBtn.style.display = 'inline-flex';
        if (el.breadcrumbClientName) {
          el.breadcrumbClientName.textContent = state.activeClientFolder.name || 'Client';
        }
      }
      if (el.breadcrumbSep2) el.breadcrumbSep2.style.display = 'inline-flex';
      if (el.breadcrumbFolderName) el.breadcrumbFolderName.textContent = folderName;
      if (el.breadcrumbRoleDot) {
        el.breadcrumbRoleDot.className = 'breadcrumb-dot legend-dot-creative';
      }

      if (el.subfolderTitle) el.subfolderTitle.textContent = folderName;
      if (el.subfolderPath) {
        el.subfolderPath.textContent = `Smart File Portal / ${state.activeClientFolder.name || 'Client'} / ${folderName}`;
      }
    } else {
      if (el.breadcrumbClientBtn) el.breadcrumbClientBtn.style.display = 'none';
      if (el.breadcrumbSep2) el.breadcrumbSep2.style.display = 'none';
      if (el.breadcrumbFolderName) el.breadcrumbFolderName.textContent = folderName;
      if (el.breadcrumbRoleDot) {
        el.breadcrumbRoleDot.className = 'breadcrumb-dot legend-dot-creative';
      }
      if (el.subfolderTitle) el.subfolderTitle.textContent = folderName;
      if (el.subfolderPath) el.subfolderPath.textContent = `Smart File Portal / ${folderName}`;
    }

    if (el.subfolderUploadTargetName) el.subfolderUploadTargetName.textContent = folderName;
    if (el.subfolderDesc) {
      el.subfolderDesc.textContent = folder.description || 'Project deliverables, video cuts & media assets';
    }
    if (el.subfolderRoleTag) {
      el.subfolderRoleTag.className = 'subfolder-role-tag creative-tag';
      el.subfolderRoleTag.textContent = 'Project';
    }

    // Hide "+ New Project" button (not in client folder)
    if (el.btnFolderNewProject) el.btnFolderNewProject.style.display = 'none';

    // Hide Client Projects Section
    if (el.clientProjectsSection) el.clientProjectsSection.style.display = 'none';

    // Initialize Project Initialization / Deliverables tabs
    await loadProjectInitialization(folder);
  }

  // Drive action link
  if (el.subfolderDriveLink) {
    if (folder.webViewLink) {
      el.subfolderDriveLink.href = folder.webViewLink;
    } else if (state.folderId && isDriveFolderId(folder.id)) {
      el.subfolderDriveLink.href = `https://drive.google.com/drive/folders/${folder.id}`;
    } else {
      el.subfolderDriveLink.href = 'https://drive.google.com';
    }
    el.subfolderDriveLink.style.display = 'inline-flex';
  }

  // Scroll smoothly to top of main section
  if (el.projectsMainView) {
    el.projectsMainView.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

// Compatibility alias
const openSubfolderDrawer = openSubfolderView;

/**
 * Returns from folder explorer view back to the 4x2 Projects root grid
 * @param {boolean} [pushHistory=true] - Whether to push a browser history state
 */
function closeSubfolderView(pushHistory = true) {
  state.activeSubfolder = null;
  state.activeClientFolder = null;
  if (el.projectPrimaryActionBar) el.projectPrimaryActionBar.style.display = 'none';
  if (el.projectWorkspaceSection) el.projectWorkspaceSection.style.display = 'none';
  if (el.projectViewModeTabs) el.projectViewModeTabs.style.display = 'none';
  if (el.projectInitializationSection) el.projectInitializationSection.style.display = 'none';
  if (el.projectDeliverablesSection) el.projectDeliverablesSection.style.display = 'none';
  if (el.projectsFolderView) el.projectsFolderView.style.display = 'none';
  if (el.projectsRootView) el.projectsRootView.style.display = 'flex';
  if (el.dashboardMainView) el.dashboardMainView.style.display = 'none';
  if (el.projectsMainView) el.projectsMainView.style.display = 'flex';
  if (el.sidebarNavDashboard) el.sidebarNavDashboard.classList.remove('active');
  if (el.sidebarNavProjects) el.sidebarNavProjects.classList.add('active');
  if (pushHistory && window.location.hash !== '#projects') {
    history.pushState({ view: 'projects' }, '', '#projects');
  }
}

// Compatibility alias
const closeSubfolderDrawer = closeSubfolderView;

/**
 * Fetches and displays files inside a subfolder
 */
/**
 * Formats duration from milliseconds into MM:SS
 */
function formatDuration(millis) {
  if (!millis || isNaN(millis)) return '';
  const totalSeconds = Math.floor(millis / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Generates an authentic video frame thumbnail from a local File object using HTML5 Canvas
 */
function extractVideoThumbnail(file) {
  return new Promise((resolve) => {
    if (!file || !(file.type.startsWith('video/') || file.name.match(/\.(mp4|mov|mkv|webm)$/i))) {
      resolve('');
      return;
    }
    try {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.muted = true;
      video.playsInline = true;
      const url = URL.createObjectURL(file);
      video.src = url;

      let resolved = false;
      const finish = (result) => {
        if (!resolved) {
          resolved = true;
          URL.revokeObjectURL(url);
          resolve(result);
        }
      };

      video.onloadeddata = () => {
        video.currentTime = Math.min(1.0, (video.duration || 2) / 2);
      };

      video.onseeked = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = video.videoWidth || 640;
          canvas.height = video.videoHeight || 360;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            finish(canvas.toDataURL('image/jpeg', 0.85));
            return;
          }
        } catch (err) {
          console.warn('Canvas capture error:', err);
        }
        finish('');
      };

      video.onerror = () => finish('');
      setTimeout(() => finish(''), 2500);
    } catch (e) {
      resolve('');
    }
  });
}

/**
 * Maps status string to active CSS class
 */
function getStatusClass(status) {
  if (status === 'Approved') return 'status-active-approved';
  if (status === 'In Progress') return 'status-active-in-progress';
  if (status === 'Needs Review') return 'status-active-needs-review';
  return '';
}

/**
 * Renders the asset thumbnail cards grid matching user screenshot
 */
function renderProjectAssets(assets, folder) {
  if (!el.assetsCardsGrid) return;

  const totalBytes = assets.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
  const count = assets.length;

  if (el.assetsSummaryText) {
    el.assetsSummaryText.textContent = `${count} Asset${count === 1 ? '' : 's'} • ${formatBytes(totalBytes)}`;
  }

  // Update folder count in root cards and client subcards
  if (folder) {
    folder.projectCount = count;
    for (const projs of state.clientProjectsMap.values()) {
      const found = projs.find((p) => p.id === folder.id);
      if (found) found.projectCount = count;
    }
    updateDeliverablesBadge(folder.id, count);
  }

  if (count === 0) {
    el.assetsCardsGrid.innerHTML = '';
    el.assetsCardsGrid.style.display = 'none';
    if (el.assetsEmptyState) el.assetsEmptyState.style.display = 'block';
    return;
  }

  if (el.assetsEmptyState) el.assetsEmptyState.style.display = 'none';
  el.assetsCardsGrid.style.display = 'grid';

  el.assetsCardsGrid.innerHTML = assets.map((asset, idx) => {
    const isVideo = asset.mimeType?.startsWith('video/') || asset.name?.match(/\.(mp4|mov|mkv|avi|webm)$/i);
    const durationBadge = asset.duration ? `<span class="asset-duration-badge">${asset.duration}</span>` : '';
    const isDriveFile = isDriveFolderId(asset.id);
    const proxyUrl = isDriveFile ? `/api/drive/thumbnail/${encodeURIComponent(asset.id)}` : '';
    const thumbUrl = asset.thumbnail || proxyUrl || (isVideo ? '/assets/thumb1.png' : '/assets/thumb4.png');
    const owner = asset.owner || 'Keshav Bhaktha';
    const dateStr = asset.date || 'Oct 11, 2026';
    const statusText = asset.status || 'Status';
    const statusClass = getStatusClass(statusText);

    return `
      <div class="asset-card" data-asset-id="${asset.id}" data-file-url="${asset.webViewLink || '#'}">
        <div class="asset-thumb-wrapper">
          <img
            src="${thumbUrl}"
            alt="${escapeHtml(asset.name)}"
            class="asset-thumb-img"
            loading="lazy"
            referrerpolicy="no-referrer"
            onerror="if (!this.dataset.triedProxy && '${proxyUrl}') { this.dataset.triedProxy = '1'; this.src = '${proxyUrl}'; } else if (!this.dataset.triedDrive && '${isDriveFile ? '1' : ''}') { this.dataset.triedDrive = '1'; this.src = 'https://drive.google.com/thumbnail?id=${asset.id}&sz=w800'; } else { this.onerror = null; this.src = '/assets/thumb1.png'; }"
          >
          <label class="asset-card-select-cb" onclick="event.stopPropagation()">
            <input type="checkbox" class="asset-native-cb asset-item-cb" data-asset-id="${asset.id}" data-asset-name="${escapeHtml(asset.name || '')}">
            <span class="asset-checkbox-custom"></span>
          </label>

          <!-- 3-Dot Asset Menu -->
          <div class="card-menu-wrapper" onclick="event.stopPropagation()">
            <button class="card-menu-btn" type="button" title="Asset options" data-menu-id="menu-asset-${asset.id}">
              <i class="fa-solid fa-ellipsis-vertical"></i>
            </button>
            <div class="card-dropdown-menu" id="menu-asset-${asset.id}" style="display: none;">
              <button class="dropdown-item card-open-drive-btn" type="button" data-drive-url="${asset.webViewLink || '#'}">
                <i class="fa-solid fa-arrow-up-right-from-square"></i> Open in Drive
              </button>
              <div class="dropdown-divider"></div>
              <button class="dropdown-item dropdown-item-danger card-delete-btn" type="button" data-delete-type="asset" data-delete-id="${asset.id}" data-delete-name="${escapeHtml(asset.name || 'file')}">
                <i class="fa-solid fa-trash-can"></i> Delete Asset
              </button>
            </div>
          </div>

          ${durationBadge}
        </div>
        ${asset.name ? `
        <div class="asset-info-wrapper">
          <div class="asset-name-title" title="${escapeHtml(asset.name)}">${escapeHtml(asset.name)}</div>
          <div class="asset-meta-owner-date" title="${escapeHtml(owner)} • ${escapeHtml(dateStr)}">${escapeHtml(owner)} • ${escapeHtml(dateStr)}</div>
          <div class="asset-status-row">
            <div class="status-dropdown-wrapper">
              <button class="asset-status-pill ${statusClass}" type="button" data-asset-id="${asset.id}" title="Change status">
                <svg class="status-box-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="2" y="2" width="12" height="12" rx="3"></rect>
                  <polyline points="5.5 7 8 9.5 10.5 7"></polyline>
                </svg>
                <span class="status-label">${escapeHtml(statusText)}</span>
              </button>
              <div class="status-dropdown-menu" id="status-menu-${asset.id}" style="display: none;" onclick="event.stopPropagation()">
                <div class="status-dropdown-search">
                  <i class="fa-solid fa-magnifying-glass search-icon"></i>
                  <input type="text" class="status-search-input" placeholder="Search" autocomplete="off" spellcheck="false" />
                </div>
                <div class="status-options-list">
                  <div class="status-option-item ${statusText === 'Needs Review' ? 'selected' : ''}" data-status="Needs Review">Needs Review</div>
                  <div class="status-option-item status-in-progress ${statusText === 'In Progress' ? 'selected' : ''}" data-status="In Progress">In Progress</div>
                  <div class="status-option-item status-approved ${statusText === 'Approved' ? 'selected' : ''}" data-status="Approved">Approved</div>
                </div>
              </div>
            </div>
          </div>
        </div>
        ` : ''}
      </div>
    `;
  }).join('');

  // Wire item checkboxes
  el.assetsCardsGrid.querySelectorAll('.asset-item-cb').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const card = e.target.closest('.asset-card');
      if (card) {
        if (e.target.checked) card.classList.add('selected');
        else card.classList.remove('selected');
      }
      const assetId = cb.getAttribute('data-asset-id');
      const asset = assets.find((a) => a.id === assetId) || { id: assetId, name: cb.getAttribute('data-asset-name') || 'File', type: 'asset' };
      handleItemSelection({ id: asset.id, name: asset.name, type: 'asset', webViewLink: asset.webViewLink }, e.target.checked);
    });
  });

  wireDropdownMenus(el.assetsCardsGrid);

  // Wire clicking card to open Drive view link (excluding dropdown interactions)
  el.assetsCardsGrid.querySelectorAll('.asset-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.asset-card-select-cb') || e.target.closest('.card-menu-wrapper') || e.target.closest('.status-dropdown-wrapper')) {
        return;
      }
      const url = card.getAttribute('data-file-url');
      if (url && url !== '#') {
        window.open(url, '_blank');
      }
    });
  });

  // Helper to close all open status dropdowns
  const closeAllStatusDropdowns = () => {
    document.querySelectorAll('.status-dropdown-menu').forEach((menu) => {
      menu.style.display = 'none';
      const search = menu.querySelector('.status-search-input');
      if (search) search.value = '';
      menu.querySelectorAll('.status-option-item').forEach((item) => {
        item.classList.remove('hidden-by-search');
      });
    });
  };

  // Wire Status Buttons & Dropdown Popups
  el.assetsCardsGrid.querySelectorAll('.status-dropdown-wrapper').forEach((wrapper) => {
    const btn = wrapper.querySelector('.asset-status-pill');
    const menu = wrapper.querySelector('.status-dropdown-menu');
    const searchInput = wrapper.querySelector('.status-search-input');
    const optionItems = wrapper.querySelectorAll('.status-option-item');
    const assetId = btn?.getAttribute('data-asset-id');

    btn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = menu && menu.style.display === 'block';
      closeAllStatusDropdowns();
      if (!isOpen && menu) {
        menu.style.display = 'block';
        if (searchInput) {
          searchInput.value = '';
          optionItems.forEach((opt) => opt.classList.remove('hidden-by-search'));
          setTimeout(() => searchInput.focus(), 60);
        }
      }
    });

    searchInput?.addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase().trim();
      optionItems.forEach((item) => {
        const text = item.getAttribute('data-status')?.toLowerCase() || '';
        if (!q || text.includes(q)) {
          item.classList.remove('hidden-by-search');
        } else {
          item.classList.add('hidden-by-search');
        }
      });
    });

    searchInput?.addEventListener('click', (e) => e.stopPropagation());
    searchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeAllStatusDropdowns();
      }
    });

    optionItems.forEach((item) => {
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        const newStatus = item.getAttribute('data-status');
        if (!newStatus) return;

        // Update in-memory asset
        const asset = assets.find((a) => a.id === assetId);
        if (asset) {
          asset.status = newStatus;
        }

        // Update button UI
        const label = btn.querySelector('.status-label');
        if (label) label.textContent = newStatus;
        btn.className = `asset-status-pill ${getStatusClass(newStatus)}`;

        // Update selected state in list
        optionItems.forEach((opt) => {
          if (opt.getAttribute('data-status') === newStatus) opt.classList.add('selected');
          else opt.classList.remove('selected');
        });

        closeAllStatusDropdowns();
        showToast(`Status updated to "${newStatus}"`, 'info', 1800);
      });
    });
  });

  // Global listener to close status dropdowns when clicking outside
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.status-dropdown-wrapper')) {
      closeAllStatusDropdowns();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAllStatusDropdowns();
    }
  });

  // Wire asset-menu-btn
  el.assetsCardsGrid.querySelectorAll('.asset-menu-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const assetId = btn.getAttribute('data-asset-id');
      const asset = assets.find((a) => a.id === assetId);
      if (!asset) return;
      if (asset.webViewLink) {
        window.open(asset.webViewLink, '_blank');
      } else {
        showToast(`Asset: ${asset.name} (${formatBytes(asset.size)})`, 'info');
      }
    });
  });
}

/**
 * Fetches and displays files inside a subfolder
 */
async function loadSubfolderFiles(subfolderId) {
  const folder = state.activeSubfolder || state.subfolders.find((f) => f.id === subfolderId);

  // If mock folder or not signed into Drive
  if (!state.accessToken || !isDriveFolderId(subfolderId)) {
    if (!state.projectAssetsMap.has(subfolderId)) {
      state.projectAssetsMap.set(subfolderId, [...DEFAULT_PROJECT_ASSETS]);
    }
    const assets = state.projectAssetsMap.get(subfolderId) || [];
    renderProjectAssets(assets, folder);
    return;
  }

  try {
    const files = await fetchSubfolderFiles(state.accessToken, subfolderId);
    if (!files || files.length === 0) {
      const existing = state.projectAssetsMap.get(subfolderId);
      if (existing && existing.length > 0) {
        renderProjectAssets(existing, folder);
      } else {
        renderProjectAssets([], folder);
      }
      return;
    }

    const assets = files.map((file, idx) => {
      const isVideo = file.mimeType?.startsWith('video/') || file.name?.match(/\.(mp4|mov|mkv|webm)$/i);
      let duration = '';
      if (file.videoMediaMetadata?.durationMillis) {
        duration = formatDuration(file.videoMediaMetadata.durationMillis);
      } else if (isVideo) {
        duration = '00:45';
      }

      let thumb = '';
      if (file.thumbnailLink) {
        thumb = file.thumbnailLink.replace(/=[sw]\d+(-h\d+)?(-c)?$/, '=s800');
      } else if (isDriveFolderId(file.id)) {
        thumb = `/api/drive/thumbnail/${file.id}`;
      } else {
        thumb = `/assets/thumb${(idx % 6) + 1}.png`;
      }

      const owner = (file.owners && file.owners[0]?.displayName) || 'Keshav Bhaktha';
      const dateStr = file.modifiedTime
        ? new Date(file.modifiedTime).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
        : 'Oct 11, 2026';

      return {
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        size: Number(file.size) || 0,
        duration,
        owner,
        date: dateStr,
        thumbnail: thumb,
        status: 'Status',
        webViewLink: file.webViewLink,
      };
    });

    state.projectAssetsMap.set(subfolderId, assets);
    renderProjectAssets(assets, folder);
  } catch (err) {
    console.warn('Failed to load drive files:', err);
    const fallback = state.projectAssetsMap.get(subfolderId) || [...DEFAULT_PROJECT_ASSETS];
    renderProjectAssets(fallback, folder);
  }
}

/**
 * Handles subfolder file uploads via resumable chunked engine or local fallback
 */
async function handleSubfolderFilesSelected(files, targetFolder) {
  if (!files || files.length === 0 || !targetFolder) return;

  if (targetFolder.roleType === 'client') {
    showToast('Deliverables can only be dropped inside projects. Please open a project first.', 'warning');
    return;
  }

  // If offline or mock project
  if (!state.accessToken || !isDriveFolderId(targetFolder.id)) {
    const list = state.projectAssetsMap.get(targetFolder.id) || [...DEFAULT_PROJECT_ASSETS];
    for (const file of files) {
      const isVideo = file.type.startsWith('video/') || file.name.match(/\.(mp4|mov|mkv|webm)$/i);
      let localThumb = '';
      if (isVideo) {
        localThumb = await extractVideoThumbnail(file);
      } else if (file.type.startsWith('image/')) {
        localThumb = URL.createObjectURL(file);
      }
      list.unshift({
        id: `local-file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: file.name,
        mimeType: file.type || 'video/mp4',
        size: file.size,
        duration: isVideo ? '00:30' : '',
        owner: state.user?.name || 'Keshav Bhaktha',
        date: new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
        thumbnail: localThumb || '/assets/thumb1.png',
        status: 'Status',
      });
      showToast(`Uploaded "${file.name}" to ${targetFolder.name || 'project'}!`, 'success');
    }
    state.projectAssetsMap.set(targetFolder.id, list);
    renderProjectAssets(list, targetFolder);
    return;
  }

  el.uploadQueueSection.style.display = 'flex';

  for (const file of files) {
    await processSubfolderFileUpload(file, targetFolder);
  }

  await loadSubfolderFiles(targetFolder.id);
  await updateStorageQuotaDisplay();
}

/**
 * Uploads a file directly into a subfolder
 */
async function processSubfolderFileUpload(file, targetFolder) {
  const fileId = `file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const abortController = new AbortController();
  state.uploadControllers.set(fileId, abortController);

  const card = createUploadCard(fileId, `${targetFolder.name || 'Folder'} / ${file.name}`, file.size);
  el.uploadQueueList.prepend(card);
  updateQueueCountBadge();

  try {
    await validateStorageQuota(state.accessToken, file.size);
  } catch (quotaErr) {
    updateCardFailed(fileId, quotaErr.message);
    showToast(quotaErr.message, 'error');
    return;
  }

  try {
    const uploadedFile = await uploadFileResumable({
      file,
      folderId: targetFolder.id,
      accessToken: state.accessToken,
      signal: abortController.signal,
      onProgress: (ratio, loaded, total) => {
        updateCardProgress(fileId, ratio, loaded, total);
      },
    });

    updateCardCompleted(fileId, uploadedFile);
    showToast(`Uploaded "${file.name}" to ${targetFolder.name || 'subfolder'}!`, 'success');
  } catch (err) {
    if (abortController.signal.aborted) {
      updateCardCancelled(fileId);
    } else {
      updateCardFailed(fileId, err.message);
      showToast(`Upload failed: ${err.message}`, 'error');
    }
  } finally {
    state.uploadControllers.delete(fileId);
    updateQueueCountBadge();
  }
}

/**
 * Attaches event listeners for the Projects section and modals
 */
function attachProjectsEventListeners() {
  // Mode Toggle: Client vs Project
  el.toggleViewClient?.addEventListener('click', () => {
    switchToClientMode();
  });

  el.toggleViewProject?.addEventListener('click', () => {
    switchToProjectMode();
  });

  // Global document click to close open 3-dot menus
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.card-menu-wrapper')) {
      closeAllCardDropdownMenus();
    }
  });

  // Multi-Select Floating Bar Actions
  el.btnMultiselectAll?.addEventListener('click', () => {
    selectAllVisible();
  });

  el.btnMultiselectClear?.addEventListener('click', () => {
    clearSelection();
  });

  el.btnMultiselectDelete?.addEventListener('click', () => {
    const items = Array.from(state.selectedItems.values());
    if (items.length === 0) {
      showToast('No items selected to delete.', 'info');
      return;
    }
    openDeleteConfirmModal(items);
  });

  // Delete Confirmation Modal Actions
  el.cancelDeleteBtn?.addEventListener('click', () => {
    closeDeleteConfirmModal();
  });

  el.confirmDeleteBtn?.addEventListener('click', async () => {
    await executeDelete();
  });

  // New Client Modal
  el.btnNewClient?.addEventListener('click', () => {
    if (el.newClientModal) el.newClientModal.classList.add('active');
    if (el.clientNameInput) el.clientNameInput.focus();
  });

  el.cancelClientBtn?.addEventListener('click', () => {
    if (el.newClientModal) el.newClientModal.classList.remove('active');
  });

  el.newClientForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = el.clientNameInput?.value?.trim();
    const desc = el.clientDescInput?.value?.trim() || '';
    if (!name) return;

    const saveBtn = document.getElementById('save-client-btn');
    const originalHtml = saveBtn ? saveBtn.innerHTML : '';
    if (saveBtn) saveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Creating...';

    try {
      let created;
      if (state.accessToken && state.folderId) {
        created = await createDriveSubfolder(state.accessToken, state.folderId, name, 'client', desc);
      } else {
        created = {
          id: `client-${Date.now()}`,
          name,
          roleType: 'client',
          description: desc,
          projectCount: 0,
        };
      }

      state.subfolders.push({
        ...created,
        roleType: 'client',
        projectCount: 0,
      });

      if (state.projectSectionMode === 'project') {
        await switchToProjectMode();
      } else {
        renderFolderCards(state.subfolders);
      }

      if (el.newClientModal) el.newClientModal.classList.remove('active');
      if (el.newClientForm) el.newClientForm.reset();
      showToast(`Created Client folder "${name}"`, 'success');
    } catch (err) {
      showToast(`Failed to create client folder: ${err.message}`, 'error');
    } finally {
      if (saveBtn) saveBtn.innerHTML = originalHtml;
    }
  });

  // New Project Modal: Handles opening from Client mode, Project mode, or inside a client folder
  const openNewProjectModal = () => {
    if (el.projectClientSelect) {
      el.projectClientSelect.innerHTML = '';

      // Populate existing clients
      state.subfolders.forEach((client) => {
        const opt = document.createElement('option');
        opt.value = client.id;
        opt.textContent = client.name || 'Client';
        if (state.activeClientFolder && state.activeClientFolder.id === client.id) {
          opt.selected = true;
        }
        el.projectClientSelect.appendChild(opt);
      });

      // Add create new client option
      const newOpt = document.createElement('option');
      newOpt.value = '__new__';
      newOpt.textContent = '+ Create New Client...';
      el.projectClientSelect.appendChild(newOpt);

      // If no clients exist, default to __new__
      if (state.subfolders.length === 0) {
        newOpt.selected = true;
      }

      const isNew = el.projectClientSelect.value === '__new__';
      if (el.projectNewClientInputGroup) {
        el.projectNewClientInputGroup.style.display = isNew ? 'block' : 'none';
      }
      if (el.projectClientContextHint) {
        if (state.activeClientFolder && !isNew) {
          el.projectClientContextHint.textContent = `Default: ${state.activeClientFolder.name || 'Current Client'}`;
        } else {
          el.projectClientContextHint.textContent = '';
        }
      }
    }

    if (el.newProjectModal) el.newProjectModal.classList.add('active');
    if (el.projectNameInput) el.projectNameInput.focus();
  };

  el.projectClientSelect?.addEventListener('change', () => {
    const isNew = el.projectClientSelect.value === '__new__';
    if (el.projectNewClientInputGroup) {
      el.projectNewClientInputGroup.style.display = isNew ? 'block' : 'none';
      if (isNew && el.projectNewClientNameInput) el.projectNewClientNameInput.focus();
    }
    if (el.projectClientContextHint) {
      el.projectClientContextHint.textContent = isNew ? 'Will create new client folder first' : '';
    }
  });

  el.btnRootNewProject?.addEventListener('click', openNewProjectModal);
  el.btnFooterNewProject?.addEventListener('click', openNewProjectModal);
  el.btnFolderNewProject?.addEventListener('click', openNewProjectModal);
  el.btnClientInlineNewProject?.addEventListener('click', openNewProjectModal);
  el.btnNewProject?.addEventListener('click', openNewProjectModal);

  el.cancelProjectBtn?.addEventListener('click', () => {
    if (el.newProjectModal) el.newProjectModal.classList.remove('active');
  });

  el.newProjectForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const projName = el.projectNameInput?.value?.trim();
    const projDesc = el.projectDescInput?.value?.trim() || '';
    if (!projName) return;

    let targetClient = null;
    const selectedClientId = el.projectClientSelect?.value;

    const saveBtn = document.getElementById('save-project-btn');
    const originalHtml = saveBtn ? saveBtn.innerHTML : '';
    if (saveBtn) saveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Creating...';

    try {
      // 1. Resolve client (existing or create new inline)
      if (selectedClientId === '__new__' || !selectedClientId) {
        const newClientName = el.projectNewClientNameInput?.value?.trim();
        if (!newClientName) {
          showToast('Please enter a name for the new client.', 'error');
          if (el.projectNewClientNameInput) el.projectNewClientNameInput.focus();
          return;
        }

        if (state.accessToken && state.folderId) {
          targetClient = await createDriveSubfolder(state.accessToken, state.folderId, newClientName, 'client', 'Client workspace folder');
        } else {
          targetClient = {
            id: `client-${Date.now()}`,
            name: newClientName,
            roleType: 'client',
            description: 'Client workspace folder',
            projectCount: 0,
          };
        }
        targetClient.roleType = 'client';
        state.subfolders.push(targetClient);
      } else {
        targetClient = state.subfolders.find((c) => c.id === selectedClientId) || state.activeClientFolder;
      }

      if (!targetClient) {
        showToast('Please select or create a valid client.', 'error');
        return;
      }

      // Backend call to POST /api/projects
      let backendProject = null;
      try {
        const createRes = await fetch('/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            title: projName,
            clientId: isUuid(targetClient.dbId) ? targetClient.dbId : (isUuid(targetClient.id) ? targetClient.id : undefined),
            clientName: targetClient.name,
            description: projDesc,
            parentFolderId: isDriveFolderId(targetClient.id) ? targetClient.id : undefined,
          }),
        });

        if (createRes.ok) {
          const createData = await createRes.json();
          backendProject = createData.project;
          if (backendProject?.client_id && !isUuid(targetClient.dbId)) {
            targetClient.dbId = backendProject.client_id;
          }
        } else {
          console.warn('[POST /api/projects failed]', createRes.status);
        }
      } catch (beErr) {
        console.warn('[Backend Project Creation Notice]', beErr);
      }

      // 2. Create the project folder object
      let createdProject;
      if (backendProject) {
        createdProject = {
          id: backendProject.drive_root_id || backendProject.id,
          dbId: backendProject.id,
          name: backendProject.title || projName,
          roleType: 'creative',
          description: projDesc,
          projectCount: 0,
          status: backendProject.status || 'setup',
          drive_root_id: backendProject.drive_root_id,
          drive_resource_pack_id: backendProject.drive_resource_pack_id,
          clientId: targetClient.id,
          clientName: targetClient.name || 'Client',
        };
      } else if (state.accessToken && isDriveFolderId(targetClient.id)) {
        const driveSub = await createDriveSubfolder(state.accessToken, targetClient.id, projName, 'creative', projDesc);
        createdProject = {
          ...driveSub,
          roleType: 'creative',
          status: 'setup',
          clientId: targetClient.id,
          clientName: targetClient.name || 'Client',
          projectCount: 0,
        };
      } else {
        createdProject = {
          id: `proj-${Date.now()}`,
          name: projName,
          roleType: 'creative',
          description: projDesc,
          status: 'setup',
          projectCount: 0,
          clientId: targetClient.id,
          clientName: targetClient.name || 'Client',
        };
      }

      // 3. Update client projects map
      const clientProjs = state.clientProjectsMap.get(targetClient.id) || [];
      clientProjs.push(createdProject);
      state.clientProjectsMap.set(targetClient.id, clientProjs);
      targetClient.projectCount = clientProjs.length;

      // 4. Update UI
      if (state.activeSubfolder && state.activeSubfolder.id === targetClient.id) {
        await renderClientProjects(targetClient);
      } else if (state.projectSectionMode === 'project') {
        await switchToProjectMode();
      } else {
        renderFolderCards(state.subfolders);
      }

      if (el.newProjectModal) el.newProjectModal.classList.remove('active');
      if (el.newProjectForm) el.newProjectForm.reset();
      if (el.projectNewClientInputGroup) el.projectNewClientInputGroup.style.display = 'none';

      showToast(`Created Project "${projName}". Opening project workspace...`, 'success');

      // Directly open newly created project workspace!
      state.activeClientFolder = targetClient;
      await openSubfolderView(createdProject, targetClient);
    } catch (err) {
      showToast(`Failed to create project folder: ${err.message}`, 'error');
    } finally {
      if (saveBtn) saveBtn.innerHTML = originalHtml;
    }
  });

  // Click outside modal card to close
  [el.newClientModal, el.newProjectModal, el.deleteConfirmModal].forEach((modal) => {
    modal?.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.remove('active');
    });
  });

  // Explorer Breadcrumbs & Back Navigation Handlers
  el.btnExplorerBack?.addEventListener('click', () => {
    if (window.history.length > 1 && window.history.state && window.history.state.view !== 'dashboard') {
      window.history.back();
    } else {
      if (state.activeSubfolder?.roleType === 'creative' && state.activeClientFolder) {
        openSubfolderView(state.activeClientFolder);
      } else {
        closeSubfolderView();
      }
    }
  });
  el.breadcrumbRootBtn?.addEventListener('click', () => closeSubfolderView());
  el.breadcrumbClientBtn?.addEventListener('click', () => {
    if (state.activeClientFolder) {
      openSubfolderView(state.activeClientFolder);
    }
  });
  el.subfolderRefreshBtn?.addEventListener('click', async () => {
    if (state.activeSubfolder) {
      if (state.activeSubfolder.roleType === 'client') {
        await renderClientProjects(state.activeSubfolder);
        showToast('Refreshed client projects & deliverable counts.', 'info');
      } else {
        await loadSubfolderFiles(state.activeSubfolder.id);
        showToast('Refreshed project deliverables.', 'info');
      }
    }
  });

  // Context Menu Handling (Matches user reference Image 2)
  const showContextMenu = (e) => {
    if (!el.folderContextMenu) return;
    const menuWidth = 195;
    const menuHeight = 150;
    let x = e.clientX;
    let y = e.clientY;
    if (x + menuWidth > window.innerWidth) x = window.innerWidth - menuWidth - 12;
    if (y + menuHeight > window.innerHeight) y = window.innerHeight - menuHeight - 12;
    el.folderContextMenu.style.left = `${Math.max(10, x)}px`;
    el.folderContextMenu.style.top = `${Math.max(10, y)}px`;
    el.folderContextMenu.classList.add('active');
  };

  const hideContextMenu = () => {
    el.folderContextMenu?.classList.remove('active');
  };

  // Right-click contextmenu on projects folder view / deliverables section
  const handleWorkspaceContextMenu = (e) => {
    if (state.activeSubfolder) {
      if (e.target.closest('input') || e.target.closest('textarea') || e.target.closest('button')) {
        return;
      }
      e.preventDefault();
      showContextMenu(e);
    }
  };

  el.projectsFolderView?.addEventListener('contextmenu', handleWorkspaceContextMenu);
  el.projectDeliverablesSection?.addEventListener('contextmenu', handleWorkspaceContextMenu);

  // Close context menu on outside click or escape
  document.addEventListener('click', (e) => {
    if (el.folderContextMenu && !el.folderContextMenu.contains(e.target)) {
      hideContextMenu();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideContextMenu();
    }
  });

  // Context Menu Actions (Upload Asset, Upload Folder, New Folder)
  el.ctxBtnUploadAsset?.addEventListener('click', () => {
    hideContextMenu();
    el.subfolderFileInput?.click();
  });

  el.ctxBtnUploadFolder?.addEventListener('click', () => {
    hideContextMenu();
    el.subfolderFolderInput?.click();
  });

  el.ctxBtnNewFolder?.addEventListener('click', () => {
    hideContextMenu();
    openNewProjectModal();
  });

  // Hidden File Inputs
  const handleFileInputChange = (inputEl) => {
    const files = Array.from(inputEl?.files || []);
    if (files.length > 0 && state.activeSubfolder) {
      handleSubfolderFilesSelected(files, state.activeSubfolder);
    }
    if (inputEl) inputEl.value = '';
  };

  el.subfolderFileInput?.addEventListener('change', () => handleFileInputChange(el.subfolderFileInput));
  el.subfolderVideoInput?.addEventListener('change', () => handleFileInputChange(el.subfolderVideoInput));
  el.subfolderFolderInput?.addEventListener('change', () => handleFileInputChange(el.subfolderFolderInput));

  // Invisible Workspace Drag & Drop (only reveals temporary overlay on active dragover)
  let workspaceDragCounter = 0;
  const deliverablesSection = el.projectDeliverablesSection || document.getElementById('project-deliverables-section');

  const onDragEnter = (e) => {
    e.preventDefault();
    if (!state.activeSubfolder || state.activeSubfolder.roleType === 'client') return;
    workspaceDragCounter++;
    if (workspaceDragCounter === 1 && el.workspaceDragOverlay) {
      el.workspaceDragOverlay.classList.add('active');
    }
  };

  const onDragOver = (e) => {
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
  };

  const onDragLeave = (e) => {
    e.preventDefault();
    workspaceDragCounter--;
    if (workspaceDragCounter <= 0) {
      workspaceDragCounter = 0;
      el.workspaceDragOverlay?.classList.remove('active');
    }
  };

  const onDrop = (e) => {
    e.preventDefault();
    workspaceDragCounter = 0;
    el.workspaceDragOverlay?.classList.remove('active');
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0 && state.activeSubfolder) {
      handleSubfolderFilesSelected(files, state.activeSubfolder);
    }
  };

  deliverablesSection?.addEventListener('dragenter', onDragEnter);
  deliverablesSection?.addEventListener('dragover', onDragOver);
  deliverablesSection?.addEventListener('dragleave', onDragLeave);
  deliverablesSection?.addEventListener('drop', onDrop);

  // Module 2: Project Initialization Tab Switching & Scaffolding Controls
  el.tabProjectInit?.addEventListener('click', () => switchProjectTab('init'));
  el.tabProjectDeliverables?.addEventListener('click', async () => {
    switchProjectTab('deliverables');
    if (state.activeSubfolder) {
      await loadSubfolderFiles(state.activeSubfolder.id);
    }
  });

  el.btnAddSubfolder?.addEventListener('click', () => {
    addInitSubfolder(el.initSubfolderInput?.value);
    if (el.initSubfolderInput) el.initSubfolderInput.value = '';
  });

  el.initSubfolderInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addInitSubfolder(el.initSubfolderInput.value);
      el.initSubfolderInput.value = '';
    }
  });

  el.btnAddResourceRow?.addEventListener('click', () => addInitResource('', 'file_any'));
  el.btnQuickLogo?.addEventListener('click', () => addInitResource('Brand Logo Vector', 'file_image'));
  el.btnQuickFootage?.addEventListener('click', () => addInitResource('B-Roll & Raw Footage', 'file_video'));
  el.btnQuickAudio?.addEventListener('click', () => addInitResource('Voiceover & SFX Stems', 'file_audio'));
  el.btnQuickLink?.addEventListener('click', () => addInitResource('Creative Reference Link', 'link'));

  el.btnPreset12Reels?.addEventListener('click', () => {
    for (let i = 1; i <= 12; i++) addInitSubfolder(`Reel ${i}`);
  });

  el.btnPreset5Clips?.addEventListener('click', () => {
    for (let i = 1; i <= 5; i++) addInitSubfolder(`Podcast Clip ${i}`);
  });

  el.btnPreset3Cuts?.addEventListener('click', () => {
    addInitSubfolder('Director Cut (16:9)');
    addInitSubfolder('Social Cut (9:16)');
    addInitSubfolder('Trailer Cut (30s)');
  });

  el.btnSubmitSetup?.addEventListener('click', submitProjectSetup);
  el.btnInitCancel?.addEventListener('click', () => switchProjectTab('deliverables'));
  el.tabProjectWorkspace?.addEventListener('click', () => switchProjectTab('workspace'));

  // --- CIT Projects Module: + Sub Project ---
  el.btnActionSubproject?.addEventListener('click', openSubprojectDrawer);
  el.btnCenterAddSubproject?.addEventListener('click', openSubprojectDrawer);
  el.btnCloseSubprojectDrawer?.addEventListener('click', closeSubprojectDrawer);
  el.btnCancelSubprojectDrawer?.addEventListener('click', closeSubprojectDrawer);
  el.drawerSubprojectOverlay?.addEventListener('click', (e) => {
    if (e.target === el.drawerSubprojectOverlay) closeSubprojectDrawer();
  });
  el.btnSubmitSubproject?.addEventListener('click', submitCreateSubproject);

  // --- CIT Projects Module: + Brief ---
  el.btnActionBrief?.addEventListener('click', openBriefDrawer);
  el.btnCloseBriefDrawer?.addEventListener('click', closeBriefDrawer);
  el.drawerBriefOverlay?.addEventListener('click', (e) => {
    if (e.target === el.drawerBriefOverlay) closeBriefDrawer();
  });
  el.btnSaveBrief?.addEventListener('click', saveBriefConfig);

  // Clause switches change event
  briefClauseKeys.forEach((key) => {
    const chk = document.getElementById(`toggle-clause-${key}`);
    chk?.addEventListener('change', syncAllClauseToggles);
  });

  // Clause chips quick navigation
  document.querySelectorAll('.clause-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const clause = chip.dataset.clause;
      const card = document.getElementById(`clause-card-${clause}`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        const chk = document.getElementById(`toggle-clause-${clause}`);
        if (chk && !chk.checked) {
          chk.checked = true;
          syncAllClauseToggles();
        }
      }
    });
  });

  // Aspect Ratio buttons & custom ratio input
  document.querySelectorAll('.aspect-btn[data-ratio]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ratio = btn.dataset.ratio;
      state.selectedAspectRatio = ratio;
      updateAspectRatioUI(ratio);
    });
  });

  // --- CIT Projects Module: Contract Printing Feature ---
  el.btnPreviewAndPrintContract?.addEventListener('click', openContractPrintModal);
  el.btnCloseContractModal?.addEventListener('click', closeContractPrintModal);
  el.contractPrintModal?.addEventListener('click', (e) => {
    if (e.target === el.contractPrintModal) closeContractPrintModal();
  });
  el.btnExecutePrint?.addEventListener('click', () => window.print());

  // --- CIT Projects Module: + Resources ---
  el.btnActionResources?.addEventListener('click', openResourcesDrawer);
  el.btnCloseResourcesDrawer?.addEventListener('click', closeResourcesDrawer);
  el.btnCancelResourcesDrawer?.addEventListener('click', closeResourcesDrawer);
  el.drawerResourcesOverlay?.addEventListener('click', (e) => {
    if (e.target === el.drawerResourcesOverlay) closeResourcesDrawer();
  });
  el.btnSaveResources?.addEventListener('click', saveResourcesConfig);
  el.btnJumpToBrief?.addEventListener('click', () => {
    closeResourcesDrawer();
    openBriefDrawer();
  });

  // Resources Subsection Tabs (A. References, B. Requirements, C. Raw Content)
  document.getElementById('tab-res-references')?.addEventListener('click', () => switchResourcesTab('references'));
  document.getElementById('tab-res-requirements')?.addEventListener('click', () => switchResourcesTab('requirements'));
  document.getElementById('tab-res-raw')?.addEventListener('click', () => switchResourcesTab('raw'));

  // Tab A: Reference Links
  document.getElementById('btn-add-ref-link')?.addEventListener('click', () => {
    if (!state.referenceLinks) state.referenceLinks = [];
    state.referenceLinks.push({ title: '', url: '' });
    renderReferenceLinks();
  });

  // Tab B: Client Requirements Add & Presets
  document.getElementById('btn-add-client-req')?.addEventListener('click', () => {
    if (!state.clientRequirements) state.clientRequirements = [];
    state.clientRequirements.push({
      id: `req-${Date.now()}`,
      title: 'New Requirement',
      category: 'files',
      is_mandatory: false,
    });
    renderClientRequirements();
  });

  document.getElementById('btn-preset-req-logo')?.addEventListener('click', () => {
    if (!state.clientRequirements) state.clientRequirements = [];
    state.clientRequirements.push({
      id: `req-${Date.now()}`,
      title: 'Brand Logo Vector',
      category: 'files',
      is_mandatory: true,
    });
    renderClientRequirements();
  });

  document.getElementById('btn-preset-req-typo')?.addEventListener('click', () => {
    if (!state.clientRequirements) state.clientRequirements = [];
    state.clientRequirements.push({
      id: `req-${Date.now()}`,
      title: 'Brand Typography',
      category: 'typography',
      typography_mode: 'name',
      font_names: '',
      is_mandatory: false,
    });
    renderClientRequirements();
  });

  document.getElementById('btn-preset-req-guide')?.addEventListener('click', () => {
    if (!state.clientRequirements) state.clientRequirements = [];
    state.clientRequirements.push({
      id: `req-${Date.now()}`,
      title: 'Brand Guidelines',
      category: 'guidelines',
      color_codes: '',
      guidelines_text: '',
      is_mandatory: false,
    });
    renderClientRequirements();
  });

  document.getElementById('btn-preset-req-links')?.addEventListener('click', () => {
    if (!state.clientRequirements) state.clientRequirements = [];
    state.clientRequirements.push({
      id: `req-${Date.now()}`,
      title: 'Shared Asset Folder',
      category: 'links',
      external_url: '',
      is_mandatory: false,
    });
    renderClientRequirements();
  });

  // Tab C: Raw Content Mode Cards
  document.getElementById('mode-card-external')?.addEventListener('click', () => setRawContentMode('external'));
  document.getElementById('mode-card-storage')?.addEventListener('click', () => setRawContentMode('storage'));
  document.getElementById('raw-mode-external')?.addEventListener('change', () => setRawContentMode('external'));
  document.getElementById('raw-mode-storage')?.addEventListener('change', () => setRawContentMode('storage'));
}

// Start application when DOM is ready
window.addEventListener('DOMContentLoaded', initApp);

