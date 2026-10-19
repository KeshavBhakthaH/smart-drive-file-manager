/**
 * Smart Drive File Manager - Resilient XHR Resumable Upload Engine (v3 Architecture)
 * Streams chunks (5 MB) directly to Google Drive API v3 without touching application server.
 * Handles granular byte-level progress, 0-byte file edge cases, dropped sockets, and 308 resume queries.
 */

export const CHUNK_SIZE = 5 * 1024 * 1024; // 5 MB chunks (strictly a multiple of 256 KB required by Google)

export class FatalUploadError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'FatalUploadError';
    this.cause = cause;
  }
}

export class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/**
 * Uploads a file directly from browser to Google Drive via resumable chunked pipeline.
 *
 * @param {Object} params
 * @param {File} params.file - Browser File object
 * @param {string} params.folderId - Google Drive workspace folder ID
 * @param {string} params.accessToken - Valid short-lived Google OAuth access token
 * @param {Function} [params.onProgress] - Callback (progressRatio 0..1, bytesUploaded, totalBytes)
 * @param {AbortSignal} [params.signal] - Optional AbortSignal to cancel upload
 */
export async function uploadFileResumable({
  file,
  folderId,
  accessToken,
  onProgress,
  signal,
}) {
  if (!file) throw new Error('File object is required');
  if (!folderId) throw new Error('Target Drive folder ID is required');
  if (!accessToken) throw new Error('Google access token is required');

  // Step 1: Explicit 0-byte file branch
  if (file.size === 0) {
    return await uploadEmptyFile(file.name, folderId, accessToken, signal, onProgress);
  }

  // Step 2: Initialize Resumable Session with Google Drive
  const sessionUrl = await initResumableSession(file, folderId, accessToken, signal);

  // Step 3: Stream chunks with byte-level XHR progress tracking
  let offset = 0;
  let retryCount = 0;
  const MAX_RETRIES = 5;

  while (offset < file.size) {
    if (signal?.aborted) {
      throw new Error('Upload cancelled by user');
    }

    const chunkEnd = Math.min(offset + CHUNK_SIZE, file.size);
    const chunk = file.slice(offset, chunkEnd);

    try {
      const result = await uploadChunkXhr({
        sessionUrl,
        chunk,
        offset,
        totalSize: file.size,
        onProgress: (chunkLoaded) => {
          const totalLoaded = offset + chunkLoaded;
          const ratio = Math.min(totalLoaded / file.size, 1.0);
          onProgress?.(ratio, totalLoaded, file.size);
        },
        signal,
      });

      if (result.completed) {
        onProgress?.(1.0, file.size, file.size);
        return result.file; // Successfully uploaded and committed in Drive
      }

      // HTTP 308: Resume Incomplete
      if (result.rangeUpper !== null && !isNaN(result.rangeUpper)) {
        offset = result.rangeUpper + 1;
      } else {
        // Critical Rule: Missing Range header on 308 means 0 bytes stored from this attempt.
        // Query status directly to be certain rather than skipping forward.
        offset = await queryGoogleOffset(sessionUrl, file.size);
      }

      retryCount = 0; // Reset retry counter on successful chunk transmission
    } catch (err) {
      if (err instanceof FatalUploadError || err instanceof SessionExpiredError || signal?.aborted) {
        throw err; // Re-throw fatal errors immediately without useless retries
      }

      retryCount++;
      if (retryCount > MAX_RETRIES) {
        throw new Error(`Upload aborted: Network retry limit exceeded (${err.message})`);
      }

      // Exponential backoff: 1s, 2s, 4s, 8s, max 16s
      const backoffMs = Math.min(1000 * Math.pow(2, retryCount), 16000);
      await new Promise((r) => setTimeout(r, backoffMs));

      // Query Google for actual stored byte offset
      try {
        const check = await queryGoogleStatus(sessionUrl, file.size);
        if (check.completed) {
          onProgress?.(1.0, file.size, file.size);
          return check.file;
        }
        offset = check.offset;
        onProgress?.(offset / file.size, offset, file.size);
      } catch (checkErr) {
        if (checkErr instanceof SessionExpiredError) throw checkErr;
        // Continue loop to retry
      }
    }
  }
}

/**
 * Executes a single chunk upload via XHR for granular progress updates.
 */
function uploadChunkXhr({ sessionUrl, chunk, offset, totalSize, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', sessionUrl);
    xhr.setRequestHeader(
      'Content-Range',
      `bytes ${offset}-${offset + chunk.size - 1}/${totalSize}`
    );

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        onProgress?.(e.loaded);
      }
    };

    xhr.onload = () => {
      if (xhr.status === 200 || xhr.status === 201) {
        try {
          const fileObj = JSON.parse(xhr.responseText);
          resolve({ completed: true, file: fileObj });
        } catch {
          resolve({ completed: true, file: {} });
        }
      } else if (xhr.status === 308) {
        const range = xhr.getResponseHeader('Range');
        const rangeUpper = range ? parseInt(range.split('-')[1], 10) : null;
        resolve({ completed: false, rangeUpper });
      } else if (xhr.status === 403) {
        const errorText = xhr.responseText;
        if (errorText.includes('storageQuotaExceeded')) {
          reject(new FatalUploadError('Google Drive storage quota exceeded during upload.'));
        } else {
          reject(new FatalUploadError(`Google Drive API access forbidden (403): ${errorText}`));
        }
      } else if (xhr.status === 404 || xhr.status === 410) {
        reject(new SessionExpiredError('Upload session expired on Google servers.'));
      } else if (xhr.status >= 400 && xhr.status < 500) {
        reject(new FatalUploadError(`Client error during upload: ${xhr.status} ${xhr.statusText}`));
      } else {
        reject(new Error(`Server error: ${xhr.status}`));
      }
    };

    xhr.onerror = () => reject(new Error('Network transport error during chunk transfer'));
    xhr.ontimeout = () => reject(new Error('Network socket timeout during chunk transfer'));

    if (signal) {
      signal.addEventListener('abort', () => xhr.abort());
    }

    xhr.send(chunk);
  });
}

/**
 * Queries Google upload status using Content-Range: bytes * / totalSize
 */
async function queryGoogleStatus(sessionUrl, totalSize) {
  const res = await fetch(sessionUrl, {
    method: 'PUT',
    headers: { 'Content-Range': `bytes */${totalSize}` },
  });

  if (res.status === 200 || res.status === 201) {
    const file = await res.json();
    return { completed: true, file, offset: totalSize };
  }

  if (res.status === 308) {
    const range = res.headers.get('Range');
    const offset = range ? parseInt(range.split('-')[1], 10) + 1 : 0;
    return { completed: false, offset };
  }

  if (res.status === 404 || res.status === 410) {
    throw new SessionExpiredError('Resumable session expired on server.');
  }

  throw new Error(`Session query failed with status: ${res.status}`);
}

async function queryGoogleOffset(sessionUrl, totalSize) {
  const status = await queryGoogleStatus(sessionUrl, totalSize);
  return status.offset;
}

/**
 * Initializes a Resumable Session with Google Drive API v3
 */
async function initResumableSession(file, folderId, accessToken, signal) {
  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,mimeType,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': file.type || 'application/octet-stream',
        'X-Upload-Content-Length': String(file.size),
      },
      body: JSON.stringify({
        name: file.name,
        parents: [folderId],
        appProperties: {
          uploadedVia: 'SmartDriveManager',
          uploadedAt: new Date().toISOString(),
        },
      }),
      signal,
    }
  );

  if (!res.ok) {
    if (res.status === 403) {
      const errBody = await res.text().catch(() => '');
      if (errBody.includes('storageQuotaExceeded')) {
        throw new FatalUploadError('Google Drive storage quota exceeded.');
      }
      throw new FatalUploadError(`Access forbidden while initiating upload: ${res.status}`);
    }
    throw new Error(`Resumable session initiation failed: ${res.status}`);
  }

  const sessionUrl = res.headers.get('Location');
  if (!sessionUrl) {
    throw new FatalUploadError('Google Drive did not return a resumable session Location header.');
  }

  return sessionUrl;
}

/**
 * Dedicated handler for 0-byte file edge case.
 * Bypasses the chunked loop with a direct media POST.
 */
async function uploadEmptyFile(name, folderId, accessToken, signal, onProgress) {
  onProgress?.(0.1, 0, 0);

  const metadata = {
    name,
    parents: [folderId],
    mimeType: 'application/octet-stream',
    appProperties: {
      uploadedVia: 'SmartDriveManager',
      uploadedAt: new Date().toISOString(),
      isZeroByte: 'true',
    },
  };

  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', new Blob([], { type: 'application/octet-stream' }));

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size,mimeType,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      body: form,
      signal,
    }
  );

  if (!res.ok) {
    throw new Error(`Failed to upload empty file: ${res.status}`);
  }

  onProgress?.(1.0, 0, 0);
  return await res.json();
}
