import { defineComponent, h, type PropType } from 'vue'

export interface CheckpointCard {
  node_id: string
  generation: number
  confirmed_sequence: number
  checkpoint_sequence: number
  oldest_seconds: number | null
  draining: boolean
  state: 'idle' | 'pending' | 'stalled' | 'waiting' | 'covered' | 'generation_changed'
  request_id: string | null
  requested_generation: number | null
  requested_sequence: number | null
  waiting_seconds: number
  operator_id: string | null
}

export const CheckpointStatusCard = defineComponent({
  name: 'CheckpointStatusCard',
  props: {
    card: { type: Object as PropType<CheckpointCard>, required: true },
    canRequest: Boolean,
    busy: Boolean,
    locale: { type: String as PropType<'en' | 'ru'>, default: 'en' },
  },
  emits: { request: (_id: string | null) => true },
  setup(props, { emit }) {
    return () => {
      const row = props.card
      const ru = props.locale === 'ru'
      const state = {
        idle: ru ? 'Нет ожидающих правок' : 'Idle',
        pending: ru ? 'Есть ожидающие правки' : 'Pending edits',
        stalled: ru ? 'Нет продвижения' : 'No progress',
        waiting: ru ? 'Ожидание' : 'Waiting',
        covered: ru ? 'Позиция закреплена' : 'Checkpoint covers target',
        generation_changed: ru ? 'Поколение сменилось' : 'Generation changed',
      }[row.state]
      const continuing = row.state === 'waiting' || row.state === 'stalled'
      const fields = [
        [ru ? 'Запрос' : 'Request', row.request_id],
        [ru ? 'Ответственный' : 'Operator', row.operator_id],
        [ru ? 'Поколение' : 'Generation', row.generation],
        [ru ? 'Подтверждено' : 'Confirmed', row.confirmed_sequence],
        [ru ? 'Цель' : 'Target', row.requested_sequence],
        [ru ? 'Закреплено' : 'Checkpoint', row.checkpoint_sequence],
        [ru ? 'Возраст очереди, с' : 'Oldest pending (s)', row.oldest_seconds],
        [ru ? 'Ожидание, с' : 'Wait (s)', row.waiting_seconds],
      ]
      return h('section', [
        h('p', { role: 'status' }, state),
        row.draining ? h('p', ru ? 'Приём правок остановлен' : 'Draining') : null,
        h('dl', fields.flatMap(([label, value]) => [h('dt', String(label)), h('dd', String(value ?? '—'))])),
        props.canRequest && row.confirmed_sequence > row.checkpoint_sequence
          ? h('button', { type: 'button', disabled: props.busy, onClick: () => emit('request', continuing ? row.request_id : null) },
            continuing ? (ru ? 'Принять и продолжить' : 'Take over and resume') : (ru ? 'Запросить фиксацию' : 'Request checkpoint'))
          : null,
      ])
    }
  },
})
