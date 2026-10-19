/** Textes de l'espace de noms « common » (clés identiques en fr et en). */
export default {
  fr: {
    // Barre de titre
    win_minimize: 'Réduire',
    win_maximize: 'Agrandir',
    win_restore: 'Restaurer',
    win_close: 'Fermer',
    // Rail
    nav_label: 'Navigation principale',
    active_downloads_one: '{{count}} téléchargement en cours',
    active_downloads_other: '{{count}} téléchargements en cours',
    theme_system: 'Thème : système',
    theme_light: 'Thème : clair',
    theme_dark: 'Thème : sombre',
    theme_failed: 'Changement de thème impossible',
    // Toasts
    notifications: 'Notifications',
    close: 'Fermer',
    // Mise à jour de l'application
    update_ready: 'Mise à jour prête',
    update_ready_version: 'Mise à jour {{version}} prête',
    update_restart: 'Redémarrer',
    update_failed: 'Installation impossible',
    // Erreur d'affichage d'un écran
    crash_title: 'Cet écran a rencontré un problème',
    crash_retry: 'Réessayer',
    crash_reload: 'Recharger',
    // Actions partagées
    open_failed: 'Ouverture impossible',
    show_folder_failed: 'Affichage du dossier impossible'
  } as Record<string, string>,
  en: {
    win_minimize: 'Minimize',
    win_maximize: 'Maximize',
    win_restore: 'Restore',
    win_close: 'Close',
    nav_label: 'Main navigation',
    active_downloads_one: '{{count}} download in progress',
    active_downloads_other: '{{count}} downloads in progress',
    theme_system: 'Theme: system',
    theme_light: 'Theme: light',
    theme_dark: 'Theme: dark',
    theme_failed: 'Could not change the theme',
    notifications: 'Notifications',
    close: 'Close',
    update_ready: 'Update ready',
    update_ready_version: 'Update {{version}} ready',
    update_restart: 'Restart',
    update_failed: 'Could not install the update',
    crash_title: 'This screen ran into a problem',
    crash_retry: 'Try again',
    crash_reload: 'Reload',
    open_failed: 'Could not open the file',
    show_folder_failed: 'Could not show the folder'
  } as Record<string, string>
}
