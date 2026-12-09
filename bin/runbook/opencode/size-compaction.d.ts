export declare const DEFAULT_COMPACT_AT_MIB: number;
export declare const COMPACT_AT_BYTES: number;
export declare const PRIMARY_KIND: string;
export interface CompactionRequest {
  kind: string | undefined;
  sessionID: string | undefined;
  model: string | undefined;
  bytes: number;
  compacting: Set<string>;
}
export declare function shouldCompact(
  request: CompactionRequest,
  limit?: number,
): boolean;
