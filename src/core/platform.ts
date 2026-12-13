import { DB } from './db-backend'

export interface PlatformDialogResult {
  valid: boolean
  nodePath?: string | null
  path?: string
  error?: string
}

export interface PlatformService {
  selectDirectory: () => Promise<PlatformDialogResult>
}

export const electronPlatformService: PlatformService = {
  selectDirectory: () => DB.selectDirectory(),
}
