/** Structured errors shared by domain services and MCP tools (M01 §9.2). */
export type ErrorCode =
  | 'unauthorized'
  | 'not_found'
  | 'validation'
  | 'stale_snapshot'
  | 'duplicate_action'
  | 'conflict'
  | 'connector_unavailable'
  | 'expired';

export class ActionError extends Error {
  constructor(public code: ErrorCode, message: string, public detail?: Record<string, unknown>) {
    super(message);
    this.name = 'ActionError';
  }
}

export const ERROR_LABEL: Record<ErrorCode, string> = {
  unauthorized: 'Not authorized',
  not_found: 'Record not found',
  validation: 'Validation failed',
  stale_snapshot: 'Data changed since preview',
  duplicate_action: 'Duplicate action',
  conflict: 'Conflicting change',
  connector_unavailable: 'Service unavailable',
  expired: 'Preview expired',
};

export function toActionError(e: unknown): ActionError {
  if (e instanceof ActionError) return e;
  if (e instanceof Error && e.name === 'PermissionError') return new ActionError('unauthorized', e.message);
  return new ActionError('connector_unavailable', e instanceof Error ? e.message : String(e));
}
