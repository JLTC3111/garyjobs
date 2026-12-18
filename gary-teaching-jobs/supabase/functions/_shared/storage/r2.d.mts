import type {StorageAdapter} from './index.mjs';

export interface R2Signer {
  sign(input: URL, init: RequestInit & {
    aws: {service: 's3'; region: 'auto'; allHeaders: true; signQuery: boolean};
  }): Promise<Request>;
}

export function createR2Adapter(config: {
  accountId: string;
  signer: R2Signer;
  fetcher?: typeof fetch;
  publicOrigins?: Readonly<Record<string, string>>;
  uploadExpiresInSeconds?: number;
  jurisdiction?: 'default' | 'eu' | 'us' | 'fedramp';
}): StorageAdapter;
