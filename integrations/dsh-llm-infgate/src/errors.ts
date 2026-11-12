/**
 * Map infgate failures (HTTP status, OpenAI error `type`, message) onto the
 * harness failure codes the retry policy routes on.
 * @module dsh-llm-infgate/errors
 */

import { isContextWindowExceededError, isQuotaExceededError, LlmError, ProviderRequestId } from '@deepseek-ai/dsh-llm'

export function errorCode(status: number | undefined, type: string | undefined, message: string): string {
  if (status === 401 || status === 403 || type === 'authentication_error' || type === 'permission_error') return 'AUTH'
  if (status === 402 || isQuotaExceededError(message)) return 'QUOTA'
  if (status === 429 || type === 'rate_limit_error') return 'RATE_LIMIT'
  if (isContextWindowExceededError(message)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (status === 404) return 'MODEL_NOT_FOUND'
  if (status === 400 || status === 413 || type === 'invalid_request_error') return 'INVALID_REQUEST'
  if ((status !== undefined && status >= 500) || type === 'upstream_error' || type === 'server_error') return 'SERVER'
  return status === undefined ? 'SERVER' : `HTTP_${status}`
}

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after')
  if (raw === null) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1_000
  const at = Date.parse(raw)
  return Number.isFinite(at) && at > Date.now() ? at - Date.now() : undefined
}

export function requestIdOf(headers: Headers): ProviderRequestId | undefined {
  const raw = headers.get('x-infgate-call-id')
  return raw === null || raw.length === 0 ? undefined : ProviderRequestId(raw)
}

/** Build the LlmError for a non-2xx response before streaming began. */
export async function httpError(response: Response): Promise<LlmError> {
  let text = ''
  try {
    text = await response.text()
  } catch {
    // The status alone still classifies the failure.
  }
  let message = text || response.statusText || `HTTP ${response.status}`
  let type: string | undefined
  try {
    const body = JSON.parse(text) as { error?: { message?: string; type?: string } }
    if (typeof body.error?.message === 'string') message = body.error.message
    type = body.error?.type
  } catch {
    // Not JSON: keep the raw body as the message.
  }
  const delay = retryAfterMs(response.headers)
  const requestId = requestIdOf(response.headers)
  return new LlmError(`infgate error: ${message}`, errorCode(response.status, type, message), {
    status: response.status,
    ...delay !== undefined ? { providerRetryAfterMs: delay } : {},
    ...requestId !== undefined ? { requestId } : {},
  })
}
