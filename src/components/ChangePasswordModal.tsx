import React, { useState } from 'react';
import { KeyRound, X } from 'lucide-react';
import { changeMyPassword, resetUserPassword } from '../api';
import { User } from '../types';

const MIN_LENGTH = 10;

interface ChangePasswordModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** 'self' : l'utilisateur change son propre mot de passe.
   *  'admin' : l'administrateur réinitialise celui d'un autre compte. */
  mode: 'self' | 'admin';
  /** Compte ciblé en mode 'admin'. */
  targetUser?: Pick<User, 'id' | 'username' | 'name'>;
}

export const ChangePasswordModal: React.FC<ChangePasswordModalProps> = ({
  isOpen,
  onClose,
  mode,
  targetUser
}) => {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  if (!isOpen) return null;

  const reset = () => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setError(null);
    setDone(false);
    setLoading(false);
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (newPassword.length < MIN_LENGTH) {
      setError(`Le nouveau mot de passe doit contenir au moins ${MIN_LENGTH} caractères.`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('Les deux nouveaux mots de passe ne sont pas identiques.');
      return;
    }

    setLoading(true);
    try {
      const res = mode === 'self'
        ? await changeMyPassword(currentPassword, newPassword)
        : await resetUserPassword(targetUser!.id, newPassword);

      if (res.success) {
        setDone(true);
        setCurrentPassword('');
        setNewPassword('');
        setConfirmPassword('');
      } else {
        setError(res.error || 'Le mot de passe n’a pas pu être modifié.');
      }
    } catch (err) {
      setError('Erreur de communication avec le serveur.');
    } finally {
      setLoading(false);
    }
  };

  const title = mode === 'self'
    ? 'Changer mon mot de passe'
    : `Réinitialiser le mot de passe de ${targetUser?.name || ''}`;

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-100">
        <div className="flex items-start justify-between mb-4">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-center">
              <KeyRound className="w-4 h-4 text-blue-600" />
            </div>
            <h3 className="font-bold text-slate-900 text-sm leading-tight pr-4">{title}</h3>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-100"
            title="Fermer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {done ? (
          <div className="space-y-4">
            <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs rounded-xl">
              Mot de passe enregistré. Les autres appareils déjà connectés devront se reconnecter.
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleClose}
                className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-xl transition"
              >
                Fermer
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3 text-xs">
            {mode === 'admin' && (
              <p className="text-[11px] text-slate-500">
                Compte concerné : <span className="font-semibold text-slate-700">@{targetUser?.username}</span>.
                Communiquez le nouveau mot de passe à la personne de vive voix, pas par écrit.
              </p>
            )}

            {error && (
              <div className="p-2.5 bg-rose-50 border border-rose-200 text-rose-700 rounded-xl">{error}</div>
            )}

            {mode === 'self' && (
              <div>
                <label className="block font-semibold text-slate-600 uppercase mb-1">Mot de passe actuel</label>
                <input
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                  required
                />
              </div>
            )}

            <div>
              <label className="block font-semibold text-slate-600 uppercase mb-1">Nouveau mot de passe</label>
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                minLength={MIN_LENGTH}
                required
              />
              <p className="mt-1 text-[10px] text-slate-400">
                Au moins {MIN_LENGTH} caractères. Évitez un mot qui existe déjà quelque part.
              </p>
            </div>

            <div>
              <label className="block font-semibold text-slate-600 uppercase mb-1">Confirmer</label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                minLength={MIN_LENGTH}
                required
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
              <button type="button" onClick={handleClose} className="px-3 py-1.5 text-slate-600 hover:text-slate-800">
                Annuler
              </button>
              <button
                type="submit"
                disabled={loading}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-xl transition disabled:opacity-50"
              >
                {loading ? 'Enregistrement...' : 'Enregistrer'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
