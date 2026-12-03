import { getAdminToken } from './adminSession';

export interface SystemLockState {
  active: boolean;
  updatedAt?: string;
}

const SYSTEM_LOCK_READ_PATH = '/api/v1/system-lock';
const SYSTEM_LOCK_WRITE_PATH = '/api/v1/admin/system-lock';
const SYSTEM_LOCK_POLL_MS = 5000;

let currentLock: SystemLockState = { active: false };

export function getSystemLock(): SystemLockState {
  return currentLock;
}

async function fetchSystemLock(): Promise<SystemLockState> {
  const response = await fetch(SYSTEM_LOCK_READ_PATH, { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`Sistem kilidi okunamadı (${response.status})`);
  }
  const data = await response.json();
  return { active: data?.active === true, updatedAt: data?.updatedAt ?? undefined };
}

export function subscribeToSystemLock(onUpdate: (state: SystemLockState) => void): () => void {
  let stopped = false;

  const refresh = async () => {
    try {
      currentLock = await fetchSystemLock();
    } catch (err) {
      console.warn('Sistem kilidi durumu alınamadı, son bilinen durum korunuyor:', err);
      return;
    }
    if (!stopped) onUpdate(currentLock);
  };

  void refresh();
  const timer = window.setInterval(refresh, SYSTEM_LOCK_POLL_MS);

  return () => {
    stopped = true;
    window.clearInterval(timer);
  };
}

export async function setSystemLock(active: boolean): Promise<void> {
  const token = getAdminToken();
  if (!token) {
    throw new Error('Yönetici oturumu bulunamadı. Yeniden giriş yapın.');
  }
  const response = await fetch(SYSTEM_LOCK_WRITE_PATH, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ active }),
  });
  if (!response.ok) {
    throw new Error(`Sistem kilidi kaydedilemedi (${response.status})`);
  }
  const data = await response.json();
  currentLock = { active: data?.active === true, updatedAt: data?.updatedAt ?? undefined };
}
