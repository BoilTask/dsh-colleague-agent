export class ChannelError extends Error {
  constructor(message, { outcome = null, code = null, cause, outbound = null, platform = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ChannelError';
    this.outcome = outcome ?? (outbound?.status === 'unknown' ? 'unknown' : 'failed');
    this.code = code;
    this.outbound = outbound ? { ...outbound } : null;
    this.status = this.outbound?.status ?? null;
    this.reasonKind = this.outbound?.reasonKind ?? null;
    this.platform = platform;
  }
}

export function isChannelError(error) {
  return error instanceof ChannelError;
}

export function channelErrorOutcome(error) {
  if (!(error instanceof ChannelError)) return 'unknown';
  return error.outcome === 'failed' ? 'failed' : 'unknown';
}

export const DEFAULT_CHANNEL_PLATFORM = 'feishu';
