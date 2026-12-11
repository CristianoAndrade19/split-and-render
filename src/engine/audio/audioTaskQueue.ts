export function audioAbortError(): DOMException {
  return new DOMException('Processamento de áudio cancelado.', 'AbortError');
}

export function throwIfAudioAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw audioAbortError();
}

export function waitForAudioTask<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(audioAbortError());
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
  });
}

/** Native decode and PCM processing jobs are queued instead of competing for memory/CPU. */
export class AudioTaskQueue {
  private tail: Promise<void> = Promise.resolve();
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const result = this.tail.then(async () => {
      throwIfAudioAborted(signal);
      return await task();
    });
    this.tail = result.then(() => undefined, () => undefined);
    return waitForAudioTask(result, signal);
  }
}

export async function yieldAudioWork(signal?: AbortSignal): Promise<void> {
  throwIfAudioAborted(signal);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  throwIfAudioAborted(signal);
}
