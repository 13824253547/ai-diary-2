import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma.service';
import { labelGeneratedImage } from '../../common/ai-image-label';
import { visibleDiscoveryStories } from '../../common/discovery-visibility';

export const MAX_MATERIAL_PHOTOS_PER_UPLOAD = 12;
export const MAX_MATERIAL_LIBRARY_PHOTOS = 100;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 48 * 1024 * 1024;

export type PhotoAssetUploadMetadata = {
  sourceAssetId: string;
  title: string;
  date?: string;
  filename?: string;
  width?: number;
  height?: number;
};

export type GeneratedPhotoAsset = {
  buffer: Buffer;
  mimeType: string;
  extension: string;
};

export type PhotoAssetUpload = {
  buffer: Buffer;
  mimetype: string;
};

export type DiaryPhotoUpload = {
  photoId: string;
  buffer: Buffer;
  mimeType: string;
  date?: string;
};

export type DiaryPhotoDeleteHook = {
  beforeCommit: (tx: Prisma.TransactionClient, diaryId: string) => Promise<void>;
  afterCommit: () => Promise<void>;
  rollback: () => Promise<void>;
};

export class PhotoAssetError extends Error {
  constructor(
    readonly code: 'invalid_input' | 'limit_exceeded' | 'not_found' | 'asset_unreadable' | 'storage_failed',
    message: string,
  ) {
    super(message);
  }
}

function detectImage(buffer: Buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  }
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mimeType: 'image/png', extension: 'png' };
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return { mimeType: 'image/webp', extension: 'webp' };
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buffer.toString('ascii', 8, 12);
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) {
      return { mimeType: 'image/heic', extension: 'heic' };
    }
  }
  throw new PhotoAssetError('asset_unreadable', '照片内容无法识别，请重新选择照片。');
}

function isMetadata(value: unknown): value is PhotoAssetUploadMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.sourceAssetId === 'string'
    && item.sourceAssetId.trim().length > 0
    && item.sourceAssetId.length <= 191
    && typeof item.title === 'string'
    && item.title.trim().length > 0
    && item.title.length <= 255
    && (item.date === undefined || (typeof item.date === 'string' && item.date.length <= 32))
    && (item.filename === undefined || (typeof item.filename === 'string' && item.filename.length <= 255))
    && (item.width === undefined || (Number.isSafeInteger(item.width) && Number(item.width) > 0 && Number(item.width) <= 50_000))
    && (item.height === undefined || (Number.isSafeInteger(item.height) && Number(item.height) > 0 && Number(item.height) <= 50_000));
}

@Injectable()
export class PhotoAssetService {
  private readonly logger = new Logger(PhotoAssetService.name);
  private readonly root = resolve(
    process.env.PHOTO_ASSET_STORAGE_DIR?.trim() || join(process.cwd(), 'var', 'photo-assets'),
  );

  constructor(private readonly prisma: PrismaService) {}

  async listMaterials(ownerUserId: string) {
    const records = await this.prisma.materialPhoto.findMany({
      where: { ownerUserId },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    return records.map(record => this.toAssetContract(record));
  }

  async deleteAccountAssets(ownerUserId: string) {
    if (!ownerUserId.trim()) throw new PhotoAssetError('invalid_input', '账号标识无效。');
    const key = this.ownerKey(ownerUserId);
    await Promise.all([
      rm(join(this.root, 'materials', key), { recursive: true, force: true }),
      rm(join(this.root, 'diaries', key), { recursive: true, force: true }),
    ]);
  }

  async assertMaterialCapacity(ownerUserId: string) {
    const count = await this.prisma.materialPhoto.count({ where: { ownerUserId } });
    if (count >= MAX_MATERIAL_LIBRARY_PHOTOS) {
      throw new PhotoAssetError('limit_exceeded', `素材库最多保存 ${MAX_MATERIAL_LIBRARY_PHOTOS} 张照片，请先删除部分素材。`);
    }
  }

  async uploadMaterials(
    ownerUserId: string,
    uploads: PhotoAssetUpload[],
    metadata: PhotoAssetUploadMetadata[],
  ) {
    if (!Array.isArray(uploads) || uploads.length < 1 || uploads.length > MAX_MATERIAL_PHOTOS_PER_UPLOAD
      || !Array.isArray(metadata) || metadata.length !== uploads.length
      || metadata.some(item => !isMetadata(item))) {
      throw new PhotoAssetError('invalid_input', `请选择 1 至 ${MAX_MATERIAL_PHOTOS_PER_UPLOAD} 张照片。`);
    }

    let totalBytes = 0;
    const prepared = uploads.map((upload, index) => {
      if (!upload || !Buffer.isBuffer(upload.buffer) || upload.buffer.length === 0) {
        throw new PhotoAssetError('asset_unreadable', '所选照片没有完整上传。');
      }
      if (upload.buffer.length > MAX_PHOTO_BYTES) {
        throw new PhotoAssetError('limit_exceeded', '单张照片不能超过 10 MB。');
      }
      totalBytes += upload.buffer.length;
      return {
        metadata: metadata[index],
        buffer: upload.buffer,
        image: detectImage(upload.buffer),
        id: randomUUID(),
        temporaryPath: join(this.root, '.staging', `${randomUUID()}.tmp`),
        destination: '',
      };
    });
    if (totalBytes > MAX_UPLOAD_BYTES) {
      throw new PhotoAssetError('limit_exceeded', '本次照片总量不能超过 48 MB。');
    }

    const movedPaths: string[] = [];
    try {
      for (const item of prepared) {
        item.destination = this.materialPath(ownerUserId, item.id, item.image.extension);
        await mkdir(join(this.root, '.staging'), { recursive: true, mode: 0o700 });
        await mkdir(join(this.root, 'materials', this.ownerKey(ownerUserId)), { recursive: true, mode: 0o700 });
        await writeFile(item.temporaryPath, item.buffer, { flag: 'wx', mode: 0o600 });
      }

      await this.prisma.$transaction(async tx => {
        await tx.$executeRaw`
          INSERT INTO MaterialPhotoQuota (ownerUserId, photoCount, updatedAt)
          VALUES (${ownerUserId}, 0, NOW(3))
          ON DUPLICATE KEY UPDATE ownerUserId = VALUES(ownerUserId)
        `;
        await tx.$queryRaw`
          SELECT ownerUserId FROM MaterialPhotoQuota
          WHERE ownerUserId = ${ownerUserId}
          FOR UPDATE
        `;

        const currentCount = await tx.materialPhoto.count({ where: { ownerUserId } });
        if (currentCount + prepared.length > MAX_MATERIAL_LIBRARY_PHOTOS) {
          throw new PhotoAssetError('limit_exceeded', `素材库最多保存 ${MAX_MATERIAL_LIBRARY_PHOTOS} 张照片，请先删除部分素材。`);
        }

        const rows = [];
        for (const item of prepared) {
          await rename(item.temporaryPath, item.destination);
          movedPaths.push(item.destination);
          rows.push({
            id: item.id,
            ownerUserId,
            sourceAssetId: item.metadata.sourceAssetId,
            filePath: this.relativePath(item.destination),
            filename: item.metadata.filename?.trim() || `${item.id}.${item.image.extension}`,
            mimeType: item.image.mimeType,
            size: item.buffer.length,
            title: item.metadata.title.trim(),
            date: item.metadata.date,
            width: item.metadata.width,
            height: item.metadata.height,
          });
        }
        if (rows.length) {
          await tx.materialPhoto.createMany({ data: rows });
          await tx.materialPhotoQuota.update({
            where: { ownerUserId },
            data: { photoCount: currentCount + prepared.length },
          });
        }
      });

    } catch (error) {
      await Promise.all([
        ...prepared.map(item => rm(item.temporaryPath, { force: true }).catch(() => undefined)),
        ...movedPaths.map(path => rm(path, { force: true }).catch(() => undefined)),
      ]);
      if (error instanceof PhotoAssetError) throw error;
      throw new PhotoAssetError('storage_failed', '照片没有成功保存，请稍后重试。');
    }

    await Promise.all(prepared.map(item => rm(item.temporaryPath, { force: true })));
    const records = await this.prisma.materialPhoto.findMany({
      where: {
        ownerUserId,
        id: { in: prepared.map(item => item.id) },
      },
    });
    const byId = new Map(records.map(record => [record.id, record]));
    return prepared.map(item => {
      const record = byId.get(item.id);
      if (!record) throw new PhotoAssetError('storage_failed', '照片保存结果缺失，请重试。');
      return this.toAssetContract(record);
    });
  }

  async findGeneratedMaterial(ownerUserId: string, requestId: string) {
    const record = await this.prisma.materialPhoto.findFirst({
      where: { ownerUserId, generationRequestId: requestId },
    });
    return record ? this.toAssetContract(record) : undefined;
  }

  async saveGeneratedMaterial(
    ownerUserId: string,
    requestId: string,
    description: string,
    image: GeneratedPhotoAsset,
  ) {
    const existing = await this.findGeneratedMaterial(ownerUserId, requestId);
    if (existing) return existing;

    const labelledBuffer = await labelGeneratedImage(image.buffer, requestId);
    const [asset] = await this.uploadMaterials(ownerUserId, [{
      buffer: labelledBuffer,
      mimetype: image.mimeType,
    }], [{
      sourceAssetId: requestId,
      title: description.slice(0, 255) || 'AI 配图',
      date: new Date().toISOString().slice(0, 10).replaceAll('-', '.'),
      filename: `generated-${requestId}.${image.extension}`,
    }]);
    if (!asset) throw new PhotoAssetError('storage_failed', '生成图片没有成功保存。');

    try {
      const updated = await this.prisma.materialPhoto.update({
        where: { id: asset.id },
        data: {
          generationRequestId: requestId,
          generationPrompt: description,
          generationSource: 'ark-seedream',
        },
      });
      return this.toAssetContract(updated);
    } catch {
      await this.deleteMaterials(ownerUserId, [asset.id]).catch(() => undefined);
      const raced = await this.findGeneratedMaterial(ownerUserId, requestId).catch(() => undefined);
      if (raced) return raced;
      throw new PhotoAssetError('storage_failed', '生成图片没有成功保存，请稍后重试。');
    }
  }

  async deleteMaterials(ownerUserId: string, photoIds: string[]) {
    if (!Array.isArray(photoIds) || photoIds.length < 1 || photoIds.length > MAX_MATERIAL_LIBRARY_PHOTOS
      || photoIds.some(id => typeof id !== 'string' || !id.trim())
      || new Set(photoIds).size !== photoIds.length) {
      throw new PhotoAssetError('invalid_input', '删除请求中的照片无效。');
    }

    let filePaths: string[] = [];
    await this.prisma.$transaction(async tx => {
      await tx.$executeRaw`
        INSERT INTO MaterialPhotoQuota (ownerUserId, photoCount, updatedAt)
        VALUES (${ownerUserId}, 0, NOW(3))
        ON DUPLICATE KEY UPDATE ownerUserId = VALUES(ownerUserId)
      `;
      await tx.$queryRaw`
        SELECT ownerUserId FROM MaterialPhotoQuota
        WHERE ownerUserId = ${ownerUserId}
        FOR UPDATE
      `;
      const records = await tx.materialPhoto.findMany({
        where: { ownerUserId, id: { in: photoIds } },
      });
      if (records.length !== photoIds.length) {
        throw new PhotoAssetError('not_found', '部分素材不存在或不属于当前设备。');
      }
      filePaths = records.map(record => this.absolutePath(record.filePath));
      await tx.materialPhoto.deleteMany({ where: { ownerUserId, id: { in: photoIds } } });
      const count = await tx.materialPhoto.count({ where: { ownerUserId } });
      await tx.materialPhotoQuota.update({
        where: { ownerUserId },
        data: { photoCount: count },
      });
    });
    await Promise.all(filePaths.map(path => rm(path, { force: true })));
    return { deletedPhotoIds: photoIds };
  }

  async ensureDiaryPhotoCopies(
    ownerUserId: string,
    diaryId: string,
    photoIds: string[],
    uploads: DiaryPhotoUpload[] = [],
    allowMissing = false,
  ) {
    const ids = [...new Set(photoIds)];
    if (!ids.length) return;
    const createdPaths: string[] = [];
    try {
      await this.prisma.$transaction(tx =>
        this.ensureDiaryPhotoCopiesInTransaction(tx, ownerUserId, diaryId, ids, uploads, createdPaths, allowMissing));
    } catch (error) {
      await this.removeCreatedCopies(createdPaths);
      if (error instanceof PhotoAssetError) throw error;
      throw new PhotoAssetError('storage_failed', '日记照片副本没有成功保存。');
    }
  }

  createDiaryPhotoSaveHook(ownerUserId: string, photoIds: string[], uploads: DiaryPhotoUpload[] = []) {
    const createdPaths: string[] = [];
    return {
      beforeCommit: (tx: Prisma.TransactionClient, diaryId: string) =>
        this.ensureDiaryPhotoCopiesInTransaction(
          tx,
          ownerUserId,
          diaryId,
          [...new Set(photoIds)],
          uploads,
          createdPaths,
        ),
      rollback: () => this.removeCreatedCopies(createdPaths),
    };
  }

  createDiaryPhotoDeleteHook(ownerUserId: string, diaryId: string): DiaryPhotoDeleteHook {
    const diaryDirectory = join(
      this.root,
      'diaries',
      this.ownerKey(ownerUserId),
      this.key(diaryId),
    );
    let filePaths: string[] = [];

    return {
      beforeCommit: async (tx, targetDiaryId) => {
        if (targetDiaryId !== diaryId) {
          throw new PhotoAssetError('invalid_input', '删除日记标识不匹配。');
        }
        const copies = await tx.diaryPhotoCopy.findMany({
          where: { ownerUserId, diaryId },
          select: { filePath: true },
        });
        filePaths = copies.flatMap(copy => {
          const absolutePath = this.absolutePath(copy.filePath);
          return absolutePath.startsWith(`${diaryDirectory}/`) ? [absolutePath] : [];
        });
        await tx.diaryPhotoCopy.deleteMany({ where: { ownerUserId, diaryId } });
      },
      afterCommit: async () => {
        try {
          await Promise.all(filePaths.map(path => rm(path, { force: true })));
          await rm(diaryDirectory, { recursive: true, force: true });
        } catch {
          this.logger.error('Diary photo copy cleanup failed after diary deletion.');
        }
      },
      rollback: async () => {
        filePaths = [];
      },
    };
  }

  private async ensureDiaryPhotoCopiesInTransaction(
    tx: Prisma.TransactionClient,
    ownerUserId: string,
    diaryId: string,
    photoIds: string[],
    uploads: DiaryPhotoUpload[],
    createdPaths: string[],
    allowMissing = false,
  ) {
    if (!photoIds.length) return;
    const uploadByPhotoId = new Map<string, DiaryPhotoUpload>();
    let uploadBytes = 0;
    for (const upload of uploads) {
      if (!photoIds.includes(upload.photoId) || uploadByPhotoId.has(upload.photoId)
        || !Buffer.isBuffer(upload.buffer) || upload.buffer.length === 0) {
        throw new PhotoAssetError('invalid_input', '日记照片上传内容与引用不匹配。');
      }
      if (upload.buffer.length > MAX_PHOTO_BYTES) {
        throw new PhotoAssetError('limit_exceeded', '单张照片不能超过 10 MB。');
      }
      uploadBytes += upload.buffer.length;
      uploadByPhotoId.set(upload.photoId, upload);
    }
    if (uploadBytes > MAX_UPLOAD_BYTES) {
      throw new PhotoAssetError('limit_exceeded', '本次照片总量不能超过 48 MB。');
    }

    await tx.$executeRaw`
      INSERT INTO MaterialPhotoQuota (ownerUserId, photoCount, updatedAt)
      VALUES (${ownerUserId}, 0, NOW(3))
      ON DUPLICATE KEY UPDATE ownerUserId = VALUES(ownerUserId)
    `;
    await tx.$queryRaw`
      SELECT ownerUserId FROM MaterialPhotoQuota
      WHERE ownerUserId = ${ownerUserId}
      FOR UPDATE
    `;
    const existing = await tx.diaryPhotoCopy.findMany({
      where: { ownerUserId, diaryId, photoId: { in: photoIds } },
    });
    const existingIds = new Set(existing.map(item => item.photoId));
    const missingIds = photoIds.filter(id => !existingIds.has(id));
    if (!missingIds.length) return;

    const materialIds = missingIds.filter(id => !uploadByPhotoId.has(id));
    const directMaterials = materialIds.length
      ? await tx.materialPhoto.findMany({
          where: { ownerUserId, id: { in: materialIds } },
        })
      : [];
    const materialById = new Map(directMaterials.map(material => [material.id, material]));
    const sourceIds = materialIds.filter(id => !materialById.has(id));
    const sourceMaterials = sourceIds.length
      ? await tx.materialPhoto.findMany({
          where: { ownerUserId, sourceAssetId: { in: sourceIds } },
        })
      : [];
    const materialBySourceId = new Map<string, (typeof sourceMaterials)[number]>();
    const ambiguousSourceIds = new Set<string>();
    for (const material of sourceMaterials) {
      if (materialBySourceId.has(material.sourceAssetId)) ambiguousSourceIds.add(material.sourceAssetId);
      else materialBySourceId.set(material.sourceAssetId, material);
    }

    const rows = [];
    for (const photoId of missingIds) {
      const upload = uploadByPhotoId.get(photoId);
      const material = materialById.get(photoId)
        ?? (ambiguousSourceIds.has(photoId) ? undefined : materialBySourceId.get(photoId));
      if (!upload && !material) {
        if (allowMissing) continue;
        throw new PhotoAssetError('asset_unreadable', '部分日记照片无法读取，请重新选择后保存。');
      }

      const image = upload ? detectImage(upload.buffer) : undefined;
      const extension = image?.extension ?? material?.filePath.split('.').pop() ?? 'img';
      const destination = this.diaryPath(ownerUserId, diaryId, photoId, extension);
      await mkdir(join(this.root, 'diaries', this.ownerKey(ownerUserId), this.key(diaryId)), {
        recursive: true,
        mode: 0o700,
      });
      if (upload && image) {
        await writeFile(destination, upload.buffer, { flag: 'wx', mode: 0o600 });
      } else if (material) {
        try {
          const source = this.absolutePath(material.filePath);
          const buffer = await readFile(source);
          if (buffer.length !== material.size) {
            throw new PhotoAssetError('asset_unreadable', '素材原图已损坏，无法保存日记副本。');
          }
          await copyFile(source, destination);
        } catch (error) {
          await rm(destination, { force: true }).catch(() => undefined);
          if (allowMissing && error instanceof PhotoAssetError && error.code === 'asset_unreadable') continue;
          if (error instanceof PhotoAssetError) throw error;
          if (allowMissing) continue;
          throw new PhotoAssetError('asset_unreadable', '素材原图暂时无法读取，无法保存日记副本。');
        }
      }
      createdPaths.push(destination);
      rows.push({
        id: randomUUID(),
        ownerUserId,
        diaryId,
        photoId,
        filePath: this.relativePath(destination),
        filename: material?.filename ?? `${photoId}.${image?.extension ?? 'img'}`,
        mimeType: image?.mimeType ?? material!.mimeType,
        size: upload?.buffer.length ?? material!.size,
        title: material?.title ?? photoId,
        date: material?.date ?? upload?.date ?? null,
        width: material?.width ?? null,
        height: material?.height ?? null,
      });
    }
    if (rows.length) {
      await tx.diaryPhotoCopy.createMany({ data: rows, skipDuplicates: true });
    }
  }

  private async removeCreatedCopies(paths: string[]) {
    await Promise.all(paths.map(path => rm(path, { force: true }).catch(() => undefined)));
    paths.length = 0;
  }

  async listDiaryPhotoCopies(ownerUserId: string, diaryId: string) {
    const rows = await this.prisma.diaryPhotoCopy.findMany({
      where: { ownerUserId, diaryId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(row => this.toAssetContract(row));
  }

  async listDiaryPhotoCopiesForDiaries(ownerUserId: string, diaryIds: string[]) {
    if (!Array.isArray(diaryIds) || diaryIds.length < 1 || diaryIds.length > 100
      || diaryIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 191)
      || new Set(diaryIds).size !== diaryIds.length) {
      throw new PhotoAssetError('invalid_input', '日记照片查询参数无效。');
    }
    const diaries = await this.prisma.diary.findMany({
      where: { ownerUserId, id: { in: diaryIds } },
      select: { id: true, photoIds: true },
    });
    for (const diary of diaries) {
      const photoIds = Array.isArray(diary.photoIds)
        ? diary.photoIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : [];
      if (!photoIds.length) continue;
      await this.ensureDiaryPhotoCopies(ownerUserId, diary.id, photoIds, [], true);
    }

    const rows = await this.prisma.diaryPhotoCopy.findMany({
      where: { ownerUserId, diaryId: { in: diaryIds } },
      orderBy: [{ diaryId: 'asc' }, { createdAt: 'asc' }],
    });
    const materials = rows.length ? await this.prisma.materialPhoto.findMany({
      where: { ownerUserId, id: { in: [...new Set(rows.map(row => row.photoId))] } },
    }) : [];
    const materialById = new Map(materials.map(material => [material.id, material]));
    return rows.map(row => ({
      ...this.toAssetContract(row),
      id: row.photoId,
      sourceAssetId: row.photoId,
      diaryId: row.diaryId,
      generationRequestId: materialById.get(row.photoId)?.generationRequestId ?? undefined,
      generationSource: materialById.get(row.photoId)?.generationSource ?? undefined,
    }));
  }

  async readDiaryPhotoCopy(ownerUserId: string, diaryId: string, photoId: string) {
    const row = await this.prisma.diaryPhotoCopy.findFirst({
      where: { ownerUserId, diaryId, photoId },
    });
    if (!row) throw new PhotoAssetError('not_found', '日记照片不存在。');
    return this.readFile(row.filePath, row.mimeType);
  }

  async readDiscoveryPhotoCopy(storyId: string, photoId: string, viewerId: string) {
    const story = await this.prisma.discoveryStory.findFirst({
      where: {
        id: storyId,
        ...await visibleDiscoveryStories(this.prisma, viewerId),
      },
      select: {
        ownerUserId: true,
        sourceDiaryId: true,
        sourceDiaryVersion: true,
        publicPhotoIds: true,
      },
    });
    const publicPhotoIds = Array.isArray(story?.publicPhotoIds)
      ? story.publicPhotoIds.filter((id): id is string => typeof id === 'string')
      : [];
    if (!story?.sourceDiaryId
      || !story.sourceDiaryVersion
      || !publicPhotoIds.includes(photoId)) {
      throw new PhotoAssetError('not_found', '公开故事照片不存在。');
    }

    const diary = await this.prisma.diary.findFirst({
      where: {
        id: story.sourceDiaryId,
        ownerUserId: story.ownerUserId,
        version: story.sourceDiaryVersion,
        privacy: { not: 'private' },
      },
      select: { privacy: true },
    });
    if (!diary || diary.privacy === 'anonymous') {
      throw new PhotoAssetError('not_found', '公开故事照片不存在。');
    }

    const row = await this.prisma.diaryPhotoCopy.findFirst({
      where: {
        ownerUserId: story.ownerUserId,
        diaryId: story.sourceDiaryId,
        photoId,
      },
    });
    if (!row) throw new PhotoAssetError('not_found', '公开故事照片不存在。');
    return this.readFile(row.filePath, row.mimeType);
  }

  async readAnyDiaryPhotoCopy(ownerUserId: string, photoId: string) {
    const rows = await this.prisma.diaryPhotoCopy.findMany({
      where: { ownerUserId, photoId },
      orderBy: { createdAt: 'asc' },
    });
    if (!rows.length) throw new PhotoAssetError('not_found', '日记照片不存在。');
    for (const row of rows) {
      try {
        return { buffer: await readFile(this.absolutePath(row.filePath)), mimeType: row.mimeType };
      } catch {
        continue;
      }
    }
    throw new PhotoAssetError('asset_unreadable', '日记照片副本暂时无法读取。');
  }

  async readMaterialPhoto(ownerUserId: string, photoId: string) {
    const row = await this.prisma.materialPhoto.findFirst({ where: { ownerUserId, id: photoId } });
    if (!row) throw new PhotoAssetError('not_found', '照片素材不存在。');
    const file = await this.readFile(row.filePath, row.mimeType);
    if (!row.generationRequestId || row.generationSource === 'mock') return file;
    try {
      return { ...file, buffer: await labelGeneratedImage(file.buffer, row.id) };
    } catch {
      throw new PhotoAssetError('asset_unreadable', 'AI图片标识处理失败，请稍后重试。');
    }
  }

  private async readFile(filePath: string, mimeType: string) {
    try {
      return { buffer: await readFile(this.absolutePath(filePath)), mimeType };
    } catch {
      throw new PhotoAssetError('asset_unreadable', '照片文件暂时无法读取。');
    }
  }

  private toAssetContract(record: {
    id: string;
    sourceAssetId?: string;
    photoId?: string;
    title: string;
    date: string | null;
    filename: string;
    mimeType: string;
    size: number;
    width: number | null;
    height: number | null;
    generationRequestId?: string | null;
    generationPrompt?: string | null;
    generationSource?: string | null;
    createdAt: Date;
  }) {
    return {
      id: record.id,
      sourceAssetId: record.sourceAssetId ?? record.photoId ?? record.id,
      title: record.title,
      date: record.date ?? '',
      filename: record.filename,
      mimeType: record.mimeType,
      size: record.size,
      width: record.width ?? undefined,
      height: record.height ?? undefined,
      generationRequestId: record.generationRequestId ?? undefined,
      generationPrompt: record.generationPrompt ?? undefined,
      generationSource: record.generationSource ?? undefined,
      createdAt: record.createdAt.toISOString(),
    };
  }

  private ownerKey(ownerUserId: string) {
    return this.key(ownerUserId);
  }

  private key(value: string) {
    return Buffer.from(value).toString('base64url');
  }

  private relativePath(absolutePath: string) {
    return absolutePath.slice(this.root.length + 1);
  }

  private absolutePath(filePath: string) {
    const absolutePath = resolve(this.root, filePath);
    if (!absolutePath.startsWith(`${this.root}/`)) {
      throw new PhotoAssetError('asset_unreadable', '照片存储路径无效。');
    }
    return absolutePath;
  }

  private materialPath(ownerUserId: string, photoId: string, extension: string) {
    return join(this.root, 'materials', this.ownerKey(ownerUserId), `${photoId}.${extension}`);
  }

  private diaryPath(ownerUserId: string, diaryId: string, photoId: string, extension: string) {
    return join(
      this.root,
      'diaries',
      this.ownerKey(ownerUserId),
      this.key(diaryId),
      `${this.key(photoId)}.${extension}`,
    );
  }
}
