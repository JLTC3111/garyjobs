export type StorageProvider = 'supabase' | 'r2';

export interface StorageRef {
  readonly provider: StorageProvider;
  readonly bucket: string;
  readonly key: string;
}

export interface BucketPolicy {
  provider: StorageProvider;
  bucket: string;
  publicRead: boolean;
}

export interface UploadGrantOptions {
  contentType: string;
  cacheSeconds?: number;
}

export interface UploadOptions extends UploadGrantOptions {
  metadata?: Record<string, string>;
}

export interface SignedUpload {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresInSeconds: number;
}

export interface DownloadOptions {
  signal?: AbortSignal;
}

export interface SignedDownloadOptions {
  expiresInSeconds: number;
  downloadName?: string;
}

export interface ObjectInfo {
  ref: StorageRef;
  sizeBytes: number;
  contentType: string;
  id: string | null;
  version: string | null;
  etag: string | null;
}

export interface WriteReceipt {
  ref: StorageRef;
  id?: string;
  etag?: string;
}

export interface RemovalReceipt {
  ref: StorageRef;
  acknowledged: boolean;
}

export interface StorageAdapter {
  upload(ref: StorageRef, body: Blob | ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>, options: UploadOptions): Promise<WriteReceipt>;
  download(ref: StorageRef, options?: DownloadOptions): Promise<ReadableStream<Uint8Array>>;
  stat(ref: StorageRef): Promise<ObjectInfo>;
  publicUrl(ref: StorageRef): string;
  signUpload(ref: StorageRef, options: UploadGrantOptions): Promise<SignedUpload>;
  signDownload(ref: StorageRef, options: SignedDownloadOptions): Promise<string>;
  copy(source: StorageRef, destination: StorageRef): Promise<WriteReceipt>;
  list?(bucket:string,options?:{cursor?:string;limit?:number}):Promise<{items:{key:string;sizeBytes:number;etag:string;modifiedAt:string}[];cursor:string|null}>;
  remove(ref: StorageRef): Promise<RemovalReceipt>;
}

export type StorageErrorCode = 'invalid_reference' | 'invalid_request' | 'invalid_configuration' |
  'forbidden' | 'provider_unavailable' | 'unsupported_operation' | 'not_found' | 'conflict' |
  'cancelled' | 'file_too_large' | 'provider_error' | 'invalid_response';

export class StorageOperationError extends Error {
  constructor(code: StorageErrorCode, status?: number);
  readonly code: StorageErrorCode;
  readonly status: number | undefined;
}

export function storageRef(provider: StorageProvider, bucket: string, key: string): StorageRef;
export function legacySupabaseRef(bucket: string, key: string): StorageRef;

export function createStorage(config: {
  adapters: Partial<Record<StorageProvider, Partial<StorageAdapter>>>;
  buckets: readonly BucketPolicy[];
}): Readonly<StorageAdapter>;

// The Supabase SDK is supplied by the application and remains its dependency.
export function createSupabaseAdapter(client: {storage: {from(bucket: string): object}}): StorageAdapter;
