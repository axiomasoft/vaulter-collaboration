import { defineComponent, h, onBeforeUnmount, ref, shallowRef, watch, type PropType } from 'vue'
import type { CollaborationDraftSnapshot, CollaborationEvidence, NodeId } from '@vaulter/vue'
import { inspectDraft, type CollaborationDraft } from './draft'
import type { CollaborationEvidence as SessionEvidence } from './status'

/** The host scopes all three operations to the current signed-in user and source document. */
export interface DraftRecoveryHost {
  readCurrentText(signal: AbortSignal): Promise<string>
  chooseFolder(signal: AbortSignal): Promise<NodeId | null>
  /** Recheck source View and destination Create. Always create a separate document. */
  saveCopy(input: { folder: NodeId, draft: CollaborationDraft, signal: AbortSignal }): Promise<void>
}

const labels = {
  en: {
    online: 'Connected', offline: 'Disconnected', pending: 'Awaiting server confirmation',
    ack: 'Last server confirmation', none: 'None yet',
    storage: 'Local storage unavailable. Keep this page open until your edits are saved.',
    partial: 'The comparison may omit text. Some draft data is missing or unreadable.',
    draft: 'Separate local draft from generation', compare: 'Compare text', current: 'Current document',
    copy: 'Save a copy in another folder', success: 'Copy saved. The local draft is still available.',
    error: 'Could not complete the action. Check access and try again.',
  },
  ru: {
    online: 'Подключено', offline: 'Нет связи', pending: 'Ожидают подтверждения сервера',
    ack: 'Последнее подтверждение сервера', none: 'Пока нет',
    storage: 'Локальное хранилище недоступно. Дождитесь сохранения правок, прежде чем закрыть страницу.',
    partial: 'Сравнение может не содержать часть текста. Некоторые данные черновика отсутствуют или повреждены.',
    draft: 'Отдельный локальный черновик поколения', compare: 'Сравнить текст', current: 'Текущий документ',
    copy: 'Сохранить копию в другой папке', success: 'Копия сохранена. Локальный черновик остался доступен.',
    error: 'Действие не выполнено. Проверьте права и повторите попытку.',
  },
}

/** Drop into VaulterDocumentNode's status slot. Only the short announcement is a live region. */
export const CollaborationRecoveryPanel = defineComponent({
  name: 'CollaborationRecoveryPanel',
  props: {
    evidence: Object as PropType<CollaborationEvidence | null>,
    draft: Object as PropType<CollaborationDraftSnapshot | null>,
    draftPersistence: Boolean,
    announcement: String,
    canView: Boolean,
    decision: String as PropType<'merge' | 'conflict' | 'blocked' | 'noop' | 'copy' | null>,
    reason: String,
    conflictCount: Number,
    host: Object as PropType<DraftRecoveryHost>,
    locale: { type: String as PropType<'ru' | 'en'>, default: 'en' },
  },
  setup(props) {
    const comparison = shallowRef<{ current: string, local: string, partial: boolean } | null>(null)
    const result = ref<'success' | 'error' | null>(null)
    const busy = ref(false)
    let controller: AbortController | undefined
    function reset(): void {
      controller?.abort()
      controller = undefined
      comparison.value = null
      result.value = null
      busy.value = false
    }
    watch(() => [props.draft, props.canView, props.host], reset, { flush: 'sync' })
    onBeforeUnmount(reset)

    async function perform(action: 'compare' | 'copy'): Promise<void> {
      const host = props.host
      const draft = props.draft as CollaborationDraft | null
      if (!props.canView || !host || !draft || !Array.isArray(draft.envelopes) || busy.value) return
      reset()
      controller = new AbortController()
      const { signal } = controller
      busy.value = true
      try {
        if (action === 'compare') {
          const current = await host.readCurrentText(signal)
          if (signal.aborted) return
          const preview = inspectDraft(draft)
          comparison.value = { current, local: preview.text, partial: !!preview.partial }
        } else {
          const folder = await host.chooseFolder(signal)
          if (folder === null || signal.aborted) return
          await host.saveCopy({ folder, draft, signal })
          if (!signal.aborted) result.value = 'success'
        }
      } catch {
        if (!signal.aborted) result.value = 'error'
      } finally {
        if (!signal.aborted) busy.value = false
      }
    }

    return () => {
      const t = labels[props.locale]
      const evidence = props.evidence as SessionEvidence | null
      const draft = props.canView && props.draft
      const receipt = evidence?.lastReceipt
      const warning = props.canView && !props.draftPersistence && (draft || evidence?.localPendingCount)
        ? t.storage : ''
      const message = result.value ? t[result.value] : ''
      const blocked = props.decision === 'blocked'
      const showDraft = !!draft && !blocked
      return h('section', { class: 'vaulter-collaboration-recovery' }, [
        h('p', { role: 'status', 'aria-atomic': 'true' },
          [props.announcement, warning, message].filter(Boolean).join(' ')),
        props.canView && evidence ? h('ul', [
          h('li', evidence.connected ? t.online : t.offline),
          h('li', [t.pending, ' · ', String(evidence.localPendingCount)]),
          h('li', [t.ack, ' · ', evidence.lastPersistedAt ?? t.none, receipt ? ' #' + receipt.seq : '']),
        ]) : null,
        showDraft ? h('div', [
          h('strong', [t.draft, ' ', String(draft.generation)]),
          props.decision ? h('p', { 'data-recovery-decision': props.decision },
            [props.decision, props.reason ? ` (${props.reason})` : '', props.conflictCount ? ` · ${props.conflictCount}` : ''].join('')) : null,
          !(draft as CollaborationDraft).stateBase64 || comparison.value?.partial ? h('p', t.partial) : null,
          ...(props.host ? (['compare', 'copy'] as const).map(action => h('button', {
            type: 'button', disabled: busy.value, onClick: () => { void perform(action) },
          }, t[action])) : []),
          comparison.value ? h('dl', [
            h('dt', t.current), h('dd', [h('pre', comparison.value.current)]),
            h('dt', t.draft + ' ' + draft.generation), h('dd', [h('pre', comparison.value.local)]),
          ]) : null,
        ]) : null,
      ])
    }
  },
})
