import { useEffect, useState } from 'react'

import type { LearningApi, LearningStateSnapshot } from '../../public'

const EMPTY_LEARNING_STATE: LearningStateSnapshot = {
  isActive: false,
  todayDuration: 0,
  currentSession: null,
  meta: null,
}

export function useLearningRuntimeState(learning: LearningApi): LearningStateSnapshot {
  const [entry, setEntry] = useState<{ learning: LearningApi; state: LearningStateSnapshot }>(() => ({
    learning,
    state: learning.getState(),
  }))
  // learning 实例变化时在渲染期取新快照，不等 effect 里同步补读。
  const current = entry.learning === learning ? entry.state : learning.getState()

  useEffect(() => {
    const subscription = learning.subscribeState((nextState) => {
      setEntry({ learning, state: nextState })
    })
    return () => {
      subscription.dispose()
    }
  }, [learning])

  return current ?? EMPTY_LEARNING_STATE
}
