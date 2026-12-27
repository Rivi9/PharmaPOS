import { useEffect, useState } from 'react'
import { TriangleAlert, X } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { usePermission } from '@renderer/hooks/usePermission'
import { useSettingsTabStore } from '@renderer/stores/settingsTabStore'
import { backupProblem } from '../../../../shared/backup-schedule'

const CHECK_INTERVAL_MS = 60_000

type Problem = 'failed' | 'stale' | 'new-key'

const LABELS: Record<Problem, string> = {
  failed: 'Backup failed',
  stale: 'Backup overdue',
  'new-key': 'New recovery key'
}

interface BackupWarningProps {
  /** Omitted for a manager, who may not open Settings: the warning is then plain text. */
  onOpenSettings?: () => void
}

/**
 * Tells an admin or manager that backups have stopped. The only sign used to be
 * inside Settings, where nobody looks until the day they need one.
 *
 * Dismissing lasts until sign-out, and only for the problem that was dismissed.
 */
export function BackupWarning({ onOpenSettings }: BackupWarningProps): React.JSX.Element | null {
  const mayBackUp = usePermission('backup:create')
  const maySeeKey = usePermission('backup:restore')
  const requestTab = useSettingsTabStore((s) => s.requestTab)
  const [problem, setProblem] = useState<Problem | null>(null)
  const [dismissed, setDismissed] = useState<Problem[]>([])

  useEffect(() => {
    if (!mayBackUp) return
    let active = true
    const check = async (): Promise<void> => {
      try {
        const status = await window.electron.backup.schedulerStatus('')
        const newKey = maySeeKey && status.recoveryKeyReplaced ? 'new-key' : null
        if (active) setProblem(backupProblem(status) ?? newKey)
      } catch {
        // Signed out, or closing. The next check settles it.
      }
    }
    void check()
    const timer = setInterval(check, CHECK_INTERVAL_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [mayBackUp, maySeeKey])

  if (!mayBackUp || !problem || dismissed.includes(problem)) return null

  const label = (
    <>
      <TriangleAlert className="size-5 shrink-0" />
      {LABELS[problem]}
    </>
  )

  return (
    <div
      role="status"
      className="flex h-12 shrink-0 items-center rounded-lg bg-warning-muted text-warning"
    >
      {onOpenSettings ? (
        <Button
          variant="ghost"
          className="px-3 text-sm"
          onClick={() => {
            requestTab('backup')
            onOpenSettings()
          }}
        >
          {label}
        </Button>
      ) : (
        <span className="flex items-center gap-2 pl-3 text-sm font-medium whitespace-nowrap">
          {label}
        </span>
      )}
      <Button
        variant="ghost"
        size="icon"
        aria-label="Dismiss backup warning"
        onClick={() => setDismissed((seen) => [...seen, problem])}
      >
        <X />
      </Button>
    </div>
  )
}
