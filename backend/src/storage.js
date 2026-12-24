import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function remuxWebmForSeeking(filePath) {
  const tmpFixed = `${filePath}.fixed.webm`;
  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-fflags', '+genpts', '-i', filePath, '-c', 'copy', '-avoid_negative_ts', 'make_zero', tmpFixed],
      { timeout: 30000 }
    );
    const stat = await fsp.stat(tmpFixed);
    if (stat.size > 0) {
      await fsp.rename(tmpFixed, filePath);
      return stat.size;
    }
  } catch {
    await fsp.rm(tmpFixed, { force: true }).catch(() => {});
  }
  return null;
}
import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  DeleteObjectCommand,
  PutBucketLifecycleConfigurationCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export function sanitizeSlug(input = 'meeting') {
  return (
    String(input)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'meeting'
  );
}

export function buildObjectKey({ template, platform = 'meet', title = 'meeting', id, userId = '' }) {
  const now = new Date();
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const slug = sanitizeSlug(title);
  const safeId = id || crypto.randomBytes(4).toString('hex');
  const safePlatform = sanitizeSlug(platform);
  const safeUser = userId ? sanitizeSlug(userId).slice(0, 24) : '';

  const defaultTpl = safeUser
    ? 'meetings/{user}/{yyyy}/{mm}/{platform}/{slug}-{id}.webm'
    : 'meetings/{yyyy}/{mm}/{platform}/{slug}-{id}.webm';
  const tpl = template || defaultTpl;
  return tpl
    .replaceAll('{user}', safeUser || 'shared')
    .replaceAll('{yyyy}', yyyy)
    .replaceAll('{mm}', mm)
    .replaceAll('{dd}', dd)
    .replaceAll('{platform}', safePlatform)
    .replaceAll('{slug}', slug)
    .replaceAll('{id}', safeId)
    .replace(/^\/+/, '');
}

export const DEFAULT_RETENTION_DAYS = 7;

export class S3StorageAdapter {
  constructor({ region, bucket, retentionDays = DEFAULT_RETENTION_DAYS }) {
    if (!bucket) throw new Error('AWS_S3_BUCKET is required when STORAGE_MODE=s3');
    this.region = region || 'us-east-1';
    this.bucket = bucket;
    this.retentionDays = Math.max(1, Number(retentionDays) || DEFAULT_RETENTION_DAYS);
    this.mode = 's3';
    this.client = new S3Client({ region: this.region });
  }

  async ensureRetentionPolicy() {
    try {
      await this.client.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket: this.bucket,
          LifecycleConfiguration: {
            Rules: [
              {
                ID: 'recaply-auto-delete-retention',
                Status: 'Enabled',
                Filter: { Prefix: 'meetings/' },
                Expiration: { Days: this.retentionDays },
                AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
              },
            ],
          },
        })
      );
      return { configured: true, retentionDays: this.retentionDays };
    } catch (err) {
      // Do not block server startup if IAM user lacks s3:PutLifecycleConfiguration
      console.warn(`[Recaply] Could not auto-apply S3 ${this.retentionDays}-day lifecycle rule: ${err.message}`);
      return { configured: false, retentionDays: this.retentionDays, warning: err.message };
    }
  }

  async purgeExpiredRecordings() {
    // Handled natively by AWS S3 Lifecycle Expiration rule
    return { deletedCount: 0, mode: 's3-lifecycle' };
  }

  async initMultipart({ key, contentType = 'video/webm' }) {
    const res = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      })
    );
    return { uploadId: res.UploadId, key, bucket: this.bucket };
  }

  async getPartUploadUrl({ key, uploadId, partNumber }) {
    const cmd = new UploadPartCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: Number(partNumber),
    });
    const url = await getSignedUrl(this.client, cmd, { expiresIn: 900 });
    return { url, partNumber: Number(partNumber) };
  }

  async completeMultipart({ key, uploadId, parts, metadata = {} }) {
    const sorted = [...parts]
      .sort((a, b) => a.PartNumber - b.PartNumber)
      .map((p) => ({ PartNumber: Number(p.PartNumber), ETag: p.ETag }));

    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: sorted },
      })
    );

    // Lossless remux for production S3 WebM files (<= 200 MB) so Duration header, seekbar Cues, and monotonic DTS are always valid
    let remuxedSize = null;
    const rawSize = Number(metadata?.sizeBytes || 0);
    if (key.endsWith('.webm') && (rawSize === 0 || rawSize <= 200 * 1024 * 1024)) {
      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'recaply-remux-'));
      const tmpFile = path.join(tmpDir, 'recording.webm');
      try {
        const obj = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
        await pipeline(obj.Body, fs.createWriteStream(tmpFile));
        const fixedBytes = await remuxWebmForSeeking(tmpFile);
        if (fixedBytes && fixedBytes > 0) {
          await this.client.send(
            new PutObjectCommand({
              Bucket: this.bucket,
              Key: key,
              Body: fs.createReadStream(tmpFile),
              ContentLength: fixedBytes,
              ContentType: 'video/webm',
            })
          );
          remuxedSize = fixedBytes;
        }
      } catch (err) {
        console.warn(`[Recaply] Non-fatal S3 WebM remux skipped for ${key}: ${err.message}`);
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    const completedAt = new Date();
    const expiresAt = new Date(completedAt.getTime() + this.retentionDays * 24 * 60 * 60 * 1000);

    const record = {
      ...metadata,
      ...(remuxedSize ? { sizeBytes: remuxedSize } : {}),
      key,
      bucket: this.bucket,
      s3Uri: `s3://${this.bucket}/${key}`,
      partsCount: sorted.length,
      retentionDays: this.retentionDays,
      completedAt: completedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: `${key}.meta.json`,
        Body: JSON.stringify(record, null, 2),
        ContentType: 'application/json',
      })
    );

    return record;
  }

  async abortMultipart({ key, uploadId }) {
    await this.client.send(
      new AbortMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
      })
    );
  }

  async listRecordings() {
    const listed = await this.client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: 'meetings/',
        MaxKeys: 200,
      })
    );
    const metaKeys = (listed.Contents || [])
      .filter((obj) => obj.Key?.endsWith('.meta.json'))
      .sort((a, b) => (b.LastModified?.getTime() || 0) - (a.LastModified?.getTime() || 0))
      .slice(0, 50);

    const records = await Promise.all(
      metaKeys.map(async (item) => {
        try {
          const obj = await this.client.send(
            new GetObjectCommand({ Bucket: this.bucket, Key: item.Key })
          );
          const text = await obj.Body.transformToString();
          return JSON.parse(text);
        } catch {
          return null;
        }
      })
    );
    return records.filter(Boolean);
  }

  async getPlaybackUrl({ key, download = false }) {
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ...(download ? { ResponseContentDisposition: `attachment; filename="${path.basename(key)}"` } : {}),
    });
    const url = await getSignedUrl(this.client, cmd, { expiresIn: 3600 });
    return { url, expiresIn: 3600 };
  }

  async updateMetadata({ key, patch }) {
    const metaKey = `${key}.meta.json`;
    const obj = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: metaKey }));
    const existing = JSON.parse(await obj.Body.transformToString());
    const updated = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: metaKey,
        Body: JSON.stringify(updated, null, 2),
        ContentType: 'application/json',
      })
    );
    return updated;
  }

  async deleteRecording({ key }) {
    await Promise.all([
      this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })),
      this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: `${key}.meta.json` })),
    ]);
  }
}

export class LocalStorageAdapter {
  constructor({ baseDir, bucket = 'recaply-local-dev', retentionDays = DEFAULT_RETENTION_DAYS }) {
    this.baseDir = path.resolve(baseDir);
    this.partsDir = path.join(this.baseDir, '.multipart');
    this.bucket = bucket;
    this.retentionDays = Math.max(1, Number(retentionDays) || DEFAULT_RETENTION_DAYS);
    this.mode = 'local';
    fs.mkdirSync(this.baseDir, { recursive: true });
    fs.mkdirSync(this.partsDir, { recursive: true });
  }

  async ensureRetentionPolicy() {
    return { configured: true, retentionDays: this.retentionDays };
  }

  async purgeExpiredRecordings(nowMs = Date.now()) {
    const recordings = await this.listRecordings();
    let deletedCount = 0;
    for (const rec of recordings) {
      const expiresMs = rec.expiresAt
        ? Date.parse(rec.expiresAt)
        : Date.parse(rec.completedAt || '') + this.retentionDays * 24 * 60 * 60 * 1000;
      if (!Number.isNaN(expiresMs) && expiresMs <= nowMs) {
        await this.deleteRecording({ key: rec.key });
        deletedCount += 1;
      }
    }
    return { deletedCount, retentionDays: this.retentionDays };
  }

  _safePath(key) {
    const normalized = path.normalize(key).replace(/^(\.\.(\/|\\|$))+/, '');
    const target = path.resolve(this.baseDir, normalized);
    if (!target.startsWith(this.baseDir)) {
      throw new Error('Invalid object key');
    }
    return target;
  }

  async initMultipart({ key }) {
    const uploadId = crypto.randomUUID();
    const dir = path.join(this.partsDir, uploadId);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, 'session.json'), JSON.stringify({ uploadId, key }));
    return { uploadId, key, bucket: this.bucket };
  }

  async getPartUploadUrl({ uploadId, partNumber, baseUrl }) {
    return {
      url: `${baseUrl}/v1/local-upload/${encodeURIComponent(uploadId)}/${Number(partNumber)}`,
      partNumber: Number(partNumber),
    };
  }

  async saveLocalPart({ uploadId, partNumber, buffer }) {
    const dir = path.join(this.partsDir, uploadId);
    const partPath = path.join(dir, `part-${String(partNumber).padStart(6, '0')}`);
    await fsp.writeFile(partPath, buffer);
    const hash = crypto.createHash('md5').update(buffer).digest('hex');
    return `"${hash}"`;
  }

  async completeMultipart({ key, uploadId, parts, metadata = {} }) {
    const dir = path.join(this.partsDir, uploadId);
    const targetPath = this._safePath(key);
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });

    const sorted = [...parts].sort((a, b) => a.PartNumber - b.PartNumber);
    const writeStream = fs.createWriteStream(targetPath);
    let totalBytes = 0;

    for (const part of sorted) {
      const partPath = path.join(dir, `part-${String(part.PartNumber).padStart(6, '0')}`);
      const buf = await fsp.readFile(partPath);
      totalBytes += buf.length;
      writeStream.write(buf);
    }
    await new Promise((resolve, reject) => {
      writeStream.on('finish', resolve);
      writeStream.on('error', reject);
      writeStream.end();
    });

    await fsp.rm(dir, { recursive: true, force: true });

    // Lossless remux via ffmpeg (if installed) so Chrome MediaRecorder WebM gets a valid Duration header & seek cues
    const remuxedSize = await remuxWebmForSeeking(targetPath);
    if (remuxedSize) totalBytes = remuxedSize;

    const completedAt = new Date();
    const expiresAt = new Date(completedAt.getTime() + this.retentionDays * 24 * 60 * 60 * 1000);

    const record = {
      ...metadata,
      key,
      bucket: this.bucket,
      s3Uri: `s3://${this.bucket}/${key}`,
      sizeBytes: totalBytes,
      partsCount: sorted.length,
      retentionDays: this.retentionDays,
      completedAt: completedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };

    await fsp.writeFile(`${targetPath}.meta.json`, JSON.stringify(record, null, 2));
    return record;
  }

  async abortMultipart({ uploadId }) {
    const dir = path.join(this.partsDir, uploadId);
    await fsp.rm(dir, { recursive: true, force: true });
  }

  async listRecordings() {
    const results = [];
    async function walk(dir) {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.name.endsWith('.meta.json')) {
          try {
            const raw = await fsp.readFile(full, 'utf8');
            results.push(JSON.parse(raw));
          } catch {
            // skip malformed metadata
          }
        }
      }
    }
    await walk(this.baseDir);
    return results.sort((a, b) => (b.completedAt || '').localeCompare(a.completedAt || ''));
  }

  async getPlaybackUrl({ key, download = false, baseUrl }) {
    const q = new URLSearchParams({ key, ...(download ? { download: '1' } : {}) });
    return { url: `${baseUrl}/v1/local-media?${q.toString()}`, expiresIn: 3600 };
  }

  resolveLocalFile(key) {
    return this._safePath(key);
  }

  async updateMetadata({ key, patch }) {
    const metaPath = `${this._safePath(key)}.meta.json`;
    const existing = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
    const updated = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    await fsp.writeFile(metaPath, JSON.stringify(updated, null, 2));
    return updated;
  }

  async deleteRecording({ key }) {
    const filePath = this._safePath(key);
    await fsp.rm(filePath, { force: true });
    await fsp.rm(`${filePath}.meta.json`, { force: true });
  }
}

export function createStorageFromEnv(env = process.env) {
  const mode = (env.STORAGE_MODE || 'local').toLowerCase();
  const retentionDays = Number(env.RETENTION_DAYS || DEFAULT_RETENTION_DAYS);
  if (mode === 's3') {
    return new S3StorageAdapter({
      region: env.AWS_REGION || 'us-east-1',
      bucket: env.AWS_S3_BUCKET,
      retentionDays,
    });
  }
  const baseDir = env.LOCAL_STORAGE_DIR || path.resolve(process.cwd(), 'local-s3');
  return new LocalStorageAdapter({
    baseDir,
    bucket: env.AWS_S3_BUCKET || 'recaply-local-dev',
    retentionDays,
  });
}
