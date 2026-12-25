import { User, Cheque, Fournisseur, Budget, AuditLogItem, NotificationItem, RapportStats, BackupInfo, BackupData, ImportSummary } from './types';

const API_BASE = '/api';
const TOKEN_KEY = 'cs_token';
const UNAUTHORIZED_EVENT = 'cs:unauthorized';

function getAuthHeader(): Record<string, string> {
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) {
    return { Authorization: `Bearer ${token}` };
  }
  return {};
}

export function onUnauthorized(handler: () => void): () => void {
  window.addEventListener(UNAUTHORIZED_EVENT, handler);
  return () => window.removeEventListener(UNAUTHORIZED_EVENT, handler);
}

function clearSession(): void {
  localStorage.removeItem(TOKEN_KEY);
  window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
}

/**
 * Toutes les requêtes authentifiées passent par ici.
 * Si le serveur répond 401 (jeton expiré, révoqué, ou mot de passe changé),
 * le jeton est oublié et l'application revient à l'écran de connexion au lieu
 * d'afficher un écran vide.
 */
async function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { ...(init.headers || {}), ...getAuthHeader() },
    credentials: 'include'
  });
  if (res.status === 401) {
    clearSession();
  }
  return res;
}

export async function checkCurrentAuth(): Promise<User | null> {
  try {
    const res = await fetch(`${API_BASE}/me`, {
      headers: getAuthHeader(),
      credentials: 'include'
    });
    if (res.ok) {
      const data = await res.json();
      if (data.success && data.user) return data.user;
    }
    if (res.status === 401) {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch (err) {
    console.warn('Erreur vérification auth:', err);
  }
  return null;
}

export async function loginUser(username: string, password: string): Promise<{ success: boolean; user?: User; message?: string; token?: string }> {
  const res = await fetch(`${API_BASE}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
    credentials: 'include'
  });
  const data = await res.json();
  if (data.success && data.token) {
    localStorage.setItem(TOKEN_KEY, data.token);
  }
  return data;
}

export async function logoutUser(): Promise<void> {
  await authedFetch('/logout', { method: 'POST' });
  localStorage.removeItem(TOKEN_KEY);
}

/**
 * Change le mot de passe de l'utilisateur connecté.
 * Le serveur renvoie un nouveau jeton pour ne pas déconnecter la personne.
 */
export async function changeMyPassword(currentPassword: string, newPassword: string): Promise<{ success: boolean; error?: string }> {
  const res = await authedFetch('/me/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentPassword, newPassword })
  });
  const data = await res.json().catch(() => ({}));
  if (data.success && data.token) {
    localStorage.setItem(TOKEN_KEY, data.token);
  }
  return data;
}

/** Réinitialisation du mot de passe d'un autre compte (administrateur). */
export async function resetUserPassword(id: number, newPassword: string): Promise<{ success: boolean; error?: string }> {
  const res = await authedFetch(`/users/${id}/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ newPassword })
  });
  const data = await res.json().catch(() => ({}));
  if (data.success && data.token) {
    localStorage.setItem(TOKEN_KEY, data.token);
  }
  return data;
}

export async function fetchCheques(): Promise<Cheque[]> {
  const res = await authedFetch('/cheques');
  if (!res.ok) throw new Error('Erreur chargement chèques');
  return res.json();
}

export async function createCheque(formData: FormData): Promise<{ success: boolean; cheque?: Cheque }> {
  const res = await authedFetch('/cheques', { method: 'POST', body: formData });
  return res.json();
}

export async function updateChequeStatus(id: number, statut: string, datePaiementReel?: string): Promise<{ success: boolean; cheque?: Cheque }> {
  const res = await authedFetch(`/cheques/${id}/statut`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ statut, datePaiementReel })
  });
  return res.json();
}

export async function deleteCheque(id: number): Promise<{ success: boolean }> {
  const res = await authedFetch(`/cheques/${id}`, { method: 'DELETE' });
  return res.json();
}

/**
 * Les photos de chèques ne sont plus servies depuis un dossier public : elles
 * sont récupérées avec le jeton, puis affichées via une URL locale (blob).
 */
export async function fetchChequePhotoUrl(filename: string): Promise<string> {
  const res = await authedFetch(`/uploads/${encodeURIComponent(filename)}`);
  if (!res.ok) throw new Error('Photo indisponible');
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function fetchFournisseurs(): Promise<Fournisseur[]> {
  const res = await authedFetch('/fournisseurs');
  if (!res.ok) throw new Error('Erreur chargement fournisseurs');
  return res.json();
}

export async function createFournisseur(data: { nom: string; telephone: string; adresse: string }): Promise<{ success: boolean; fournisseur?: Fournisseur }> {
  const res = await authedFetch('/fournisseurs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  return res.json();
}

export async function fetchBudget(month: number, year: number): Promise<Budget> {
  const res = await authedFetch(`/budget/${month}/${year}`);
  if (!res.ok) throw new Error('Erreur chargement budget');
  return res.json();
}

export async function updateBudgetCap(month: number, year: number, maxAmount: number): Promise<Budget> {
  const res = await authedFetch(`/budget/${month}/${year}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxAmount })
  });
  const data = await res.json();
  return data.budget;
}

export async function fetchUsers(): Promise<User[]> {
  const res = await authedFetch('/users');
  if (!res.ok) return [];
  return res.json();
}

export async function createUser(data: Partial<User>): Promise<{ success: boolean; user?: User; error?: string }> {
  const res = await authedFetch('/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  return res.json();
}

export async function updateUser(id: number, data: Partial<User>): Promise<{ success: boolean; user?: User; error?: string }> {
  const res = await authedFetch(`/users/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  return res.json();
}

export async function deleteUser(id: number): Promise<{ success: boolean; error?: string }> {
  const res = await authedFetch(`/users/${id}`, { method: 'DELETE' });
  return res.json();
}

export async function fetchAuditLogs(): Promise<AuditLogItem[]> {
  const res = await authedFetch('/audit-log');
  if (!res.ok) return [];
  return res.json();
}

export async function fetchNotifications(): Promise<NotificationItem[]> {
  const res = await authedFetch('/notifications');
  if (!res.ok) return [];
  return res.json();
}

export async function fetchRapport(): Promise<RapportStats> {
  const res = await authedFetch('/rapport');
  if (!res.ok) throw new Error('Erreur chargement rapport');
  return res.json();
}

// -------------------------------------------------------------
// Sauvegardes & Imports API
// -------------------------------------------------------------
export async function fetchBackupData(): Promise<BackupData> {
  const res = await authedFetch('/backup/data');
  if (!res.ok) throw new Error('Erreur téléchargement données sauvegarde');
  return res.json();
}

/**
 * Téléchargement de la sauvegarde : un simple lien <a href> ne peut pas porter
 * le jeton d'authentification, on passe donc par fetch puis un fichier local.
 */
export async function downloadBackupFile(): Promise<void> {
  const res = await authedFetch('/backup/download');
  if (!res.ok) throw new Error('Erreur téléchargement sauvegarde');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `backup-chez-sahraoui-${new Date().toISOString().split('T')[0]}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export async function fetchBackupList(): Promise<BackupInfo[]> {
  const res = await authedFetch('/backup/list');
  if (!res.ok) throw new Error('Erreur chargement liste sauvegardes');
  return res.json();
}

export async function createInternalSnapshot(): Promise<{ success: boolean; snapshot: BackupInfo }> {
  const res = await authedFetch('/backup/snapshot', { method: 'POST' });
  if (!res.ok) throw new Error('Erreur création snapshot interne');
  return res.json();
}

export async function deleteInternalSnapshot(filename: string): Promise<{ success: boolean }> {
  const res = await authedFetch(`/backup/${encodeURIComponent(filename)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error('Erreur suppression sauvegarde');
  return res.json();
}

export async function restoreInternalSnapshot(filename: string, mode: 'replace' | 'merge' = 'replace'): Promise<{ success: boolean; restored: { cheques: number; fournisseurs: number; budgets: number } }> {
  const res = await authedFetch('/backup/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename, mode })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Erreur lors de la restauration');
  return data;
}

export async function uploadAndRestoreBackup(file: File, mode: 'replace' | 'merge' = 'replace'): Promise<{ success: boolean; restored: { cheques: number; fournisseurs: number; budgets: number } }> {
  const formData = new FormData();
  formData.append('backupFile', file);
  formData.append('mode', mode);

  const res = await authedFetch('/backup/upload-restore', {
    method: 'POST',
    body: formData
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Erreur lors du traitement du fichier de sauvegarde');
  return data;
}

export async function importChequesBulk(cheques: any[]): Promise<ImportSummary> {
  const res = await authedFetch('/import/cheques', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cheques })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Erreur lors de l’importation des chèques');
  return data;
}

export async function importFournisseursBulk(fournisseurs: any[]): Promise<ImportSummary> {
  const res = await authedFetch('/import/fournisseurs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fournisseurs })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Erreur lors de l’importation des fournisseurs');
  return data;
}
