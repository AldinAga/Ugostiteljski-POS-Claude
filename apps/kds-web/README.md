# KDS Web - Kitchen Display System

React + Vite PWA for the Kitchen Display System of the Ugostiteljski POS platform.

## Phase 0 - Skeleton

This is a scaffolding phase. No real business logic is implemented yet. The goal is to
establish the application shell, tooling, and architecture that will be filled in later phases.

## Tech Stack

- **React 18** + **TypeScript**
- **Vite** (build tool) with PWA plugin
- **React Router v6** (routing)
- **Zustand** (state management)
- **Axios** (HTTP client)
- **WebSocket** (native, realtime)

## Project Structure

```
src/
  api/            - API client and endpoint definitions
  components/     - Reusable UI components
  hooks/          - Custom React hooks
  routes/         - Page components
  stores/         - Zustand stores
  utils/          - Helper utilities
  App.tsx         - App component with routing
  main.tsx        - Entry point
  index.css       - Global styles
```

## Getting Started

```bash
# Install dependencies (pnpm workspace: run it once at the repository root, not in this folder)
pnpm install

# Copy environment variables
cp .env.example .env.local

# Start dev server (http://localhost:3003)
pnpm run dev

# Build for production
pnpm run build

# Preview production build
pnpm run preview

# Type check
pnpm run typecheck
```

## Environment Variables

See `.env.example` for all available variables. Key ones:

- `VITE_API_BASE_URL` - Backend API URL
- `VITE_WS_URL` - WebSocket URL for realtime
- `VITE_KDS_STATION_ID` - This KDS instance's station ID

## Features

- **Fullscreen-ready** layout for kitchen touchscreen terminals
- **Large fonts** and **high contrast** for readability at a distance
- **Touchscreen-optimized** - large touch targets, no hover dependency
- **PWA** - installable, offline-capable via service worker
- **Realtime** via WebSocket with auto-reconnect
- **Auth shell** - placeholder login and token management
- **Error boundary** - graceful error handling
- **Module/entitlement** store - feature gating placeholder

## Phase Roadmap

- **Phase 0 (current)**: Application skeleton and tooling
- **Phase 1**: Order board view, station management, live order streaming
- **Phase 2**: Order status workflows, sound/visual alerts, print integration
- **Phase 3**: Settings, user management, reporting

## Scripts

| Script               | Description                   |
| -------------------- | ----------------------------- |
| `pnpm run dev`       | Start development server      |
| `pnpm run build`     | Type check + production build |
| `pnpm run preview`   | Preview production build      |
| `pnpm run typecheck` | Run TypeScript type check     |
| `pnpm run lint`      | Run ESLint                    |
