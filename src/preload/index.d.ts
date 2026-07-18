import type { DownloadyApi } from './index'

declare global {
  interface Window {
    downloady: DownloadyApi
  }
}
