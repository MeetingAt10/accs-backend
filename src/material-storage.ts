import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

// Class material files (#44, decided 12 November 2026: up to 25 MB; PDF, Word, PowerPoint, Excel, plain text, PNG, JPG).
// Files never pass through the API: the browser uploads to S3 with a short-lived signed PUT, and downloads go through a
// short-lived signed GET after the API checks access. The bucket is private (accs-architecture, MATERIALS_BUCKET).

export const materialMaxBytes = 25 * 1024 * 1024
/** Allowed content types and the file extensions each may carry. */
export const materialFileTypes: Readonly<Record<string, readonly string[]>> = {
  'application/pdf': ['pdf'],
  'application/msword': ['doc'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.ms-powerpoint': ['ppt'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
  'application/vnd.ms-excel': ['xls'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'text/plain': ['txt'],
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
}
/** Files sent in Messages: the class material types plus WebP and GIF pictures, up to 10 MB each, five per message. */
export const messageFileTypes: Readonly<Record<string, readonly string[]>> = { ...materialFileTypes, 'image/webp': ['webp'], 'image/gif': ['gif'] }
export const messageFileMaxBytes = 10 * 1024 * 1024
export const messageFilesPerMessage = 5
/** Forum posts also take MP4 and WebM videos, up to 100 MB each, uploaded straight to S3 and never transcoded. */
export const postVideoTypes: Readonly<Record<string, readonly string[]>> = { 'video/mp4': ['mp4'], 'video/webm': ['webm'] }
export const postVideoMaxBytes = 100 * 1024 * 1024
/** Pictures and videos on posts play from the media CDN when it is set up (src/media-cdn.ts). */
export const isPostMedia = (contentType: string) => contentType.startsWith('image/') || contentType in postVideoTypes
/** The extensions and size limit for a file on a post or a message, or undefined when the type is not accepted. */
export function attachedFileRule(contentType: string, onPost: boolean) {
  if (onPost && postVideoTypes[contentType]) return { extensions: postVideoTypes[contentType]!, maxBytes: postVideoMaxBytes }
  const extensions = messageFileTypes[contentType]
  return extensions ? { extensions, maxBytes: messageFileMaxBytes } : undefined
}
/**
 * Files for the proposal's portals (9 December 2026). Each portal keeps its files under its own folder in `materials/`,
 * the only prefix the API may write in the bucket (accs-architecture, the API role's S3 policy):
 * - requests: attachments on a request form, PDF or pictures, 10 MB each, five per request;
 * - laboratory: equipment and damage photos, 10 MB;
 * - archive: capstone papers, PDF only, 20 MB;
 * - news: cover pictures, 10 MB; documents: the class material types, 25 MB.
 */
const pictureTypes: Readonly<Record<string, readonly string[]>> = { 'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/webp': ['webp'] }
export const portalFiles = {
  requests: { types: { 'application/pdf': ['pdf'], ...pictureTypes }, maxBytes: 10 * 1024 * 1024, perRecord: 5 },
  laboratory: { types: pictureTypes, maxBytes: 10 * 1024 * 1024, perRecord: 1 },
  archive: { types: { 'application/pdf': ['pdf'] }, maxBytes: 20 * 1024 * 1024, perRecord: 1 },
  news: { types: pictureTypes, maxBytes: 10 * 1024 * 1024, perRecord: 1 },
  documents: { types: materialFileTypes, maxBytes: materialMaxBytes, perRecord: 1 },
} as const satisfies Record<string, { types: Readonly<Record<string, readonly string[]>>; maxBytes: number; perRecord: number }>
export type PortalFileArea = keyof typeof portalFiles
/** Why a portal file is refused, in words, or undefined when its type, extension and size are allowed. */
export function portalFileProblem(area: PortalFileArea, file: { fileName: string; contentType: string; size: number }) {
  const rule = portalFiles[area]
  const extensions = (rule.types as Readonly<Record<string, readonly string[]>>)[file.contentType]
  const extension = file.fileName.toLowerCase().split('.').pop() ?? ''
  if (!extensions || !extensions.includes(extension)) return `This file type isn't accepted here. Use ${[...new Set(Object.values(rule.types).flat())].map((e) => e.toUpperCase()).join(', ')}.`
  if (!Number.isInteger(file.size) || file.size <= 0) return 'The file is empty.'
  if (file.size > rule.maxBytes) return `The file is larger than ${rule.maxBytes / 1024 / 1024} MB.`
  return undefined
}
/** Where a portal file is stored: materials/<area>/<record ID>/<file ID>/<safe file name>. */
export const portalFileKey = (area: PortalFileArea, recordId: string, fileId: string, fileName: string) => `materials/${area}/${safeFileName(recordId)}/${safeFileName(fileId)}/${safeFileName(fileName)}`
export const uploadUrlSeconds = 600
export const downloadUrlSeconds = 300

export interface MaterialStorage {
  /** A signed PUT that only accepts this exact content type and size. */
  uploadUrl(key: string, contentType: string, size: number): Promise<string>
  /** A signed GET that downloads the file under its original name, or shows it in the browser when `inline` is set. */
  downloadUrl(key: string, fileName: string, inline?: boolean): Promise<string>
  /** The stored object's size and type, or undefined when nothing was uploaded. */
  head(key: string): Promise<{ size: number; contentType?: string } | undefined>
  remove(key: string): Promise<void>
  /** Copies a stored object to another key in the same bucket, keeping its type. */
  copy(from: string, to: string): Promise<void>
}

/** A file name safe for a storage key and a download header: letters, digits, dot, dash and underscore. */
export const safeFileName = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(-100) || 'file'

// WHEN_REQUIRED: by default the SDK signs a CRC32 of the empty body into a presigned PUT, so S3 rejects the browser's real file.
export function createS3MaterialStorage(bucket: string, s3: S3Client = new S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED' })): MaterialStorage {
  return {
    uploadUrl: (key, contentType, size) => getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType, ContentLength: size }), { expiresIn: uploadUrlSeconds, signableHeaders: new Set(['content-type', 'content-length']) }),
    downloadUrl: (key, fileName, inline = false) => getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key, ResponseContentDisposition: `${inline ? 'inline' : 'attachment'}; filename="${safeFileName(fileName)}"` }), { expiresIn: downloadUrlSeconds }),
    async head(key) {
      try {
        const object = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
        return { size: object.ContentLength ?? 0, contentType: object.ContentType }
      } catch (error) {
        if (error instanceof Error && (error.name === 'NotFound' || error.name === 'NoSuchKey')) return undefined
        throw error
      }
    },
    async remove(key) { await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })) },
    async copy(from, to) { await s3.send(new CopyObjectCommand({ Bucket: bucket, CopySource: `${bucket}/${from.split('/').map(encodeURIComponent).join('/')}`, Key: to })) },
  }
}

/** In memory, for local runs and tests: `put` stands in for the browser's upload. */
export function createMemoryMaterialStorage() {
  const objects = new Map<string, { size: number; contentType: string }>()
  return {
    objects,
    put(key: string, size: number, contentType: string) { objects.set(key, { size, contentType }) },
    async uploadUrl(key: string) { return `memory://upload/${key}` },
    async downloadUrl(key: string, fileName: string, inline = false) { return `memory://download/${key}?name=${safeFileName(fileName)}${inline ? '&inline=1' : ''}` },
    async head(key: string) { return objects.get(key) },
    async remove(key: string) { objects.delete(key) },
    async copy(from: string, to: string) { const found = objects.get(from); if (found) objects.set(to, found) },
  } satisfies MaterialStorage & { objects: Map<string, unknown>; put(key: string, size: number, contentType: string): void }
}
