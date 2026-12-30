function telegram_(method, payload) {
  const res = http_('https://api.telegram.org/bot' + setting_('TELEGRAM_BOT_TOKEN') + '/' + method, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(payload),
  });
  const data = JSON.parse(res.text);
  if (!data.ok) {
    if (/message is not modified/i.test(data.description || '')) return {};
    const error = new Error('Telegram ' + method + ' failed: ' + redact_(data.description));
    error.rejected = true; // Telegram answered, so the message was certainly not sent.
    throw error;
  }
  return data.result;
}

const KEYBOARD = {
  keyboard: [[{ text: 'Team advice' }, { text: 'Captain options' }], [{ text: 'Injury news' }, { text: 'All injuries' }], [{ text: 'Status' }, { text: 'Help' }]],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: 'Ask me anything about your team',
};

function send_(html, markup) {
  return telegram_('sendMessage', {
    chat_id: setting_('TELEGRAM_CHAT_ID'), text: html, parse_mode: 'HTML',
    link_preview_options: { is_disabled: true }, reply_markup: markup || KEYBOARD,
  }).message_id;
}

function edit_(messageId, html, markup) {
  telegram_('editMessageText', {
    chat_id: setting_('TELEGRAM_CHAT_ID'), message_id: messageId, text: html, parse_mode: 'HTML',
    link_preview_options: { is_disabled: true }, reply_markup: markup || { inline_keyboard: [] },
  });
}

function typing_() {
  try {
    telegram_('sendChatAction', { chat_id: setting_('TELEGRAM_CHAT_ID'), action: 'typing' });
  } catch (err) {
    log_(err.message);
  }
}
