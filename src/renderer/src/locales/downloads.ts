/** Textes de l'espace de noms « downloads » (clés identiques en fr et en). */
export default {
  fr: {
    title: 'Téléchargements',

    // Synthèse
    summary_running: '{{n}} en cours',
    summary_queued: '{{n}} en attente',

    // Actions globales
    pause_all: 'Tout suspendre',
    resume_all: 'Tout reprendre',
    retry_failed: 'Relancer les échecs',
    clear_completed: 'Retirer les terminés',
    open_dir: 'Ouvrir le dossier',
    open_dir_failed: 'Ouverture du dossier impossible\u00a0: {{message}}',

    // Filtres
    filters: 'Filtrer par état',
    filter_all: 'Tous',
    filter_active: 'En cours',
    filter_completed: 'Terminés',
    filter_error: 'Échecs',
    filter_empty: 'Aucun téléchargement dans cet état',
    show_more: 'Afficher la suite ({{n}})',

    // États
    status_pending: 'En attente',
    status_downloading: 'Téléchargement',
    status_paused: 'En pause',
    status_processing: 'Traitement',
    status_completed: 'Terminé',
    status_error: 'Échec',
    error_unknown: 'Erreur inconnue',
    progress_label: 'Progression\u00a0: {{title}}',
    bytes_of: '{{done}} sur {{total}}',
    eta_left: '{{eta}} restant',

    // Actions par ligne
    pause: 'Suspendre',
    resume: 'Reprendre',
    retry: 'Réessayer',
    open: 'Ouvrir',
    show_in_folder: 'Afficher dans le dossier',
    copy_url: 'Copier le lien',
    copy_error: 'Copier l’erreur',
    cancel: 'Annuler',
    remove: 'Retirer',
    confirm_text: 'Les données reçues seront perdues.',
    confirm_cancel: 'Annuler le téléchargement',
    confirm_keep: 'Garder',
    copied: 'Copié',
    copy_failed: 'Copie impossible',

    // État vide
    empty_title: 'Aucun téléchargement',
    empty_action: 'Ajouter un lien'
  } as Record<string, string>,
  en: {
    title: 'Downloads',

    summary_running: '{{n}} active',
    summary_queued: '{{n}} queued',

    pause_all: 'Pause all',
    resume_all: 'Resume all',
    retry_failed: 'Retry failed',
    clear_completed: 'Remove completed',
    open_dir: 'Open folder',
    open_dir_failed: 'Could not open the folder: {{message}}',

    filters: 'Filter by status',
    filter_all: 'All',
    filter_active: 'Active',
    filter_completed: 'Completed',
    filter_error: 'Failed',
    filter_empty: 'No downloads in this state',
    show_more: 'Show more ({{n}})',

    status_pending: 'Queued',
    status_downloading: 'Downloading',
    status_paused: 'Paused',
    status_processing: 'Processing',
    status_completed: 'Completed',
    status_error: 'Failed',
    error_unknown: 'Unknown error',
    progress_label: 'Progress: {{title}}',
    bytes_of: '{{done}} of {{total}}',
    eta_left: '{{eta}} left',

    pause: 'Pause',
    resume: 'Resume',
    retry: 'Retry',
    open: 'Open',
    show_in_folder: 'Show in folder',
    copy_url: 'Copy link',
    copy_error: 'Copy error',
    cancel: 'Cancel',
    remove: 'Remove',
    confirm_text: 'Received data will be lost.',
    confirm_cancel: 'Cancel download',
    confirm_keep: 'Keep',
    copied: 'Copied',
    copy_failed: 'Could not copy',

    empty_title: 'No downloads',
    empty_action: 'Add a link'
  } as Record<string, string>
}
