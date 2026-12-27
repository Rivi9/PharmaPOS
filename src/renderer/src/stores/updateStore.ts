import { useEffect } from 'react'
import { create } from 'zustand'

interface UpdateInfo {
  version: string
  releaseNotes?: string
}

interface DownloadProgress {
  percent: number
  transferred: number
  total: number
  bytesPerSecond: number
}

interface UpdateState {
  available: boolean
  info: UpdateInfo | null
  downloading: boolean
  progress: DownloadProgress | null
  downloaded: boolean
  error: string
  open: boolean
  /** "Later": hidden until the app is started again. */
  dismissed: boolean
}

export const useUpdateStore = create<UpdateState>(() => ({
  available: false,
  info: null,
  downloading: false,
  progress: null,
  downloaded: false,
  error: '',
  open: false,
  dismissed: false
}))

const set = useUpdateStore.setState

function handleUpdateStatus(
  _event: unknown,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload shape differs per event
  status: { event: string; data?: any }
): void {
  switch (status.event) {
    case 'update-available':
      // Squirrel starts downloading as soon as it finds an update, so this means
      // "downloading", not "ready to download".
      set({ available: true, info: status.data ?? null, error: '', downloading: true })
      break

    case 'download-progress':
      set({ downloading: true, progress: status.data })
      break

    case 'update-downloaded':
      set({ available: true, downloading: false, downloaded: true, error: '' })
      break

    case 'update-error':
      // Shown only once there is an update to fail: the hourly check failing on
      // a shop with no internet is not something anyone at the till can fix.
      // Settings reports the result of a check made by hand.
      set({
        downloading: false,
        error: status.data?.message || 'The update could not be downloaded.'
      })
      break
  }
}

/** Mount once (App). Updates can arrive before anyone has signed in. */
export function useUpdateStatus(): void {
  useEffect(() => {
    window.electron.ipcRenderer.on('update-status', handleUpdateStatus)
    return () => {
      window.electron.ipcRenderer.removeListener('update-status', handleUpdateStatus)
    }
  }, [])
}
