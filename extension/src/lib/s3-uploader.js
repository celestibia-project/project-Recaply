import { saveChunkBackup, deleteChunkBackup, clearRecordingBackups } from './idb-store.js';

const AWS_MIN_PART_BYTES = 5 * 1024 * 1024; // AWS S3 Multipart minimum (5 MB)
const LOCAL_DEV_PART_BYTES = 512 * 1024; // 512 KB in local mode for fast visual streaming

export class S3MultipartUploader {
  constructor({ apiBaseUrl, authToken, chunkSizeMb = 5, onProgress }) {
    this.apiBaseUrl = (apiBaseUrl || 'http://localhost:8787').replace(/\/+$/, '');
    this.authToken = authToken || '';
    this.requestedPartBytes = Math.max(5, Number(chunkSizeMb) || 5) * 1024 * 1024;
    this.partSizeBytes = AWS_MIN_PART_BYTES;
    this.onProgress = onProgress || (() => {});

    this.recordingId = null;
    this.uploadId = null;
    this.key = null;
    this.bucket = null;
    this.mode = 's3';

    this.pendingBlobs = [];
    this.pendingBytes = 0;
    this.nextPartNumber = 1;
    this.completedParts = [];
    this.totalUploadedBytes = 0;
    this.uploadQueue = Promise.resolve();
    this.uploadingCount = 0;
  }

  _headers() {
    const h = { 'Content-Type': 'application/json' };
    if (this.authToken) h.Authorization = `Bearer ${this.authToken}`;
    return h;
  }

  async init({ platform, title, keyTemplate, contentType = 'video/webm' }) {
    const res = await fetch(`${this.apiBaseUrl}/v1/s3/multipart/init`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({ platform, title, keyTemplate, contentType }),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Failed to initialize S3 upload (${res.status}): ${err}`);
    }
    const data = await res.json();
    this.recordingId = data.recordingId;
    this.uploadId = data.uploadId;
    this.key = data.key;
    this.bucket = data.bucket;
    this.mode = data.mode || 's3';
    this.partSizeBytes =
      this.mode === 'local' ? LOCAL_DEV_PART_BYTES : Math.max(AWS_MIN_PART_BYTES, this.requestedPartBytes);

    this._emit();
    return data;
  }

  appendBlob(blob) {
    if (!blob || blob.size === 0) return;
    this.pendingBlobs.push(blob);
    this.pendingBytes += blob.size;

    if (this.pendingBytes >= this.partSizeBytes) {
      const partBlob = new Blob(this.pendingBlobs, { type: blob.type || 'video/webm' });
      this.pendingBlobs = [];
      this.pendingBytes = 0;
      const partNumber = this.nextPartNumber++;
      this._enqueuePart(partNumber, partBlob);
    }
  }

  _enqueuePart(partNumber, partBlob) {
    this.uploadingCount += 1;
    this._emit();
    this.uploadQueue = this.uploadQueue
      .then(() => this._uploadSinglePart(partNumber, partBlob))
      .finally(() => {
        this.uploadingCount = Math.max(0, this.uploadingCount - 1);
        this._emit();
      });
  }

  async _uploadSinglePart(partNumber, partBlob) {
    await saveChunkBackup({ recordingId: this.recordingId, partNumber, blob: partBlob });

    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const urlRes = await fetch(`${this.apiBaseUrl}/v1/s3/multipart/part-url`, {
          method: 'POST',
          headers: this._headers(),
          body: JSON.stringify({
            key: this.key,
            uploadId: this.uploadId,
            partNumber,
          }),
        });
        if (!urlRes.ok) throw new Error(`part-url failed (${urlRes.status})`);
        const { url } = await urlRes.json();

        const putRes = await fetch(url, {
          method: 'PUT',
          body: partBlob,
        });
        if (!putRes.ok) throw new Error(`S3 PUT failed (${putRes.status})`);

        let etag = putRes.headers.get('ETag') || putRes.headers.get('etag');
        if (!etag) {
          try {
            const json = await putRes.json();
            etag = json.etag;
          } catch {
            // fallback
          }
        }
        if (!etag) {
          throw new Error('Missing ETag header from S3 (check bucket CORS ExposeHeaders: ["ETag"])');
        }

        this.completedParts.push({ PartNumber: partNumber, ETag: etag });
        this.totalUploadedBytes += partBlob.size;
        await deleteChunkBackup(this.recordingId, partNumber);
        this._emit();
        return;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, attempt * 1000));
      }
    }
    throw lastErr;
  }

  async finalize(metadata = {}) {
    if (this.pendingBytes > 0) {
      const finalBlob = new Blob(this.pendingBlobs, { type: 'video/webm' });
      this.pendingBlobs = [];
      this.pendingBytes = 0;
      const partNumber = this.nextPartNumber++;
      this._enqueuePart(partNumber, finalBlob);
    }

    await this.uploadQueue;

    if (this.completedParts.length === 0) {
      throw new Error('No media data was captured to upload');
    }

    const res = await fetch(`${this.apiBaseUrl}/v1/s3/multipart/complete`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({
        key: this.key,
        uploadId: this.uploadId,
        parts: this.completedParts,
        metadata: {
          ...metadata,
          id: this.recordingId,
          sizeBytes: this.totalUploadedBytes,
        },
      }),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Failed to complete multipart upload (${res.status}): ${err}`);
    }
    const data = await res.json();
    await clearRecordingBackups(this.recordingId);
    return data.recording;
  }

  async abort() {
    if (!this.uploadId) return;
    try {
      await fetch(`${this.apiBaseUrl}/v1/s3/multipart/abort`, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify({ key: this.key, uploadId: this.uploadId }),
      });
    } finally {
      if (this.recordingId) await clearRecordingBackups(this.recordingId);
    }
  }

  _emit() {
    this.onProgress({
      recordingId: this.recordingId,
      bucket: this.bucket,
      key: this.key,
      mode: this.mode,
      partsSynced: this.completedParts.length,
      uploading: this.uploadingCount > 0,
      totalBytesUploaded: this.totalUploadedBytes,
    });
  }
}
