const explanations = {
  unsupported_protocol: ['Unsupported collaboration protocol', 'Редактор не поддерживает протокол этого документа.'],
  unsupported_version: ['Unsupported collaboration version', 'Обновите клиент совместной работы.'],
  hub_unavailable: ['The collaboration hub could not be reached.', 'Сервер совместной работы недоступен.'],
  invalid_session: ['Invalid collaboration session', 'Получены неверные параметры подключения.'],
  generation_mismatch: ['Invalid collaboration options for this generation', 'Комната и документ относятся к разным поколениям.'],
  collaboration_protocol_mismatch: ['The hub and backend protocols differ.', 'Версии протокола сервера и Hub различаются.'],
  strict_binding_required: ['The session and Hub disagree on writer binding.', 'Сессия и Hub несовместимы по привязке редактора к комнате.'],
  strict_hub_required: ['This room requires a strict hub.', 'Для этой комнаты нужен Hub со строгим профилем.'],
} as const

/** Stable, credential-free advice for a host rendering a rejected session or stopped editor. */
export class CollaborationCompatibilityError extends Error {
  readonly recovery: Readonly<{ en: string, ru: string }>

  constructor(readonly code: keyof typeof explanations, message: string = explanations[code][0]) {
    super(message)
    this.name = 'CollaborationCompatibilityError'
    const [en, ru] = explanations[code]
    this.recovery = Object.freeze({
      en: en.replace(/\.?$/, '.') + ' Review any local draft before reopening with a compatible client.',
      ru: ru + ' Проверьте локальный черновик перед повторным открытием в совместимом клиенте.',
    })
  }
}
