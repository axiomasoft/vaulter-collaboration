import { defineComponent, h, type PropType } from 'vue'

export interface ReviewCheckpoint {
  node_id: string
  generation: number
  confirmed_sequence: number
  covered_through: number | null
  state_version: number | null
  revision_id: string | null
  status: 'waiting' | 'generation_changed' | 'invalid_receipt' | 'selection_required' | 'candidate' | 'accepted'
}

/** Controlled by the host. A refresh never emits a selection. */
export const ReviewCheckpointPanel = defineComponent({
  name: 'ReviewCheckpointPanel',
  props: {
    checkpoint: { type: Object as PropType<ReviewCheckpoint>, required: true },
    busy: Boolean,
    locale: { type: String as PropType<'ru' | 'en'>, default: 'en' },
  },
  emits: { select: (_candidate: ReviewCheckpoint) => true, refresh: () => true },
  setup(props, { emit, slots }) {
    return () => {
      const row = props.checkpoint
      const ru = props.locale === 'ru'
      const message = {
        waiting: ru ? 'Ожидаем контрольную точку' : 'Waiting for checkpoint',
        generation_changed: ru ? 'Документ восстановлен. Начните проверку заново.' : 'Document restored. Start a new review.',
        invalid_receipt: ru ? 'Подтверждение правки не найдено' : 'Update receipt unavailable',
        selection_required: ru ? 'Редакция изменилась. Проверьте её заново.' : 'The revision changed. Review it again.',
        candidate: ru ? 'Редакция готова к проверке' : 'Revision ready to inspect',
        accepted: ru ? 'Редакция выбрана' : 'Revision selected',
      }[row.status]
      const ready = (row.status === 'candidate' || row.status === 'selection_required')
        && row.revision_id && row.covered_through !== null && row.covered_through >= row.confirmed_sequence
      return h('section', [
        h('p', { role: 'status' }, message),
        h('p', (ru ? 'Подтверждено ' : 'Confirmed ') + row.confirmed_sequence
          + (ru ? ' · Закреплено ' : ' · Checkpoint ') + (row.covered_through ?? '—')),
        row.status === 'waiting' ? h('button', { type: 'button', disabled: props.busy, onClick: () => emit('refresh') },
          ru ? 'Проверить снова' : 'Check again') : null,
        ready ? h('div', { key: row.revision_id! }, [
          h('p', (ru ? 'Редакция ' : 'Revision ') + row.revision_id),
          slots.default?.({ checkpoint: row }),
          h('button', { type: 'button', disabled: props.busy, onClick: () => emit('select', row) },
            ru ? 'Выбрать эту редакцию' : 'Select this revision'),
        ]) : null,
      ])
    }
  },
})
