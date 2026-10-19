/**
 * Smart Drive File Manager - Drive Manager & Provisioning Module (v3 Architecture)
 * Handles Pre-Flight Quota Validation, Web Locks Synchronization,
 * Deterministic CreatedTime Lookup, and Atomic CAS Folder Provisioning.
 */

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
export const WORKSPACE_FOLDER_NAME = 'Smart File Portal';

/**
 * Pre-flight validation of personal Google Drive storage quota.
 * Hard rule: file.size < spaceAvailable
 */
export async function validateStorageQuota(accessToken, fileSizeBytes) {
  const quota = await fetchStorageQuota(accessToken);

  if (quota.limit && quota.usage) {
    const totalLimit = parseInt(quota.limit, 10);
    const usedBytes = parseInt(quota.usage, 10);
    const availableBytes = totalLimit - usedBytes;

    if (fileSizeBytes >= availableBytes) {
      const freeMB = (availableBytes / (1024 * 1024)).toFixed(1);
      const reqMB = (fileSizeBytes / (1024 * 1024)).toFixed(1);
      throw new Error(
        `Insufficient Google Drive storage: File requires ${reqMB} MB, but only ${freeMB} MB is available.`
      );
    }
  }

  return quota;
}

/**
 * Fetches Google Drive storage quota details
 */
export async function fetchStorageQuota(accessToken) {
  const res = await fetch(`${DRIVE_API}/about?fields=storageQuota`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    throw new Error(`Drive quota check failed: ${res.status}`);
  }

  const data = await res.json();
  return data.storageQuota || {};
}

/**
 * Ensures workspace folder exists using:
 * 1. Web Locks API for intra-browser tab synchronization.
 * 2. Deterministic createdTime ordering.
 * 3. Server-side Compare-And-Set (CAS) for multi-device reconciliation.
 */
export async function ensureWorkspaceFolder(accessToken) {
  // Intra-browser lock prevents duplicate creations across multiple open tabs
  if ('locks' in navigator) {
    return await navigator.locks.request('ensure_workspace_folder_lock', async () => {
      return await executeFolderHandshake(accessToken);
    });
  }

  return await executeFolderHandshake(accessToken);
}

async function executeFolderHandshake(accessToken) {
  const meRes = await fetch('/api/me', { credentials: 'include' });
  if (!meRes.ok) throw new Error('SESSION_INVALID');
  const me = await meRes.json();

  const headers = { Authorization: `Bearer ${accessToken}` };

  // 1. Verify existing folder ID from database
  const existingFolderId = me.driveFolderId || me.drive_folder_id;
  if (existingFolderId) {
    try {
      const checkRes = await fetch(
        `${DRIVE_API}/files/${existingFolderId}?fields=id,name,trashed`,
        { headers }
      );

      if (checkRes.ok) {
        const folder = await checkRes.json();
        if (!folder.trashed) {
          return folder.id; // Existing folder is valid and active
        }
      } else if (checkRes.status === 401) {
        throw new Error('AUTH_EXPIRED');
      }
    } catch (checkErr) {
      if (checkErr.message === 'AUTH_EXPIRED') throw checkErr;
      // Trashed or 404: proceed to discover or create
    }
  }

  // 2. Deterministic search: query existing non-trashed folders sorted by createdTime asc
  const query = encodeURIComponent(
    `name = '${WORKSPACE_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );

  const searchRes = await fetch(
    `${DRIVE_API}/files?q=${query}&orderBy=createdTime asc&fields=files(id,name,createdTime)`,
    { headers }
  );

  if (searchRes.ok) {
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) {
      const winnerId = searchData.files[0].id;
      await syncFolderWithBackend(winnerId);
      return winnerId;
    }
  }

  // 3. Create new folder if not found in Drive
  const createRes = await fetch(`${DRIVE_API}/files?fields=id,name`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: WORKSPACE_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
      description: 'Dedicated workspace folder for Smart Drive File Manager',
    }),
  });

  if (!createRes.ok) {
    throw new Error(`Folder creation failed with status: ${createRes.status}`);
  }

  const { id: newlyCreatedId } = await createRes.json();

  // 4. Atomic sync with backend (Compare-And-Set)
  const syncResult = await syncFolderWithBackend(newlyCreatedId);

  // If a concurrent device won the race, delete the redundant folder and adopt winner
  const backendFolderId = syncResult.drive_folder_id || syncResult.driveFolderId;
  if (syncResult.reconciled && backendFolderId && backendFolderId !== newlyCreatedId) {
    fetch(`${DRIVE_API}/files/${newlyCreatedId}`, { method: 'DELETE', headers }).catch(() => {});
    return backendFolderId;
  }

  return newlyCreatedId;
}

/**
 * Synchronizes provisioned folder ID with PostgreSQL
 */
async function syncFolderWithBackend(folderId) {
  const res = await fetch('/api/me/folder', {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ drive_folder_id: folderId }),
  });

  if (!res.ok) {
    // Fallback to POST /api/user/folder
    const fallbackRes = await fetch('/api/user/folder', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driveFolderId: folderId }),
    });
    if (!fallbackRes.ok) {
      throw new Error('Failed to synchronize folder ID with server');
    }
    return await fallbackRes.json();
  }

  return await res.json();
}

/**
 * Fetches all non-trashed files directly from Google Drive API v3 inside the workspace folder
 */
export async function fetchWorkspaceFiles(accessToken, folderId) {
  if (!folderId) return [];

  const query = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const fields = encodeURIComponent(
    'files(id,name,mimeType,size,createdTime,modifiedTime,webViewLink,iconLink,thumbnailLink)'
  );

  const res = await fetch(
    `${DRIVE_API}/files?q=${query}&orderBy=modifiedTime desc&fields=${fields}&pageSize=100`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );

  if (!res.ok) {
    throw new Error(`Failed to list files from Drive: ${res.status}`);
  }

  const data = await res.json();
  return data.files || [];
}
