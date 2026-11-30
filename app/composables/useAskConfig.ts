type AskConfig = { enabled: boolean, sql: boolean }

/** Shared (header + page) GET /api/ask; a failure (e.g. signed out) reads as disabled. */
export function useAskConfig() {
  const { apiUrl } = useApi()
  const { loggedIn } = useUserSession()
  const state = useFetch<AskConfig>(apiUrl('/ask'), { key: 'ask-config', server: false, lazy: true })
  watch(loggedIn, () => state.refresh())
  return {
    enabled: computed(() => state.data.value?.enabled === true),
    pending: state.pending
  }
}
