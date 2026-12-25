import { cn } from '@renderer/lib/utils'
import { usePermission } from '@renderer/hooks/usePermission'
import { NAV_ITEMS } from './nav-items'

interface SidebarProps {
  currentPage: string
  onNavigate: (page: string) => void
}

interface NavButtonProps {
  item: (typeof NAV_ITEMS)[0]
  active: boolean
  onClick: () => void
}

function NavButton({ item, active, onClick }: NavButtonProps): React.JSX.Element | null {
  const allowed = usePermission(item.permission)
  if (!allowed) return null

  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex h-[4.5rem] w-20 shrink-0 touch-manipulation flex-col items-center justify-center gap-1.5 rounded-xl px-1 transition-colors select-none active:scale-[0.97]',
        // Eight pages do not fit a 768px till at full height.
        '[@media(max-height:760px)]:h-14 [@media(max-height:760px)]:gap-1',
        active
          ? 'bg-primary text-primary-foreground shadow-sm'
          : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent'
      )}
    >
      <item.icon className="size-6 shrink-0" />
      <span className="text-xs leading-none font-medium">{item.label}</span>
    </button>
  )
}

export function Sidebar({ currentPage, onNavigate }: SidebarProps): React.JSX.Element {
  return (
    <aside className="flex w-24 shrink-0 flex-col items-center gap-2 overflow-y-auto border-r bg-background py-3 [@media(max-height:760px)]:gap-1 [@media(max-height:760px)]:py-2">
      {NAV_ITEMS.map((item) => (
        <NavButton
          key={item.id}
          item={item}
          active={currentPage === item.id}
          onClick={() => onNavigate(item.id)}
        />
      ))}
    </aside>
  )
}
