import { create } from 'zustand'

interface SettingsTabState {
  /** A Settings tab asked for from elsewhere; Settings opens it and clears this. */
  requestedTab: string | null
  requestTab: (tab: string | null) => void
}

export const useSettingsTabStore = create<SettingsTabState>((set) => ({
  requestedTab: null,
  requestTab: (requestedTab) => set({ requestedTab })
}))
