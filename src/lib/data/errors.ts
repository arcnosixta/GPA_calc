export class SessionExpiredError extends Error {
  constructor() { super("Сеанс истёк. Войдите снова."); }
}

export function dataErrorMessage(error: unknown): string {
  if (error instanceof SessionExpiredError) return error.message;
  const value = error as { code?: string; status?: number; message?: string } | null;
  if (value?.code === "42501") return "Недостаточно прав для этой операции. Обновите страницу или войдите снова.";
  if (value?.status === 401 || value?.code === "PGRST301") return "Сеанс истёк. Войдите снова.";
  if (value?.code === "23514" && value.message?.startsWith("Для предмета включена недельная ведомость.")) return "Для предмета уже включена недельная ведомость. Обновите страницу и сохраните баллы в ней.";
  if (["23514", "23503", "22P02", "22023"].includes(value?.code ?? "")) return "Проверьте значения формы и актуальность выбранных записей.";
  if (value?.code === "invalid_credentials") return "Неверный email или пароль.";
  if (value?.code === "provider_disabled") return "Вход через выбранного провайдера пока недоступен. Обратитесь к администратору сайта.";
  if (value?.code === "validation_failed") return "Не удалось проверить параметры входа. Обновите страницу и повторите попытку. Если ошибка повторяется, сообщите администратору сайта.";
  if (value?.code === "email_not_confirmed") return "Подтвердите email по ссылке из письма.";
  if (value?.code === "email_address_not_authorized") return "Почтовый сервис разрешает отправку только адресам команды проекта. Обратитесь к администратору сайта, чтобы он настроил отправку писем для остальных пользователей.";
  if (value?.code === "otp_expired") return "Код недействителен или истёк. Проверьте код из последнего письма или запросите новый.";
  if (value?.code === "otp_disabled") return "Вход по коду временно недоступен. Используйте вход по паролю или обратитесь к администратору сайта.";
  if (value?.code === "email_provider_disabled") return "Вход по email отключён. Обратитесь к администратору сайта.";
  if (value?.code === "flow_state_expired") return "Ссылка истекла. Запросите новое письмо.";
  if (value?.code === "over_email_send_rate_limit") return "Достигнут лимит отправки писем почтового сервиса. Повторите запрос позже. Если ошибка повторяется, сообщите администратору сайта.";
  if (value?.code === "over_request_rate_limit") return "Превышен лимит запросов с вашего подключения. Подождите несколько минут и повторите запрос вручную.";
  if (value?.status === 429) return "Слишком много попыток. Подождите и повторите запрос.";
  if (value?.code === "weak_password") return "Выберите более надёжный пароль.";
  if (error instanceof TypeError) return "Не удалось соединиться с сервером. Проверьте сеть и повторите попытку.";
  if (error instanceof Error && error.name === "ValidationError") return error.message;
  return "Сервис недоступен или запрос не выполнен. Повторите попытку; сохранение не подтверждено.";
}

export function invalid(message: string): never {
  const error = new Error(message);
  error.name = "ValidationError";
  throw error;
}
