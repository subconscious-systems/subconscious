export declare const COMPRESS_OVER_BYTES: number;
export declare const PROVIDER_ID: string;
export declare const RESEND_STATUSES: Set<number>;
export declare const RESEND_TIMEOUT_MS: number;
export type Encoding = 'zstd' | 'gzip';
export declare function availableEncodings(lib?: object): Encoding[];
export declare function chooseEncoding(
  flag: string | undefined,
  available?: string[],
): Encoding | null;
export declare function compress(
  body: string | Uint8Array,
  encoding: string,
): Promise<Buffer>;
export declare function decompress(
  bytes: Uint8Array,
  encoding: string,
): Promise<Buffer>;
export interface RequestCompression {
  readonly encoding: Encoding | null;
  compressRequest(input: {
    providerID: string | undefined;
    request: Request;
    body: string;
  }): Promise<Request | null>;
  resendIdentity(input: {
    providerID: string | undefined;
    request: Request;
    response: Response;
  }): Promise<Response | null>;
}
export declare function createRequestCompression(options?: {
  flag?: string | undefined;
  available?: string[];
  threshold?: number;
  fetch?: typeof fetch;
  resendTimeoutMs?: number;
}): RequestCompression;
