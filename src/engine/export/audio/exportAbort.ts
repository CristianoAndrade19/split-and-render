export function throwIfExportAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
  }
}

/** Bound browser codec/media promises and remove cancellation listeners on every outcome. */
export function waitForExportOperation<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
  timeoutMs = 30_000,
  label = 'O navegador não concluiu a operação de mídia.',
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value as T);
    };
    const onAbort = () => finish(new DOMException('Exportação cancelada pelo usuário.', 'AbortError'));
    // Attach rejection handling even if already cancelled, because the browser operation may finish later.
    operation.then((value) => finish(null, value), (error) => finish(error));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs > 0) timer = setTimeout(() => finish(new Error(label)), timeoutMs);
  });
}

export function waitForExportDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Exportação cancelada pelo usuário.', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new DOMException('Exportação cancelada pelo usuário.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
