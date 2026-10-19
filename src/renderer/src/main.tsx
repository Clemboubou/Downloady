import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './assets/main.css'
import './lib/i18n'
import App from './App'
import { useUI } from './stores/useUI'
import { ipcErrorMessage } from './lib/utils'

// Dernier filet : un appel IPC lancé sans catch dans un écran échouait en
// silence (clic sans effet). Seuls les échecs IPC sont remontés — les autres
// rejets restent dans la console, les afficher ne dirait rien à l'utilisateur.
window.addEventListener('unhandledrejection', (e) => {
  const brut = e.reason instanceof Error ? e.reason.message : String(e.reason)
  if (brut.includes('Error invoking remote method')) {
    useUI.getState().notify(ipcErrorMessage(e.reason), 'error')
  }
})

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>
)
