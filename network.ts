// 通信が一時的に失敗した時だけ、合計3回まで確かめる。
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export function isTemporaryNetworkError(error: unknown): boolean {
  const e = error as { code?: string | number; status?: number; name?: string; cause?: unknown }
  return !!e && (
    ['EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(String(e.code)) ||
    e.name === 'TimeoutError' || e.name === 'AbortError' || e.name === 'TypeError' ||
    (typeof e.status === 'number' && e.status >= 500 && e.status <= 599) ||
    (!!e.cause && e.cause !== error && isTemporaryNetworkError(e.cause))
  )
}

export async function retryNetwork<T>(operation: () => Promise<T>, wait = pause): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await operation() } catch (error) {
      if (attempt >= 2 || !isTemporaryNetworkError(error)) throw error
      await wait(1000 * (attempt + 1))
    }
  }
}

export async function fetchWithRetry(url: string, init: RequestInit = {}, timeoutMs = 10000): Promise<Response> {
  return retryNetwork(async () => {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    if (response.status >= 500 && response.status <= 599) {
      await response.body?.cancel()
      throw Object.assign(new Error('確認先が一時的に応答できません'), { status: response.status })
    }
    return response
  })
}

export function loginFailureMessage(error: unknown): string {
  return isTemporaryNetworkError(error)
    ? 'Discordに接続できませんでした。3回確かめましたが繋がりません。インターネット接続を確認して、Claude Codeを起動し直してください。'
    : 'Discordの接続設定を確認できませんでした。Botのトークンと設定を見直し、Claude Codeを起動し直してください。分からない場合はまるお塾の窓口へご連絡ください。'
}
