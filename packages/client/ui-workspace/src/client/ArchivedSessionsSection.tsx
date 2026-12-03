/** Settings section for viewing, restoring, and permanently deleting archived sessions. */

import { useState, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { zh } from './locales.ts'
import css from './ArchivedSessionsSection.module.css'

export interface ArchivedSessionsInjected {
  unarchiveSession: (sessionId: SessionId) => Promise<void>
  deleteSession: (sessionId: SessionId) => Promise<void>
  t: (key: keyof typeof zh) => string
}

export type ArchivedSessionsSectionProps =
  PropsRuntime<'settings.section'>
  & InjectFace<ArchivedSessionsInjected>

export function ArchivedSessionsSection({
  useSessions,
  useWorkspaces,
  unarchiveSession,
  deleteSession,
  t,
}: ArchivedSessionsSectionProps): ReactNode {
  const archivedSessionIds = useWorkspaces(state => state.archivedSessionIds)
  const workspaces = useWorkspaces(state => state.items)
  const sessions = useSessions(state => state)
  const [busyId, setBusyId] = useState<SessionId | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<SessionId | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const workspaceBySessionId = new Map<SessionId, string>()
  for (const ws of workspaces) {
    const label = ws.title.trim().length > 0 ? ws.title : ws.path
    for (const sid of ws.sessionIds) workspaceBySessionId.set(sid, label)
  }

  const orderedIds = [...archivedSessionIds].reverse()

  const runUnarchive = async (sessionId: SessionId): Promise<void> => {
    setBusyId(sessionId)
    setErrorMessage(null)
    try {
      await unarchiveSession(sessionId)
      if (confirmDeleteId === sessionId) setConfirmDeleteId(null)
    } catch (error: unknown) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusyId(null)
    }
  }

  const runDelete = async (sessionId: SessionId): Promise<void> => {
    setBusyId(sessionId)
    setErrorMessage(null)
    try {
      await deleteSession(sessionId)
      setConfirmDeleteId(null)
    } catch (error: unknown) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className={css.section} aria-label={t('settings.archived.title')}>
      <header className={css.header}>
        <h2 className={css.title}>{t('settings.archived.title')}</h2>
        <p className={css.description}>{t('settings.archived.description')}</p>
      </header>
      {errorMessage !== null && <p className={css.error} role="alert">{errorMessage}</p>}
      {orderedIds.length === 0
        ? <p className={css.empty}>{t('settings.archived.empty')}</p>
        : (
          <ul className={css.list}>
            {orderedIds.map((sessionId) => {
              const summary = sessions.byId[sessionId]
              const title = summary?.title && summary.title.trim().length > 0 ? summary.title : String(sessionId)
              const workspaceLabel = workspaceBySessionId.get(sessionId) ?? summary?.cwd ?? String(sessionId)
              const busy = busyId === sessionId
              const confirming = confirmDeleteId === sessionId
              return (
                <li key={sessionId} className={css.row}>
                  <div className={css.info}>
                    <span className={css.rowTitle} title={title}>{title}</span>
                    <span className={css.rowMeta} title={`${workspaceLabel} · ${sessionId}`}>
                      {workspaceLabel} · {sessionId}
                    </span>
                  </div>
                  <div className={css.actions}>
                    <button
                      type="button"
                      className={css.button}
                      disabled={busy}
                      onClick={() => { void runUnarchive(sessionId) }}
                    >
                      {t('menu.unarchiveSession')}
                    </button>
                    {confirming
                      ? (
                        <>
                          <button
                            type="button"
                            className={css.dangerButton}
                            disabled={busy}
                            onClick={() => { void runDelete(sessionId) }}
                          >
                            {t('settings.archived.confirmDelete')}
                          </button>
                          <button
                            type="button"
                            className={css.button}
                            disabled={busy}
                            onClick={() => { setConfirmDeleteId(null) }}
                          >
                            {t('settings.archived.cancel')}
                          </button>
                        </>
                      )
                      : (
                        <button
                          type="button"
                          className={css.dangerButton}
                          disabled={busy}
                          onClick={() => { setConfirmDeleteId(sessionId) }}
                        >
                          {t('settings.archived.delete')}
                        </button>
                      )}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
    </section>
  )
}
