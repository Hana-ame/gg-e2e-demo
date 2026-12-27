import type { CanvasState } from './model';

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { error?: unknown };
    if (typeof data.error === 'string' && data.error.trim()) return data.error;
  } catch {
    // Fall through to the status code.
  }
  return `HTTP ${response.status}`;
}

export async function fetchCanvasState(signal?: AbortSignal): Promise<CanvasState> {
  const response = await fetch('/api/state', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    throw new Error(`本地数据库请求失败：${await readErrorMessage(response)}`);
  }
  return (await response.json()) as CanvasState;
}

export async function putCanvasState(
  state: CanvasState,
  options: { keepalive?: boolean } = {},
): Promise<void> {
  const response = await fetch('/api/state', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state),
    keepalive: options.keepalive === true,
  });
  if (!response.ok) {
    throw new Error(`本地数据库保存失败：${await readErrorMessage(response)}`);
  }
}