import { Button } from './ui/button'
import { Progress } from './ui/progress'
import { Alert, AlertDescription, AlertTitle } from './ui/alert'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from './ui/dialog'
import { Download, RefreshCw, AlertTriangle, RotateCw } from 'lucide-react'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useConfirm } from '@renderer/hooks/useConfirm'
import { usePermission } from '@renderer/hooks/usePermission'
import { ipcErrorMessage } from '@renderer/lib/ipc-error'
import { useUpdateStore } from '@renderer/stores/updateStore'

const set = useUpdateStore.setState

/**
 * A button in the header that opens the details. It used to be a card fixed over
 * Recall, Clear and Pay that could not be closed.
 */
export function UpdateNotification(): React.JSX.Element | null {
  const { available, info, downloading, progress, downloaded, error, open, dismissed } =
    useUpdateStore()
  const { confirm, confirmProps } = useConfirm()
  // The main process refuses the install for anyone else (it closes the till).
  const canInstall = usePermission('settings:update')

  const handleInstall = async (): Promise<void> => {
    const ok = await confirm({
      title: 'Restart now to install the update?',
      description:
        'The till closes immediately. Finish or cancel the sale on screen first — anything in the cart is lost, and an open shift stays open until you close it after the restart.',
      confirmLabel: 'Restart and install'
    })
    if (!ok) return
    try {
      await window.electron.updates.install()
    } catch (err) {
      set({ error: ipcErrorMessage(err, 'The update could not be installed.') })
    }
  }

  if (!available || dismissed) return null

  if (!canInstall) {
    return downloaded ? (
      <span className="text-sm text-muted-foreground">Update ready, ask an admin</span>
    ) : null
  }

  const label = downloaded ? 'Update ready' : error ? 'Update failed' : 'Updating…'

  return (
    <>
      <Button variant="outline" onClick={() => set({ open: true })}>
        {error ? (
          <AlertTriangle className="text-destructive" />
        ) : (
          <RefreshCw className={downloading ? 'animate-spin' : undefined} />
        )}
        {label}
      </Button>

      <Dialog open={open} onOpenChange={(next) => set({ open: next })}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-xl font-semibold">{label}</DialogTitle>
            <DialogDescription className="text-base">
              {downloaded
                ? info?.version
                  ? `Version ${info.version} is ready to install`
                  : 'A new version is ready to install'
                : downloading
                  ? 'Downloading a new version. You can keep using the till.'
                  : 'A new version is available'}
            </DialogDescription>
          </DialogHeader>

          {error && (
            <Alert variant="destructive" className="bg-destructive/10">
              <AlertTriangle />
              <AlertTitle>Update failed</AlertTitle>
              <AlertDescription>
                <p className="break-words">{error}</p>
                <p className="mt-1 text-muted-foreground">
                  The till keeps working on the current version.
                </p>
              </AlertDescription>
            </Alert>
          )}

          {/* Squirrel reports no progress, and a second Download only started a
              second check while the first was still running. */}
          {downloading && progress && (
            <div className="space-y-2">
              <Progress value={progress.percent} />
              <p className="text-center text-sm text-muted-foreground tabular-nums">
                {progress.percent.toFixed(0)}% - {formatBytes(progress.bytesPerSecond)}/s
              </p>
            </div>
          )}

          <DialogFooter className="gap-3">
            <Button variant="outline" size="lg" onClick={() => set({ dismissed: true })}>
              Later
            </Button>
            {downloaded ? (
              <Button size="lg" onClick={handleInstall}>
                <RotateCw />
                Install & Restart
              </Button>
            ) : (
              !downloading && (
                <Button
                  size="lg"
                  onClick={() => {
                    set({ error: '' })
                    window.electron.updates.download()
                  }}
                >
                  <Download />
                  {error ? 'Try again' : 'Download Update'}
                </Button>
              )
            )}
          </DialogFooter>
          <ConfirmDialog {...confirmProps} />
        </DialogContent>
      </Dialog>
    </>
  )
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i]
}
