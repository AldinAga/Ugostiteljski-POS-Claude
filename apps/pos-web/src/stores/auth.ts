import { create } from 'zustand'

export interface User {
  id: string
  username: string
  role: 'admin' | 'manager' | 'cashier'
  permissions: string[]
}

interface AuthState {
  user: User | null
  isAuthenticated: boolean
  isLoading: boolean
  login: (username: string, password: string) => Promise<void>
  logout: () => void
  checkAuth: () => Promise<void>
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  isAuthenticated: false,
  isLoading: true,

  login: async (_username: string, _password: string) => {
    set({ isLoading: true })
    // TODO: Implement actual login API call
    await new Promise((resolve) => setTimeout(resolve, 500))
    set({
      user: {
        id: '1',
        username: _username,
        role: 'cashier',
        permissions: ['orders:read', 'orders:write'],
      },
      isAuthenticated: true,
      isLoading: false,
    })
  },

  logout: () => {
    localStorage.removeItem('auth_token')
    set({ user: null, isAuthenticated: false })
  },

  checkAuth: async () => {
    const token = localStorage.getItem('auth_token')
    if (!token) {
      set({ user: null, isAuthenticated: false, isLoading: false })
      return
    }
    // TODO: Implement token validation
    set({ isLoading: false })
  },
}))
