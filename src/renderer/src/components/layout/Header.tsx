import { Button } from '@renderer/components/ui/button'
import { Settings, LogOut, Clock, Cross } from 'lucide-react'
import { Badge } from '@renderer/components/ui/badge'
import { Avatar, AvatarFallback } from '@renderer/components/ui/avatar'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useShiftStore } from '@renderer/stores/shiftStore'
import { useSettingsStore } from '@renderer/stores/settingsStore'
import { formatCurrency } from '@renderer/lib/calculations'
import { usePermission } from '@renderer/hooks/usePermission'
import { UpdateNotification } from '@renderer/components/UpdateNotification'
import { BackupWarning } from './BackupWarning'
import { parseStoredDate } from '../../../../shared/dates'

interface HeaderProps {
  user: { full_name: string; role: string } | null
  onEndShift: () => void
  onSettings: () => void
}

function shiftStartTime(startedAt: string): string {
  return (parseStoredDate(startedAt) ?? new Date()).toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit'
  })
}

export function Header({ user, onEndShift, onSettings }: HeaderProps): React.JSX.Element {
  const currentShift = useShiftStore((s) => s.currentShift)
  const todaySalesTotal = useShiftStore((s) => s.todaySalesTotal)
  const currencySymbol = useSettingsStore((s) => s.settings.currency_symbol)
  // The sidebar hid Settings from cashiers but this shortcut did not.
  const canViewSettings = usePermission('settings:view')

  const initials = (user?.full_name ?? '?')
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()

  return (
    <header className="flex h-16 shrink-0 items-center justify-between gap-4 border-b bg-background px-4">
      <div className="flex min-w-0 flex-1 items-center gap-4">
        <div className="flex shrink-0 items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-lg bg-primary text-primary-foreground">
            <Cross className="size-5" />
          </span>
          <span className="text-lg font-bold tracking-tight">PharmaPOS</span>
        </div>

        {currentShift && (
          // One line high: a badge that does not fit wraps out of sight, so the
          // notices on the right never push End Shift off a narrow till.
          <div className="flex h-8 min-w-0 flex-1 flex-wrap items-center gap-2 overflow-hidden">
            <Badge
              variant="outline"
              className="h-8 gap-1.5 border-transparent bg-accent px-3 text-sm text-accent-foreground"
            >
              <Clock className="size-4" />
              Shift since {shiftStartTime(currentShift.started_at)}
            </Badge>
            <Badge variant="outline" className="h-8 px-3 text-sm tabular-nums">
              Today {formatCurrency(todaySalesTotal, currencySymbol)}
            </Badge>
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <BackupWarning onOpenSettings={canViewSettings ? onSettings : undefined} />
        {user && (
          <div className="hidden items-center gap-2.5 pr-1 sm:flex">
            <Avatar className="size-9">
              <AvatarFallback className="bg-secondary text-sm font-semibold">
                {initials}
              </AvatarFallback>
            </Avatar>
            <div className="leading-tight max-xl:hidden">
              <p className="text-sm font-medium">{user.full_name}</p>
              <p className="text-xs text-muted-foreground capitalize">{user.role}</p>
            </div>
          </div>
        )}

        {canViewSettings && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon" onClick={onSettings} aria-label="Settings">
                <Settings />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Settings</TooltipContent>
          </Tooltip>
        )}

        {/* Right of the middle: toasts sit over the middle of the header. */}
        <UpdateNotification />

        {currentShift && (
          <Button variant="destructive" onClick={onEndShift}>
            <LogOut />
            End Shift
          </Button>
        )}
      </div>
    </header>
  )
}
